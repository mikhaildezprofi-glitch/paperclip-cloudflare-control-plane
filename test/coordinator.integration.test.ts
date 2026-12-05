import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import workerModule from "../src/index";
import { describe, expect, it } from "vitest";

const worker = workerModule as unknown as {
  fetch(request: Request, env: Cloudflare.Env): Promise<Response>;
  scheduled(controller: ScheduledController, env: Cloudflare.Env, ctx: ExecutionContext): Promise<void>;
  queue(batch: MessageBatch<{ type: "task-dispatch"; task_id: string; event_id: string }>, env: Cloudflare.Env): Promise<void>;
};

function schedulerTestEnv(): Cloudflare.Env {
  return new Proxy(env, {
    get(target, property, receiver) {
      if (property === "PAPERCLIP_TICK_WORKFLOW" || property === "TASK_DISPATCH_QUEUE") return undefined;
      if (property === "TASK_DISPATCH_QUEUE_ENABLED") return "false";
      return Reflect.get(target, property, receiver);
    }
  }) as Cloudflare.Env;
}

async function leaseHeaders(taskId: string): Promise<Record<string, string>> {
  const row = await env.DB.prepare("SELECT lease_token FROM tasks WHERE id = ?").bind(taskId).first<{ lease_token: string | null }>();
  return { "x-paperclip-lease-token": row?.lease_token ?? "" };
}

async function api(path: string, method = "GET", body?: unknown, token = "integration-admin-token"): Promise<Response> {
  return worker.fetch(new Request("https://paperclip.test" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }), env);
}

async function runCron(): Promise<void> {
  const context = createExecutionContext();
  await worker.scheduled({} as ScheduledController, schedulerTestEnv(), context);
  await waitOnExecutionContext(context);
}

describe("Paperclip D1 and Hermes integration", () => {
  it("acknowledges queue dispatch messages only after a successful scheduler tick", async () => {
    let acknowledged = 0;
    let retried = 0;
    const message = {
      body: { type: "task-dispatch" as const, task_id: crypto.randomUUID(), event_id: crypto.randomUUID() },
      ack: () => { acknowledged += 1; },
      retry: () => { retried += 1; }
    };
    const queueEnv = { ...env, HERMES_API_URL: undefined, HERMES_API_KEY: undefined, PAPERCLIP_TICK_WORKFLOW: undefined, TASK_DISPATCH_QUEUE: undefined } as unknown as Cloudflare.Env;
    await worker.queue({ messages: [message] } as unknown as MessageBatch<{ type: "task-dispatch"; task_id: string; event_id: string }>, queueEnv);
    expect(acknowledged).toBe(1);
    expect(retried).toBe(0);
  });

  it("applies security headers to API, health, and static asset responses", async () => {
    const health = await worker.fetch(new Request("https://paperclip.test/health"), env);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(health.headers.get("permissions-policy")).toContain("camera=()");
    expect(health.headers.get("strict-transport-security")).toBe("max-age=15552000");

    const asset = await worker.fetch(new Request("https://paperclip.test/"), env);
    expect(asset.headers.get("x-frame-options")).toBe("DENY");
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("dispatches an execution child when Hermes returns an empty plan", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/capabilities") {
        return Response.json({
          platform: "hermes-agent",
          model: "test-hermes",
          auth: { required: true },
          features: { responses_api: true }
        });
      }
      if (url.pathname === "/v1/toolsets") {
        return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
      }
      if (url.pathname === "/v1/runs" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as { session_id: string };
        const isSummary = payload.session_id.endsWith("-summary");
        return Response.json({
          run_id: isSummary ? "run_empty_plan_summary" : "run_empty_plan_execution",
          status: "started"
        }, { status: 202 });
      }
      if (url.pathname === "/v1/runs/run_empty_plan_execution") {
        return Response.json({
          run_id: "run_empty_plan_execution",
          status: "completed",
          output: JSON.stringify({ subtasks: [] })
        });
      }
      if (url.pathname === "/v1/runs/run_empty_plan_summary") {
        return Response.json({
          run_id: "run_empty_plan_summary",
          status: "completed",
          output: JSON.stringify({ summary: "Исполнитель подтвердил выполнение исходной задачи." })
        });
      }
      return Response.json({ error: "unexpected_test_request", path: url.pathname }, { status: 500 });
    };

    try {
      const organizationResponse = await api("/api/organizations", "POST", {
        name: "Empty Plan Execution Regression Org"
      });
      const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
      const organizationId = organizationPayload.organization.id;

      const coordinatorResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Empty Plan Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const coordinatorPayload = await coordinatorResponse.json() as { agent: { id: string } };

      const workerResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Empty Plan Worker",
        role: "worker",
        provider: "test"
      });
      const workerPayload = await workerResponse.json() as { agent: { id: string }; agent_token: string };

      const taskResponse = await api("/api/tasks", "POST", {
        organization_id: organizationId,
        title: "Empty plan execution regression",
        description: "Выполнить проверяемую smoke-проверку и вернуть фактический результат.",
        priority: 2
      });
      const taskPayload = await taskResponse.json() as { task: { id: string } };
      const taskId = taskPayload.task.id;

      // Dispatch the root to the coordinator, submit the plan, then process its empty result.
      await runCron();
      await runCron();
      await runCron();

      const rootBeforeExecution = await env.DB.prepare(
        "SELECT status FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string }>();
      const child = await env.DB.prepare(
        "SELECT id, title, description, status, assigned_agent_id, lease_token FROM tasks WHERE parent_task_id = ?"
      ).bind(taskId).first<{ id: string; title: string; description: string; status: string; assigned_agent_id: string; lease_token: string }>();
      expect(rootBeforeExecution?.status).toBe("running");
      expect(child).toMatchObject({
        title: "Исполнение: Empty plan execution regression",
        description: "Выполнить проверяемую smoke-проверку и вернуть фактический результат.",
        status: "running",
        assigned_agent_id: workerPayload.agent.id
      });
      // A completed plan must keep the parent lease alive while its worker child is still pending.
      await env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 seconds') WHERE id = ? AND status = 'running'"
      ).bind(taskId).run();
      await runCron();
      const parentLease = await env.DB.prepare(
        "SELECT CAST((julianday(lease_expires_at) - julianday('now')) * 86400 AS INTEGER) AS lease_seconds FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ lease_seconds: number }>();
      expect(parentLease?.lease_seconds).toBeGreaterThan(240);

      const prematureSuccess = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'succeeded'"
      ).bind(taskId).first<{ total: number }>();
      expect(prematureSuccess?.total).toBe(0);

      const missingLeaseResponse = await worker.fetch(new Request(
        "https://paperclip.test/agent/tasks/" + child?.id + "/complete",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + workerPayload.agent_token,
            "content-type": "application/json"
          },
          body: JSON.stringify({ status: "succeeded", summary: "Missing lease token must be rejected." })
        }
      ), env);
      expect(missingLeaseResponse.status).toBe(400);

      const staleLeaseResponse = await worker.fetch(new Request(
        "https://paperclip.test/agent/tasks/" + child?.id + "/complete",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + workerPayload.agent_token,
            "content-type": "application/json",
            "x-paperclip-lease-token": "00000000-0000-4000-8000-000000000000"
          },
          body: JSON.stringify({ status: "succeeded", summary: "Stale lease token must be rejected." })
        }
      ), env);
      expect(staleLeaseResponse.status).toBe(404);

      const completionResponse = await worker.fetch(new Request(
        "https://paperclip.test/agent/tasks/" + child?.id + "/complete",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + workerPayload.agent_token,
            "content-type": "application/json",
            "x-paperclip-lease-token": child?.lease_token ?? ""
          },
          body: JSON.stringify({ status: "succeeded", summary: "Smoke-проверка выполнена; результат подтверждён." })
        }
      ), env);
      expect(completionResponse.status).toBe(200);

      // The parent can only succeed after the worker has supplied a terminal result.
      await runCron();
      await runCron();
      const rootAfterExecution = await env.DB.prepare(
        "SELECT status FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string }>();
      expect(rootAfterExecution?.status).toBe("succeeded");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("applies every migration and completes task → plan → worker → summary", async () => {
    const migrationCount = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM d1_migrations"
    ).first<{ total: number }>();
    expect(migrationCount?.total).toBe(17);

    const originalFetch = globalThis.fetch;
    const runRequests: Array<{ run_id: string; session_id: string }> = [];
    const admissionAttempts: Array<{ session_id: string; idempotency_key: string }> = [];
    const phaseAttempts = { plan: 0, summary: 0 };
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/capabilities") {
        return Response.json({
          platform: "hermes-agent",
          model: "test-hermes",
          auth: { required: true },
          features: { responses_api: true }
        });
      }
      if (url.pathname === "/v1/toolsets") {
        return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
      }
      if (url.pathname === "/v1/runs" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as { session_id: string };
        const phase = payload.session_id.endsWith("-summary") ? "summary" : "plan";
        const idempotencyKey = new Headers(init.headers).get("idempotency-key") ?? "";
        admissionAttempts.push({ session_id: payload.session_id, idempotency_key: idempotencyKey });
        phaseAttempts[phase] += 1;
        if (phaseAttempts[phase] === 1) {
          return Response.json({ error: "simulated_rate_limit" }, { status: 503 });
        }
        const runId = phase === "summary" ? "run_summary01" : "run_plan0001";
        runRequests.push({ run_id: runId, session_id: payload.session_id });
        return Response.json({ run_id: runId, status: "started" }, { status: 202 });
      }
      if (url.pathname === "/v1/runs/run_plan0001") {
        return Response.json({
          run_id: "run_plan0001",
          status: "completed",
          output: JSON.stringify({
            subtasks: [{
              title: "Выполнить проверку",
              description: "Проверить интеграционный сценарий",
              priority: 2
            }],
            summary: "План сформирован"
          })
        });
      }
      if (url.pathname === "/v1/runs/run_summary01") {
        return Response.json({
          run_id: "run_summary01",
          status: "completed",
          output: JSON.stringify({ summary: "Подзадача успешно выполнена." })
        });
      }
      return Response.json({ error: "unexpected_test_request", path: url.pathname }, { status: 500 });
    };

    try {
      const oversizedBodyResponse = await worker.fetch(new Request("https://paperclip.test/api/organizations", {
        method: "POST",
        headers: {
          authorization: "Bearer integration-admin-token",
          "content-type": "application/json"
        },
        body: JSON.stringify({ name: "x".repeat(70 * 1024) })
      }), env);
      expect(oversizedBodyResponse.status).toBe(400);
      expect(await oversizedBodyResponse.json()).toMatchObject({ error: "invalid_organization_name" });

      const organizationResponse = await api("/api/organizations", "POST", { name: "Integration Org" });
      expect(organizationResponse.status).toBe(201);
      const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
      const organizationId = organizationPayload.organization.id;

      const coordinatorResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Hermes Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      expect(coordinatorResponse.status).toBe(201);
      const coordinatorPayload = await coordinatorResponse.json() as { agent: { id: string }; agent_token: string };

      const workerResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Test Worker",
        role: "worker",
        provider: "test"
      });
      expect(workerResponse.status).toBe(201);
      const workerPayload = await workerResponse.json() as { agent: { id: string }; agent_token: string };

      const taskResponse = await api("/api/tasks", "POST", {
        organization_id: organizationId,
        title: "Интеграционная задача",
        description: "Проверить полный цикл координатора",
        priority: 2
      });
      expect(taskResponse.status).toBe(201);
      const taskPayload = await taskResponse.json() as { task: { id: string } };
      const taskId = taskPayload.task.id;

      // First Cron claims the queued root task for the coordinator.
      await runCron();
      let root = await env.DB.prepare("SELECT status, assigned_agent_id FROM tasks WHERE id = ?")
        .bind(taskId).first<{ status: string; assigned_agent_id: string }>();
      expect(root).toMatchObject({ status: "running", assigned_agent_id: coordinatorPayload.agent.id });

      // The first admission is rate-limited; the next Cron retries with the same idempotency key.
      await runCron();
      expect(runRequests).toHaveLength(0);
      expect(admissionAttempts).toHaveLength(1);
      await runCron();
      expect(runRequests).toHaveLength(1);
      expect(runRequests[0].session_id).toContain("-attempt-1");
      expect(admissionAttempts[1].idempotency_key).toBe(admissionAttempts[0].idempotency_key);

      // The next Cron receives the plan and dispatches its child to a worker.
      await runCron();
      const child = await env.DB.prepare(
        "SELECT id, status, assigned_agent_id FROM tasks WHERE parent_task_id = ?"
      ).bind(taskId).first<{ id: string; status: string; assigned_agent_id: string }>();
      expect(child).toMatchObject({ status: "running", assigned_agent_id: workerPayload.agent.id });
      const listedTasksResponse = await api("/api/tasks");
      const listedTasksPayload = await listedTasksResponse.json() as { tasks: Array<{ id: string; task_depth: number }> };
      expect(listedTasksPayload.tasks.find(item => item.id === child?.id)?.task_depth).toBe(1);

      // The coordinator stays working while its child is active; rejected parent
      // completion must not release it or modify the running child.
      const prematureParentFinish = await api("/api/tasks/" + taskId + "/finish", "POST", { status: "succeeded" });
      expect(prematureParentFinish.status).toBe(409);
      const pendingTreeAgents = await env.DB.prepare(
        "SELECT status FROM agents WHERE id IN (?, ?)"
      ).bind(coordinatorPayload.agent.id, workerPayload.agent.id).all<{ status: string }>();
      expect(pendingTreeAgents.results?.every(item => item.status === "working")).toBe(true);
      const pendingChildState = await env.DB.prepare(
        "SELECT status FROM tasks WHERE id = ?"
      ).bind(child?.id).first<{ status: string }>();
      expect(pendingChildState?.status).toBe("running");

      const workerTaskResponse = await worker.fetch(new Request("https://paperclip.test/agent/task", {
        headers: { authorization: "Bearer " + workerPayload.agent_token }
      }), env);
      expect(workerTaskResponse.status).toBe(200);
      expect(await workerTaskResponse.json()).toMatchObject({ task: { id: child?.id } });

      const completeResponse = await worker.fetch(new Request("https://paperclip.test/agent/tasks/" + child?.id + "/complete", {
        method: "POST",
        headers: {
          authorization: "Bearer " + workerPayload.agent_token,
          "content-type": "application/json",
          ...(await leaseHeaders(child?.id ?? ""))
        },
        body: JSON.stringify({ status: "succeeded", summary: "Проверка завершена успешно" })
      }), env);
      expect(completeResponse.status).toBe(200);
      const releasedWorkerAfterCompletion = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(workerPayload.agent.id).first<{ status: string }>();
      expect(releasedWorkerAfterCompletion?.status).toBe("idle");
      const coordinatorDuringSummary = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(coordinatorPayload.agent.id).first<{ status: string }>();
      expect(coordinatorDuringSummary?.status).toBe("working");

      // Summary admission is also retried with a stable idempotency key after a simulated outage.
      await runCron();
      expect(admissionAttempts).toHaveLength(3);
      await runCron();
      expect(runRequests).toHaveLength(2);
      expect(runRequests[1].session_id).toContain("-summary");
      expect(admissionAttempts[3].idempotency_key).toBe(admissionAttempts[2].idempotency_key);

      // The next Cron receives and commits the summary.
      await runCron();
      root = await env.DB.prepare("SELECT status, assigned_agent_id FROM tasks WHERE id = ?")
        .bind(taskId).first<{ status: string; assigned_agent_id: string }>();
      expect(root?.status).toBe("succeeded");
      const coordinatorAfterRootSuccess = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(coordinatorPayload.agent.id).first<{ status: string }>();
      expect(coordinatorAfterRootSuccess?.status).toBe("idle");
      const finalEvent = await env.DB.prepare(
        "SELECT message FROM task_events WHERE task_id = ? AND event_type = 'succeeded' ORDER BY created_at DESC LIMIT 1"
      ).bind(taskId).first<{ message: string }>();

      expect(finalEvent?.message).toBe("Подзадача успешно выполнена.");
      const conflictingTerminalInsert = await env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) VALUES (?, ?, 'cancelled', 'Conflicting terminal event must be rejected')"
      ).bind(crypto.randomUUID(), taskId).run();
      expect(conflictingTerminalInsert.meta.changes).toBe(0);
      const persistedTerminalEventCount = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type IN ('succeeded', 'failed', 'cancelled')"
      ).bind(taskId).first<{ total: number }>();
      expect(persistedTerminalEventCount?.total).toBe(1);

      // Fill the remaining daily budget, then prove a 21st new run is not admitted.
      const quotaSeedStatements: D1PreparedStatement[] = [];
      for (let index = 0; index < 16; index += 1) {
        const seedTaskId = crypto.randomUUID();
        quotaSeedStatements.push(env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status) VALUES (?, ?, ?, '', 3, 'succeeded')"
        ).bind(seedTaskId, organizationId, "Quota seed " + index));
        quotaSeedStatements.push(env.DB.prepare(
          "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) VALUES (?, ?, 1, 'plan', ?, 'completed')"
        ).bind(crypto.randomUUID(), seedTaskId, "quota-seed-key-" + index));
      }
      await env.DB.batch(quotaSeedStatements);

      const limitedTaskResponse = await api("/api/tasks", "POST", {
        organization_id: organizationId,
        title: "Задача сверх дневной квоты",
        description: "Не должна запускать Hermes",
        priority: 1
      });
      const limitedTaskPayload = await limitedTaskResponse.json() as { task: { id: string } };
      const limitedTaskId = limitedTaskPayload.task.id;
      const assignLimited = await api("/api/tasks/" + limitedTaskId + "/assign", "POST", {
        agent_id: coordinatorPayload.agent.id
      });
      expect(assignLimited.status).toBe(200);

      const quotaRunsBefore = await env.DB.prepare(
        "SELECT COALESCE(SUM(attempt_count), 0) AS total FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')"
      ).first<{ total: number }>();
      const quotaLimit = Math.max(1, quotaRunsBefore?.total ?? 1);
      const quotaSchedulerEnv = new Proxy(schedulerTestEnv(), {
        get(target, property, receiver) {
          if (property === "HERMES_DAILY_RUN_LIMIT") return String(quotaLimit);
          return Reflect.get(target, property, receiver);
        }
      }) as Cloudflare.Env;
      const quotaCronContext = createExecutionContext();
      await worker.scheduled({} as ScheduledController, quotaSchedulerEnv, quotaCronContext);
      await waitOnExecutionContext(quotaCronContext);
      const limitedTask = await env.DB.prepare("SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?")
        .bind(limitedTaskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(limitedTask).toMatchObject({ status: "queued", assigned_agent_id: null, attempts: 1 });
      expect(limitedTask?.next_attempt_at).toBeTruthy();
      const quotaDeferred = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE id = ? AND next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      ).bind(limitedTaskId).first<{ total: number }>();
      expect(quotaDeferred?.total).toBe(1);
      const quotaEvent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'deferred'"
      ).bind(limitedTaskId).first<{ total: number }>();
      expect(quotaEvent?.total).toBe(1);
      const totalRuns = await env.DB.prepare(
        "SELECT COALESCE(SUM(attempt_count), 0) AS total FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')"
      ).first<{ total: number }>();
      expect(totalRuns?.total).toBe(quotaRunsBefore?.total ?? 0);
      const rejectedRun = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM coordinator_runs WHERE task_id = ?"
      ).bind(limitedTaskId).first<{ total: number }>();

      expect(rejectedRun?.total).toBe(0);

      // Verify expired worker leases are retried, while exhausted attempts fail closed.
      const secondWorkerResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Lease Recovery Worker",
        role: "worker",
        provider: "test"
      });
      const secondWorkerPayload = await secondWorkerResponse.json() as { agent: { id: string } };
      const retryParentId = crypto.randomUUID();
      const exhaustedParentId = crypto.randomUUID();
      const retryChildId = crypto.randomUUID();
      const exhaustedChildId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status) VALUES (?, ?, 'Retry parent', '', 3, 'succeeded')"
        ).bind(retryParentId, organizationId),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status) VALUES (?, ?, 'Exhausted parent', '', 3, 'succeeded')"
        ).bind(exhaustedParentId, organizationId),
        env.DB.prepare(
          "UPDATE agents SET status = 'working' WHERE id = ?"
        ).bind(workerPayload.agent.id),
        env.DB.prepare(
          "UPDATE agents SET status = 'working' WHERE id = ?"
        ).bind(secondWorkerPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Expired retry task', '', 2, 'running', ?, ?, 1, 1, 3, '2000-01-01T00:00:00.000Z')"
        ).bind(retryChildId, organizationId, workerPayload.agent.id, retryParentId),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Expired exhausted task', '', 2, 'running', ?, ?, 1, 3, 3, '2000-01-01T00:00:00.000Z')"
        ).bind(exhaustedChildId, organizationId, secondWorkerPayload.agent.id, exhaustedParentId)
      ]);

      const heartbeatResponse = await worker.fetch(new Request("https://paperclip.test/agent/heartbeat", {
        method: "POST",
        headers: { authorization: "Bearer " + workerPayload.agent_token, ...(await leaseHeaders(retryChildId)) }
      }), env);
      expect(heartbeatResponse.status).toBe(200);
      const leaseAfterLateHeartbeat = await env.DB.prepare(
        "SELECT lease_expires_at FROM tasks WHERE id = ?"
      ).bind(retryChildId).first<{ lease_expires_at: string }>();
      expect(leaseAfterLateHeartbeat?.lease_expires_at).toBe("2000-01-01T00:00:00.000Z");

      const latePollingResponse = await worker.fetch(new Request("https://paperclip.test/agent/task", {
        headers: { authorization: "Bearer " + workerPayload.agent_token }
      }), env);
      expect(latePollingResponse.status).toBe(200);
      expect(await latePollingResponse.json()).toMatchObject({ task: null });

      const lateCompletionResponse = await worker.fetch(new Request("https://paperclip.test/agent/tasks/" + retryChildId + "/complete", {
        method: "POST",
        headers: {
          authorization: "Bearer " + workerPayload.agent_token,
          "content-type": "application/json",
          ...(await leaseHeaders(retryChildId))
        },
        body: JSON.stringify({ status: "succeeded", summary: "Late completion must be rejected" })
      }), env);
      expect(lateCompletionResponse.status).toBe(404);
      expect(await lateCompletionResponse.json()).toMatchObject({ error: "assigned_running_task_not_found" });

      await runCron();
      let backedOffChild = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryChildId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(backedOffChild).toMatchObject({
        status: "queued",
        assigned_agent_id: null,
        attempts: 1
      });
      expect(backedOffChild?.next_attempt_at).toBeTruthy();
      const earlyRetry = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE id = ? AND next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      ).bind(retryChildId).first<{ total: number }>();
      expect(earlyRetry?.total).toBe(1);

      await runCron();
      backedOffChild = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryChildId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(backedOffChild).toMatchObject({ status: "queued", assigned_agent_id: null, attempts: 1 });

      await env.DB.prepare(
        "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
      ).bind(retryChildId).run();
      await runCron();
      const retriedChild = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryChildId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(retriedChild).toMatchObject({
        status: "running",
        assigned_agent_id: workerPayload.agent.id,
        attempts: 2,
        next_attempt_at: null
      });
      const exhaustedChild = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts FROM tasks WHERE id = ?"
      ).bind(exhaustedChildId).first<{ status: string; assigned_agent_id: string | null; attempts: number }>();
      expect(exhaustedChild).toMatchObject({ status: "failed", assigned_agent_id: secondWorkerPayload.agent.id, attempts: 3 });
      const releasedWorker = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(secondWorkerPayload.agent.id).first<{ status: string }>();
      expect(releasedWorker?.status).toBe("idle");
      const retryEvent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'requeued' AND instr(message, 'повтор 1/3 запланирован с backoff') > 0"
      ).bind(retryChildId).first<{ total: number }>();
      expect(retryEvent?.total).toBe(1);
      const exhaustedEvent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'failed' AND message LIKE '%попыток (3)'"
      ).bind(exhaustedChildId).first<{ total: number }>();
      expect(exhaustedEvent?.total).toBe(1);

      // Administrative cancellation cascades through active and queued descendants.
      const cancelOrgResponse = await api("/api/organizations", "POST", { name: "Cancellation Cascade Org" });
      const cancelOrgPayload = await cancelOrgResponse.json() as { organization: { id: string } };
      const cancelCoordinatorResponse = await api("/api/agents", "POST", {
        organization_id: cancelOrgPayload.organization.id,
        name: "Cancellation Coordinator",
        role: "coordinator",
        provider: "test"
      });
      const cancelCoordinatorPayload = await cancelCoordinatorResponse.json() as { agent: { id: string } };
      const cancelWorkerResponse = await api("/api/agents", "POST", {
        organization_id: cancelOrgPayload.organization.id,
        name: "Cancellation Worker",
        role: "worker",
        provider: "test"
      });
      const cancelWorkerPayload = await cancelWorkerResponse.json() as { agent: { id: string } };
      const cancelParentId = crypto.randomUUID();
      const cancelChildId = crypto.randomUUID();
      const cancelGrandchildId = crypto.randomUUID();
      const cancelRunId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(cancelCoordinatorPayload.agent.id),
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(cancelWorkerPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, task_depth, attempts, lease_expires_at) VALUES (?, ?, 'Cancellation parent', '', 2, 'running', ?, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
        ).bind(cancelParentId, cancelOrgPayload.organization.id, cancelCoordinatorPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, lease_expires_at) VALUES (?, ?, 'Cancellation child', '', 2, 'running', ?, ?, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
        ).bind(cancelChildId, cancelOrgPayload.organization.id, cancelWorkerPayload.agent.id, cancelParentId),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Cancellation grandchild', '', 2, 'queued', ?, 2)"
        ).bind(cancelGrandchildId, cancelOrgPayload.organization.id, cancelChildId),
        env.DB.prepare(
          "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status, lease_owner, lease_expires_at) VALUES (?, ?, 1, 'plan', ?, 'running', 'cancel-test-owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds'))"
        ).bind(cancelRunId, cancelParentId, "cancel-test-request-key")
      ]);

      const cancelResponse = await api("/api/tasks/" + cancelParentId + "/finish", "POST", { status: "cancelled" });
      expect(cancelResponse.status).toBe(200);
      expect(await cancelResponse.json()).toMatchObject({
        finished: true,
        task_id: cancelParentId,
        status: "cancelled",
        descendants_cancelled: 2
      });
      const cancelledTree = await env.DB.prepare(
        "SELECT id, status FROM tasks WHERE id IN (?, ?, ?) ORDER BY task_depth"
      ).bind(cancelParentId, cancelChildId, cancelGrandchildId).all<{ id: string; status: string }>();
      expect(cancelledTree.results).toHaveLength(3);
      expect(cancelledTree.results?.every(item => item.status === "cancelled")).toBe(true);
      const cancelledRun = await env.DB.prepare(
        "SELECT status, lease_owner, lease_expires_at FROM coordinator_runs WHERE id = ?"
      ).bind(cancelRunId).first<{ status: string; lease_owner: string | null; lease_expires_at: string | null }>();
      expect(cancelledRun).toMatchObject({ status: "cancelled", lease_owner: null, lease_expires_at: null });
      const cancellationAgents = await env.DB.prepare(
        "SELECT status FROM agents WHERE id IN (?, ?) ORDER BY id"
      ).bind(cancelCoordinatorPayload.agent.id, cancelWorkerPayload.agent.id).all<{ status: string }>();
      expect(cancellationAgents.results?.every(item => item.status === "idle")).toBe(true);
      const cancellationEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id IN (?, ?, ?) AND event_type = 'cancelled'"
      ).bind(cancelParentId, cancelChildId, cancelGrandchildId).first<{ total: number }>();
      expect(cancellationEvents?.total).toBe(3);

      // Admin cancellation must cascade through the task tree and stop future executor heartbeats.
      const adminCancelOrgResponse = await api("/api/organizations", "POST", { name: "Admin Task Cancellation Org" });
      const adminCancelOrg = await adminCancelOrgResponse.json() as { organization: { id: string } };
      const adminCancelCoordinatorResponse = await api("/api/agents", "POST", {
        organization_id: adminCancelOrg.organization.id,
        name: "Admin Cancel Coordinator",
        role: "coordinator",
        provider: "test"
      });
      const adminCancelCoordinator = await adminCancelCoordinatorResponse.json() as { agent: { id: string; agent_token?: string } };
      const adminCancelWorkerResponse = await api("/api/agents", "POST", {
        organization_id: adminCancelOrg.organization.id,
        name: "Admin Cancel Worker",
        role: "worker",
        provider: "test"
      });
      const adminCancelWorker = await adminCancelWorkerResponse.json() as { agent: { id: string }; agent_token: string };
      const adminRootId = crypto.randomUUID();
      const adminChildId = crypto.randomUUID();
      const adminGrandchildId = crypto.randomUUID();
      const adminRunId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(adminCancelCoordinator.agent.id),
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(adminCancelWorker.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, task_depth, attempts, lease_expires_at) VALUES (?, ?, 'Admin cancel root', '', 2, 'running', ?, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
        ).bind(adminRootId, adminCancelOrg.organization.id, adminCancelCoordinator.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, lease_expires_at) VALUES (?, ?, 'Admin cancel child', '', 2, 'running', ?, ?, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
        ).bind(adminChildId, adminCancelOrg.organization.id, adminCancelWorker.agent.id, adminRootId),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Admin cancel grandchild', '', 2, 'queued', ?, 2)"
        ).bind(adminGrandchildId, adminCancelOrg.organization.id, adminChildId),
        env.DB.prepare(
          "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status, lease_owner, lease_expires_at) VALUES (?, ?, 1, 'plan', ?, 'running', 'admin-cancel-owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds'))"
        ).bind(adminRunId, adminRootId, "admin-cancel-" + adminRootId)
      ]);

      const unauthorizedCancel = await worker.fetch(new Request("https://paperclip.test/api/tasks/" + adminRootId + "/cancel", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
        body: JSON.stringify({ reason: "unauthorized attempt" })
      }), env);
      expect(unauthorizedCancel.status).toBe(401);

      const adminCancelResponse = await api("/api/tasks/" + adminRootId + "/cancel", "POST", { reason: "user requested stop" });
      expect(adminCancelResponse.status).toBe(200);
      expect(await adminCancelResponse.json()).toMatchObject({
        cancelled: true,
        task_id: adminRootId,
        already_cancelled: false,
        descendants_cancelled: 2,
        active_executor_stopped_by_lease: true
      });
      const adminCancelledTree = await env.DB.prepare(
        "SELECT id, status FROM tasks WHERE id IN (?, ?, ?) ORDER BY task_depth"
      ).bind(adminRootId, adminChildId, adminGrandchildId).all<{ id: string; status: string }>();
      expect(adminCancelledTree.results).toHaveLength(3);
      expect(adminCancelledTree.results?.every(item => item.status === "cancelled")).toBe(true);
      const adminCancelledRun = await env.DB.prepare(
        "SELECT status, lease_owner, lease_expires_at FROM coordinator_runs WHERE id = ?"
      ).bind(adminRunId).first<{ status: string; lease_owner: string | null; lease_expires_at: string | null }>();
      expect(adminCancelledRun).toMatchObject({ status: "cancelled", lease_owner: null, lease_expires_at: null });
      const adminCancelAgents = await env.DB.prepare(
        "SELECT status FROM agents WHERE id IN (?, ?) ORDER BY id"
      ).bind(adminCancelCoordinator.agent.id, adminCancelWorker.agent.id).all<{ status: string }>();
      expect(adminCancelAgents.results?.every(item => item.status === "idle")).toBe(true);
      const adminCancelEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id IN (?, ?, ?) AND event_type = 'cancelled'"
      ).bind(adminRootId, adminChildId, adminGrandchildId).first<{ total: number }>();
      expect(adminCancelEvents?.total).toBe(3);

      const heartbeatAfterCancel = await worker.fetch(new Request("https://paperclip.test/agent/heartbeat", {
        method: "POST",
        headers: { authorization: "Bearer " + adminCancelWorker.agent_token, "x-paperclip-lease-token": "00000000-0000-4000-8000-000000000000" }
      }), env);
      expect(heartbeatAfterCancel.status).toBe(200);
      expect(await heartbeatAfterCancel.json()).toMatchObject({ alive: true, task_active: false });

      const adminCancelReplay = await api("/api/tasks/" + adminRootId + "/cancel", "POST", { reason: "duplicate request" });
      expect(adminCancelReplay.status).toBe(200);
      expect(await adminCancelReplay.json()).toMatchObject({ cancelled: true, already_cancelled: true });
      const adminCancelEventCountAfterReplay = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id IN (?, ?, ?) AND event_type = 'cancelled'"
      ).bind(adminRootId, adminChildId, adminGrandchildId).first<{ total: number }>();
      expect(adminCancelEventCountAfterReplay?.total).toBe(3);

      // A stale working agent without an active task must not receive a task from a failed claim.
      const staleAgentOrgResponse = await api("/api/organizations", "POST", { name: "Stale Agent Claim Org" });
      const staleAgentOrgPayload = await staleAgentOrgResponse.json() as { organization: { id: string } };
      const staleAgentResponse = await api("/api/agents", "POST", {
        organization_id: staleAgentOrgPayload.organization.id,
        name: "Stale Working Coordinator",
        role: "coordinator",
        provider: "test"
      });
      const staleAgentPayload = await staleAgentResponse.json() as { agent: { id: string } };
      const staleAgentTaskResponse = await api("/api/tasks", "POST", {
        organization_id: staleAgentOrgPayload.organization.id,
        title: "Task after stale agent state",
        description: "The first claim must fail cleanly",
        priority: 2
      });
      const staleAgentTaskPayload = await staleAgentTaskResponse.json() as { task: { id: string } };
      await env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?")
        .bind(staleAgentPayload.agent.id).run();
      const staleClaimResponse = await api("/api/tasks/" + staleAgentTaskPayload.task.id + "/assign", "POST", {
        agent_id: staleAgentPayload.agent.id
      });
      expect(staleClaimResponse.status).toBe(409);
      const afterStaleClaim = await env.DB.prepare(
        "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
      ).bind(staleAgentTaskPayload.task.id).first<{ status: string; assigned_agent_id: string | null }>();
      expect(afterStaleClaim).toMatchObject({ status: "queued", assigned_agent_id: null });
      const repairedStaleAgent = await env.DB.prepare(
        "SELECT status, claim_token FROM agents WHERE id = ?"
      ).bind(staleAgentPayload.agent.id).first<{ status: string; claim_token: string | null }>();
      expect(repairedStaleAgent).toMatchObject({ status: "idle", claim_token: null });
      const retryStaleClaim = await api("/api/tasks/" + staleAgentTaskPayload.task.id + "/assign", "POST", {
        agent_id: staleAgentPayload.agent.id
      });
      expect(retryStaleClaim.status).toBe(200);
      const afterSuccessfulStaleRetry = await env.DB.prepare(
        "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
      ).bind(staleAgentTaskPayload.task.id).first<{ status: string; assigned_agent_id: string | null }>();
      expect(afterSuccessfulStaleRetry).toMatchObject({
        status: "running",
        assigned_agent_id: staleAgentPayload.agent.id
      });

      // Concurrent terminal completion requests must create only one terminal event.
      const completionRaceOrgResponse = await api("/api/organizations", "POST", { name: "Completion Race Org" });
      const completionRaceOrgPayload = await completionRaceOrgResponse.json() as { organization: { id: string } };
      const completionRaceAgentResponse = await api("/api/agents", "POST", {
        organization_id: completionRaceOrgPayload.organization.id,
        name: "Completion Race Worker",
        role: "worker",
        provider: "test"
      });
      const completionRaceAgentPayload = await completionRaceAgentResponse.json() as { agent: { id: string }; agent_token: string };
      const completionRaceParentId = crypto.randomUUID();
      const completionRaceTaskId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Completed fixture parent', '', 3, 'succeeded', 0)"
        ).bind(completionRaceParentId, completionRaceOrgPayload.organization.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Concurrent completion task', '', 2, 'queued', ?, 1)"
        ).bind(completionRaceTaskId, completionRaceOrgPayload.organization.id, completionRaceParentId)
      ]);
      const completionRaceAssignment = await api("/api/tasks/" + completionRaceTaskId + "/assign", "POST", {
        agent_id: completionRaceAgentPayload.agent.id
      });
      expect(completionRaceAssignment.status).toBe(200);
      const completionLeaseHeaders = await leaseHeaders(completionRaceTaskId);
      const completionRequests = await Promise.all([1, 2].map(() => worker.fetch(
        new Request("https://paperclip.test/agent/tasks/" + completionRaceTaskId + "/complete", {
          method: "POST",
          headers: {
            authorization: "Bearer " + completionRaceAgentPayload.agent_token,
            "content-type": "application/json",
            ...completionLeaseHeaders
          },
          body: JSON.stringify({ status: "succeeded", summary: "Concurrent completion" })
        }), env
      )));
      const completionStatuses = completionRequests.map(response => response.status);
      expect(completionStatuses.filter(status => status === 200)).toHaveLength(1);
      expect(completionStatuses.every(status => [200, 404, 409].includes(status))).toBe(true);
      const terminalEventCount = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type IN ('succeeded', 'failed', 'cancelled')"
      ).bind(completionRaceTaskId).first<{ total: number }>();
      expect(terminalEventCount?.total).toBe(1);
      const completionRaceAgentState = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(completionRaceAgentPayload.agent.id).first<{ status: string }>();
      expect(completionRaceAgentState?.status).toBe("idle");

      // Administrator cancellation racing with worker completion must have one terminal winner.
      const cancelRaceOrgResponse = await api("/api/organizations", "POST", { name: "Cancellation Completion Race Org" });
      const cancelRaceOrgPayload = await cancelRaceOrgResponse.json() as { organization: { id: string } };
      const cancelRaceAgentResponse = await api("/api/agents", "POST", {
        organization_id: cancelRaceOrgPayload.organization.id,
        name: "Cancellation Race Worker",
        role: "worker",
        provider: "test"
      });
      const cancelRaceAgentPayload = await cancelRaceAgentResponse.json() as { agent: { id: string }; agent_token: string };
      const cancelRaceParentId = crypto.randomUUID();
      const cancelRaceTaskId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Cancellation race parent', '', 3, 'succeeded', 0)"
        ).bind(cancelRaceParentId, cancelRaceOrgPayload.organization.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Concurrent cancellation task', '', 2, 'queued', ?, 1)"
        ).bind(cancelRaceTaskId, cancelRaceOrgPayload.organization.id, cancelRaceParentId)
      ]);
      const cancelRaceAssignment = await api("/api/tasks/" + cancelRaceTaskId + "/assign", "POST", {
        agent_id: cancelRaceAgentPayload.agent.id
      });
      expect(cancelRaceAssignment.status).toBe(200);
      const cancelRaceLeaseHeaders = await leaseHeaders(cancelRaceTaskId);
      const [adminCancelRaceResponse, workerCompleteRaceResponse] = await Promise.all([
        api("/api/tasks/" + cancelRaceTaskId + "/finish", "POST", { status: "cancelled" }),
        worker.fetch(new Request("https://paperclip.test/agent/tasks/" + cancelRaceTaskId + "/complete", {
          method: "POST",
          headers: {
            authorization: "Bearer " + cancelRaceAgentPayload.agent_token,
            "content-type": "application/json",
            ...cancelRaceLeaseHeaders
          },
          body: JSON.stringify({ status: "succeeded", summary: "Completion raced with cancellation" })
        }), env)
      ]);
      const cancellationRaceStatuses = [adminCancelRaceResponse.status, workerCompleteRaceResponse.status];
      expect(cancellationRaceStatuses.filter(status => status === 200)).toHaveLength(1);
      expect(cancellationRaceStatuses.every(status => [200, 404, 409].includes(status))).toBe(true);
      const cancellationRaceTaskState = await env.DB.prepare(
        "SELECT status FROM tasks WHERE id = ?"
      ).bind(cancelRaceTaskId).first<{ status: string }>();
      expect(["succeeded", "cancelled"]).toContain(cancellationRaceTaskState?.status);
      const cancellationRaceTerminalEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type IN ('succeeded', 'failed', 'cancelled')"
      ).bind(cancelRaceTaskId).first<{ total: number }>();
      expect(cancellationRaceTerminalEvents?.total).toBe(1);
      const cancellationRaceAgentState = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(cancelRaceAgentPayload.agent.id).first<{ status: string }>();
      expect(cancellationRaceAgentState?.status).toBe("idle");

      // Expired coordinator lease cancels its task tree, releases workers, and retries the parent.
      const expiredParentOrgResponse = await api("/api/organizations", "POST", { name: "Expired Coordinator Recovery Org" });
      const expiredParentOrgPayload = await expiredParentOrgResponse.json() as { organization: { id: string } };
      const expiredCoordinatorResponse = await api("/api/agents", "POST", {
        organization_id: expiredParentOrgPayload.organization.id,
        name: "Expired Parent Coordinator",
        role: "coordinator",
        provider: "test"
      });
      const expiredCoordinatorPayload = await expiredCoordinatorResponse.json() as { agent: { id: string } };
      const expiredWorkerResponse = await api("/api/agents", "POST", {
        organization_id: expiredParentOrgPayload.organization.id,
        name: "Expired Parent Worker",
        role: "worker",
        provider: "test"
      });
      const expiredWorkerPayload = await expiredWorkerResponse.json() as { agent: { id: string } };
      const expiredParentId = crypto.randomUUID();
      const expiredChildId = crypto.randomUUID();
      const expiredGrandchildId = crypto.randomUUID();
      const expiredRunId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(expiredCoordinatorPayload.agent.id),
        env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(expiredWorkerPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Expired coordinator parent', '', 1, 'running', ?, 0, 1, 3, '2000-01-01T00:00:00.000Z')"
        ).bind(expiredParentId, expiredParentOrgPayload.organization.id, expiredCoordinatorPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, lease_expires_at) VALUES (?, ?, 'Expired coordinator child', '', 2, 'running', ?, ?, 1, 1, '2000-01-01T00:00:00.000Z')"
        ).bind(expiredChildId, expiredParentOrgPayload.organization.id, expiredWorkerPayload.agent.id, expiredParentId),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Expired coordinator grandchild', '', 2, 'queued', ?, 2)"
        ).bind(expiredGrandchildId, expiredParentOrgPayload.organization.id, expiredChildId),
        env.DB.prepare(
          "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status, lease_owner, lease_expires_at) VALUES (?, ?, 1, 'plan', ?, 'running', 'expired-parent-owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds'))"
        ).bind(expiredRunId, expiredParentId, "expired-parent-run-key")
      ]);

      await runCron();
      let recoveredParent = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(expiredParentId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(recoveredParent).toMatchObject({
        status: "queued",
        assigned_agent_id: null,
        attempts: 1
      });
      expect(recoveredParent?.next_attempt_at).toBeTruthy();

      await env.DB.prepare(
        "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
      ).bind(expiredParentId).run();
      await runCron();
      recoveredParent = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(expiredParentId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(recoveredParent).toMatchObject({
        status: "running",
        assigned_agent_id: expiredCoordinatorPayload.agent.id,
        attempts: 2,
        next_attempt_at: null
      });
      const expiredDescendants = await env.DB.prepare(
        "SELECT status FROM tasks WHERE id IN (?, ?) ORDER BY task_depth"
      ).bind(expiredChildId, expiredGrandchildId).all<{ status: string }>();
      expect(expiredDescendants.results?.every(item => item.status === "cancelled")).toBe(true);
      const expiredRun = await env.DB.prepare(
        "SELECT status, lease_owner FROM coordinator_runs WHERE id = ?"
      ).bind(expiredRunId).first<{ status: string; lease_owner: string | null }>();
      expect(expiredRun).toMatchObject({ status: "cancelled", lease_owner: null });
      const expiredWorkerState = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(expiredWorkerPayload.agent.id).first<{ status: string }>();
      expect(expiredWorkerState?.status).toBe("idle");
      const expiredChildEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id IN (?, ?) AND event_type = 'cancelled'"
      ).bind(expiredChildId, expiredGrandchildId).first<{ total: number }>();
      expect(expiredChildEvents?.total).toBe(2);
      const expiredParentRetryEvent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'requeued'"
      ).bind(expiredParentId).first<{ total: number }>();
      expect(expiredParentRetryEvent?.total).toBe(1);
      // Clean up the retried root so it cannot interfere with later Cron race fixtures.
      await env.DB.batch([
        env.DB.prepare("UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL WHERE id = ? AND status = 'running'").bind(expiredParentId),
        env.DB.prepare("UPDATE agents SET status = 'idle' WHERE id = ?").bind(expiredCoordinatorPayload.agent.id)
      ]);

      // Repeated lease expiry must increment attempts only on successful redispatch.
      // Two overlapping Cron runs must not consume two attempts or duplicate retry events.
      const retryOrgResponse = await api("/api/organizations", "POST", { name: "Lease Retry Exhaustion Org" });
      const retryOrgPayload = await retryOrgResponse.json() as { organization: { id: string } };
      const retryWorkerResponse = await api("/api/agents", "POST", {
        organization_id: retryOrgPayload.organization.id,
        name: "Lease Retry Worker",
        role: "worker",
        provider: "test"
      });
      const retryWorkerPayload = await retryWorkerResponse.json() as { agent: { id: string } };
      const retryExhaustionParentId = crypto.randomUUID();
      const retryTaskId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Retry fixture parent', '', 3, 'succeeded', 0)"
        ).bind(retryExhaustionParentId, retryOrgPayload.organization.id),
        env.DB.prepare(
          "UPDATE agents SET status = 'working' WHERE id = ?"
        ).bind(retryWorkerPayload.agent.id),
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Retry exhaustion task', '', 2, 'running', ?, ?, 1, 1, 3, '2000-01-01T00:00:00.000Z')"
        ).bind(retryTaskId, retryOrgPayload.organization.id, retryWorkerPayload.agent.id, retryExhaustionParentId)
      ]);

      await runCron();
      let retryState = await env.DB.prepare(
        "SELECT status, attempts, assigned_agent_id, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryTaskId).first<{ status: string; attempts: number; assigned_agent_id: string | null; next_attempt_at: string | null }>();
      expect(retryState).toMatchObject({
        status: "queued",
        attempts: 1,
        assigned_agent_id: null
      });
      expect(retryState?.next_attempt_at).toBeTruthy();

      await env.DB.prepare(
        "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
      ).bind(retryTaskId).run();
      await runCron();
      retryState = await env.DB.prepare(
        "SELECT status, attempts, assigned_agent_id, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryTaskId).first<{ status: string; attempts: number; assigned_agent_id: string | null; next_attempt_at: string | null }>();
      expect(retryState).toMatchObject({
        status: "running",
        attempts: 2,
        assigned_agent_id: retryWorkerPayload.agent.id,
        next_attempt_at: null
      });

      await env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'running'"
      ).bind(retryTaskId).run();
      await Promise.all([runCron(), runCron()]);
      retryState = await env.DB.prepare(
        "SELECT status, attempts, assigned_agent_id, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryTaskId).first<{ status: string; attempts: number; assigned_agent_id: string | null; next_attempt_at: string | null }>();
      expect(retryState).toMatchObject({
        status: "queued",
        attempts: 2,
        assigned_agent_id: null
      });
      expect(retryState?.next_attempt_at).toBeTruthy();

      await env.DB.prepare(
        "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
      ).bind(retryTaskId).run();
      await runCron();
      retryState = await env.DB.prepare(
        "SELECT status, attempts, assigned_agent_id, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryTaskId).first<{ status: string; attempts: number; assigned_agent_id: string | null; next_attempt_at: string | null }>();
      expect(retryState).toMatchObject({
        status: "running",
        attempts: 3,
        assigned_agent_id: retryWorkerPayload.agent.id,
        next_attempt_at: null
      });

      await env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'running'"
      ).bind(retryTaskId).run();
      await runCron();
      retryState = await env.DB.prepare(
        "SELECT status, attempts, lease_expires_at, assigned_agent_id, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(retryTaskId).first<{ status: string; attempts: number; lease_expires_at: string | null; assigned_agent_id: string | null; next_attempt_at: string | null }>();
      expect(retryState).toMatchObject({
        status: "failed",
        attempts: 3,
        lease_expires_at: null
      });
      const retryEventCounts = await env.DB.prepare(
        "SELECT SUM(CASE WHEN event_type = 'requeued' THEN 1 ELSE 0 END) AS requeued, SUM(CASE WHEN event_type = 'failed' THEN 1 ELSE 0 END) AS failed FROM task_events WHERE task_id = ?"
      ).bind(retryTaskId).first<{ requeued: number; failed: number }>();
      expect(retryEventCounts).toMatchObject({ requeued: 2, failed: 1 });
      const retryWorkerState = await env.DB.prepare(
        "SELECT status FROM agents WHERE id = ?"
      ).bind(retryWorkerPayload.agent.id).first<{ status: string }>();
      expect(retryWorkerState?.status).toBe("idle");

      // Concurrent manual assignment must not let one agent own two active tasks.
      const raceOrgResponse = await api("/api/organizations", "POST", { name: "Assignment Race Org" });
      const raceOrgPayload = await raceOrgResponse.json() as { organization: { id: string } };
      const raceAgentResponse = await api("/api/agents", "POST", {
        organization_id: raceOrgPayload.organization.id,
        name: "Race Coordinator",
        role: "coordinator",
        provider: "test"
      });
      const raceAgentPayload = await raceAgentResponse.json() as { agent: { id: string } };
      const raceTaskIds: string[] = [];
      for (const title of ["Race task A", "Race task B"]) {
        const response = await api("/api/tasks", "POST", {
          organization_id: raceOrgPayload.organization.id,
          title,
          description: "Concurrent assignment regression",
          priority: 2
        });
        const payload = await response.json() as { task: { id: string } };
        raceTaskIds.push(payload.task.id);
      }
      const raceResults = await Promise.all(raceTaskIds.map(taskId =>
        api("/api/tasks/" + taskId + "/assign", "POST", { agent_id: raceAgentPayload.agent.id })
      ));
      const raceStatuses = await Promise.all(raceResults.map(response => response.status));
      expect(raceStatuses.filter(status => status === 200)).toHaveLength(1);
      expect(raceStatuses.filter(status => status === 409)).toHaveLength(1);
      const activeRaceTasks = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE assigned_agent_id = ? AND status = 'running'"
      ).bind(raceAgentPayload.agent.id).first<{ total: number }>();
      expect(activeRaceTasks?.total).toBe(1);
      // Retire the fixture's remaining active coordinator task so the next
      // Cron concurrency assertion observes only its dedicated test task.
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL WHERE assigned_agent_id = ? AND status = 'running'"
        ).bind(raceAgentPayload.agent.id),
        env.DB.prepare(
          "UPDATE agents SET status = 'idle' WHERE id = ?"
        ).bind(raceAgentPayload.agent.id)
      ]);

      // Two simultaneous Cron invocations must not submit the same coordinator run twice.
      const cronRaceOrgResponse = await api("/api/organizations", "POST", { name: "Cron Concurrency Org" });
      const cronRaceOrgPayload = await cronRaceOrgResponse.json() as { organization: { id: string } };
      const cronRaceAgentResponse = await api("/api/agents", "POST", {
        organization_id: cronRaceOrgPayload.organization.id,
        name: "Cron Race Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const cronRaceAgentPayload = await cronRaceAgentResponse.json() as { agent: { id: string } };
      const cronRaceTaskResponse = await api("/api/tasks", "POST", {
        organization_id: cronRaceOrgPayload.organization.id,
        title: "Concurrent Cron task",
        description: "Only one Hermes admission may be active",
        priority: 1
      });
      const cronRaceTaskPayload = await cronRaceTaskResponse.json() as { task: { id: string } };
      const cronRaceTaskId = cronRaceTaskPayload.task.id;
      const cronRaceAssign = await api("/api/tasks/" + cronRaceTaskId + "/assign", "POST", {
        agent_id: cronRaceAgentPayload.agent.id
      });
      expect(cronRaceAssign.status).toBe(200);

      const cronRaceTask = await env.DB.prepare(
        "SELECT attempts FROM tasks WHERE id = ?"
      ).bind(cronRaceTaskId).first<{ attempts: number }>();
      expect(cronRaceTask?.attempts).toBeGreaterThan(0);
      const cronRaceRunId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) VALUES (?, ?, ?, 'plan', ?, 'submitting')"
      ).bind(cronRaceRunId, cronRaceTaskId, cronRaceTask?.attempts, "cron-race-idempotency-key").run();

      let markAdmissionEntered!: () => void;
      const admissionEntered = new Promise<void>(resolve => {
        markAdmissionEntered = resolve;
      });
      let resolveAdmission!: (response: Response) => void;
      const delayedAdmission = new Promise<Response>(resolve => {
        resolveAdmission = resolve;
      });
      let concurrentAdmissionCount = 0;
      const concurrencyFetch = globalThis.fetch;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/capabilities") {
          return Response.json({
            platform: "hermes-agent",
            model: "test-hermes",
            auth: { required: true },
            features: { responses_api: true }
          });
        }
        if (url.pathname === "/v1/toolsets") {
          return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
        }
        if (url.pathname === "/v1/runs" && init?.method === "POST") {
          concurrentAdmissionCount += 1;
          markAdmissionEntered();
          if (concurrentAdmissionCount === 1) return delayedAdmission;
          return Response.json({ run_id: "unexpected_duplicate_admission", status: "started" }, { status: 202 });
        }
        return Response.json({ error: "unexpected_concurrency_test_request", path: url.pathname }, { status: 500 });
      };

      try {
        const firstCronContext = createExecutionContext();
        await worker.scheduled({} as ScheduledController, schedulerTestEnv(), firstCronContext);
        await admissionEntered;

        const secondCronContext = createExecutionContext();
        await worker.scheduled({} as ScheduledController, schedulerTestEnv(), secondCronContext);
        await waitOnExecutionContext(secondCronContext);

        expect(concurrentAdmissionCount).toBe(1);
        const activeRunLease = await env.DB.prepare(
          "SELECT lease_owner, status FROM coordinator_runs WHERE id = ?"
        ).bind(cronRaceRunId).first<{ lease_owner: string | null; status: string }>();
        expect(activeRunLease?.lease_owner).toBeTruthy();
        expect(activeRunLease?.status).toBe("submitting");

        resolveAdmission(Response.json({ run_id: "run_cronrace01", status: "started" }, { status: 202 }));
        await waitOnExecutionContext(firstCronContext);

        const committedCronRun = await env.DB.prepare(
          "SELECT hermes_run_id, status, lease_owner FROM coordinator_runs WHERE id = ?"
        ).bind(cronRaceRunId).first<{ hermes_run_id: string | null; status: string; lease_owner: string | null }>();
        expect(committedCronRun).toMatchObject({
          hermes_run_id: "run_cronrace01",
          status: "running",
          lease_owner: null
        });
        const cronRunCount = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'plan'"
        ).bind(cronRaceTaskId, cronRaceTask?.attempts).first<{ total: number }>();
        expect(cronRunCount?.total).toBe(1);
        expect(concurrentAdmissionCount).toBe(1);
      } finally {
        globalThis.fetch = concurrencyFetch;
      }

      // A delayed admission response from a superseded lease owner must not commit.
      const staleOrgResponse = await api("/api/organizations", "POST", { name: "Stale Coordinator Lease Org" });
      const staleOrgPayload = await staleOrgResponse.json() as { organization: { id: string } };
      const supersededAgentResponse = await api("/api/agents", "POST", {
        organization_id: staleOrgPayload.organization.id,
        name: "Stale Lease Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const supersededAgentPayload = await supersededAgentResponse.json() as { agent: { id: string } };
      const staleTaskResponse = await api("/api/tasks", "POST", {
        organization_id: staleOrgPayload.organization.id,
        title: "Superseded coordinator admission",
        description: "A delayed admission response must not overwrite a newer lease owner",
        priority: 1
      });
      const staleTaskPayload = await staleTaskResponse.json() as { task: { id: string } };
      const staleAssignResponse = await api("/api/tasks/" + staleTaskPayload.task.id + "/assign", "POST", {
        agent_id: supersededAgentPayload.agent.id
      });
      expect(staleAssignResponse.status).toBe(200);
      const staleTaskState = await env.DB.prepare("SELECT attempts FROM tasks WHERE id = ?")
        .bind(staleTaskPayload.task.id).first<{ attempts: number }>();
      const staleRunId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) VALUES (?, ?, ?, 'plan', ?, 'submitting')"
      ).bind(staleRunId, staleTaskPayload.task.id, staleTaskState?.attempts, "stale-owner-idempotency-key").run();

      let markStaleAdmissionEntered!: () => void;
      const staleAdmissionEntered = new Promise<void>(resolve => {
        markStaleAdmissionEntered = resolve;
      });
      let resolveStaleAdmission!: (response: Response) => void;
      const delayedStaleAdmission = new Promise<Response>(resolve => {
        resolveStaleAdmission = resolve;
      });
      const staleFetchOriginal = globalThis.fetch;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/capabilities") {
          return Response.json({
            platform: "hermes-agent",
            model: "test-hermes",
            auth: { required: true },
            features: { responses_api: true }
          });
        }
        if (url.pathname === "/v1/toolsets") {
          return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
        }
        if (url.pathname === "/v1/runs" && init?.method === "POST") {
          markStaleAdmissionEntered();
          return delayedStaleAdmission;
        }
        return Response.json({ error: "unexpected_stale_owner_request", path: url.pathname }, { status: 500 });
      };

      try {
        const staleCronContext = createExecutionContext();
        const staleSchedulerEnv = new Proxy(schedulerTestEnv(), {
          get(target, property, receiver) {
            if (property === "HERMES_DAILY_RUN_LIMIT") return "1000";
            return Reflect.get(target, property, receiver);
          }
        }) as Cloudflare.Env;
        await worker.scheduled({} as ScheduledController, staleSchedulerEnv, staleCronContext);
        await staleAdmissionEntered;

        await env.DB.prepare(
          "UPDATE coordinator_runs SET lease_owner = 'replacement-owner', lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds') WHERE id = ?"
        ).bind(staleRunId).run();

        resolveStaleAdmission(Response.json({ run_id: "run_stale01", status: "started" }, { status: 202 }));
        await waitOnExecutionContext(staleCronContext);

        const staleRunAfterResponse = await env.DB.prepare(
          "SELECT hermes_run_id, status, lease_owner FROM coordinator_runs WHERE id = ?"
        ).bind(staleRunId).first<{ hermes_run_id: string | null; status: string; lease_owner: string | null }>();
        expect(staleRunAfterResponse).toMatchObject({
          hermes_run_id: null,
          status: "submitting",
          lease_owner: "replacement-owner"
        });
      } finally {
        globalThis.fetch = staleFetchOriginal;
      }

      // An administrator must be able to cancel a task before it is assigned.
      const queuedCancelOrgResponse = await api("/api/organizations", "POST", { name: "Queued Cancellation Org" });
      const queuedCancelOrgPayload = await queuedCancelOrgResponse.json() as { organization: { id: string } };
      const queuedCancelTaskResponse = await api("/api/tasks", "POST", {
        organization_id: queuedCancelOrgPayload.organization.id,
        title: "Cancel before assignment",
        description: "Queued task cancellation regression",
        priority: 2
      });
      const queuedCancelTaskPayload = await queuedCancelTaskResponse.json() as { task: { id: string } };
      const queuedCancelResult = await api("/api/tasks/" + queuedCancelTaskPayload.task.id + "/finish", "POST", { status: "cancelled" });
      expect(queuedCancelResult.status).toBe(200);
      const queuedCancelledTask = await env.DB.prepare(
        "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
      ).bind(queuedCancelTaskPayload.task.id).first<{ status: string; assigned_agent_id: string | null }>();
      expect(queuedCancelledTask).toMatchObject({ status: "cancelled", assigned_agent_id: null });
      const queuedCancelEvent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'cancelled'"
      ).bind(queuedCancelTaskPayload.task.id).first<{ total: number }>();
      expect(queuedCancelEvent?.total).toBe(1);

      // Unserviceable queued roots must not occupy the dispatch window ahead of an executable child task.
      const starvationOrgResponse = await api("/api/organizations", "POST", { name: "Queue Starvation Regression Org" });
      const starvationOrgPayload = await starvationOrgResponse.json() as { organization: { id: string } };
      const starvationOrgId = starvationOrgPayload.organization.id;
      const starvationWorkerResponse = await api("/api/agents", "POST", {
        organization_id: starvationOrgId,
        name: "Only Worker",
        role: "worker",
        provider: "test"
      });
      const starvationWorkerPayload = await starvationWorkerResponse.json() as { agent: { id: string } };
      const starvationParentId = crypto.randomUUID();
      const starvationChildId = crypto.randomUUID();
      const starvationSeeds: D1PreparedStatement[] = [];
      for (let index = 0; index < 10; index += 1) {
        starvationSeeds.push(env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, ?, '', 1, 'queued', 0)"
        ).bind(crypto.randomUUID(), starvationOrgId, "Blocked root " + index));
      }
      starvationSeeds.push(env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Completed parent', '', 1, 'succeeded', 0)"
      ).bind(starvationParentId, starvationOrgId));
      starvationSeeds.push(env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Executable child', '', 1, 'queued', ?, 1)"
      ).bind(starvationChildId, starvationOrgId, starvationParentId));
      await env.DB.batch(starvationSeeds);

      const starvationCronContext = createExecutionContext();
      await worker.scheduled({} as ScheduledController, { ...schedulerTestEnv(), HERMES_API_URL: undefined, HERMES_API_KEY: undefined } as unknown as Cloudflare.Env, starvationCronContext);
      await waitOnExecutionContext(starvationCronContext);
      const dispatchedChild = await env.DB.prepare(
        "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
      ).bind(starvationChildId).first<{ status: string; assigned_agent_id: string | null }>();
      expect(dispatchedChild).toMatchObject({
        status: "running",
        assigned_agent_id: starvationWorkerPayload.agent.id
      });
      const blockedRoots = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE organization_id = ? AND status = 'queued' AND task_depth = 0"
      ).bind(starvationOrgId).first<{ total: number }>();
      expect(blockedRoots?.total).toBe(10);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20000);

  it("routes [repo-check] tasks to the GitHub Actions worker instead of older external workers", async () => {
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "GitHub Worker Routing Regression Org"
    });
    expect(organizationResponse.status).toBe(201);
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;

    const externalWorkerResponse = await api("/api/agents", "POST", {
      organization_id: organizationId,
      name: "Older External Worker",
      role: "worker",
      provider: "external"
    });
    expect(externalWorkerResponse.status).toBe(201);
    const externalWorkerPayload = await externalWorkerResponse.json() as { agent: { id: string } };

    const githubWorkerResponse = await api("/api/agents", "POST", {
      organization_id: organizationId,
      name: "GitHub Actions Worker",
      role: "worker",
      provider: "github-actions"
    });
    expect(githubWorkerResponse.status).toBe(201);
    const githubWorkerPayload = await githubWorkerResponse.json() as { agent: { id: string } };

    const parentId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Completed parent', '', 1, 'succeeded', 0)"
      ).bind(parentId, organizationId),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, '[repo-check] GitHub worker routing', '', 1, 'queued', ?, 1)"
      ).bind(childId, organizationId, parentId)
    ]);

    await runCron();

    const child = await env.DB.prepare(
      "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
    ).bind(childId).first<{ status: string; assigned_agent_id: string | null }>();
    const externalWorker = await env.DB.prepare(
      "SELECT status FROM agents WHERE id = ?"
    ).bind(externalWorkerPayload.agent.id).first<{ status: string }>();
    const githubWorker = await env.DB.prepare(
      "SELECT status FROM agents WHERE id = ?"
    ).bind(githubWorkerPayload.agent.id).first<{ status: string }>();

    expect(child).toMatchObject({
      status: "running",
      assigned_agent_id: githubWorkerPayload.agent.id
    });
    expect(externalWorker?.status).toBe("idle");
    expect(githubWorker?.status).toBe("working");

    // The inspection profile is also restricted to the GitHub Actions executor.
    await env.DB.batch([
      env.DB.prepare("UPDATE tasks SET status = 'succeeded', lease_expires_at = NULL WHERE id = ?").bind(childId),
      env.DB.prepare("UPDATE agents SET status = 'idle' WHERE id = ?").bind(githubWorkerPayload.agent.id)
    ]);
    const inspectChildId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, '[repo-inspect] GitHub repository inventory', '', 1, 'queued', ?, 1)"
    ).bind(inspectChildId, organizationId, parentId).run();
    await runCron();
    const inspectChild = await env.DB.prepare(
      "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
    ).bind(inspectChildId).first<{ status: string; assigned_agent_id: string | null }>();
    expect(inspectChild).toMatchObject({
      status: "running",
      assigned_agent_id: githubWorkerPayload.agent.id
    });

    const manualInspectId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, '[repo-inspect] Manual routing guard', '', 1, 'queued', ?, 1)"
    ).bind(manualInspectId, organizationId, parentId).run();
    const forbiddenExternalAssign = await api("/api/tasks/" + manualInspectId + "/assign", "POST", {
      agent_id: externalWorkerPayload.agent.id
    });
    expect(forbiddenExternalAssign.status).toBe(409);
    expect(await forbiddenExternalAssign.json()).toMatchObject({ error: "agent_or_task_assignment_conflict" });
  });

  it("dispatches fairly across organizations instead of draining one organization first", async () => {
    const createOrganization = async (name: string) => {
      const response = await api("/api/organizations", "POST", { name });
      expect(response.status).toBe(201);
      const payload = await response.json() as { organization: { id: string } };
      return payload.organization.id;
    };
    const createWorker = async (organizationId: string, name: string) => {
      const response = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name,
        role: "worker",
        provider: "external"
      });
      expect(response.status).toBe(201);
    };
    const orgA = await createOrganization("Fair Queue Org A");
    const orgB = await createOrganization("Fair Queue Org B");
    await Promise.all([
      createWorker(orgA, "A Worker 1"),
      createWorker(orgA, "A Worker 2"),
      createWorker(orgB, "B Worker 1"),
      createWorker(orgB, "B Worker 2")
    ]);

    const parentA = crypto.randomUUID();
    const parentB = crypto.randomUUID();
    const tasksA = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const tasksB = [crypto.randomUUID(), crypto.randomUUID()];
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Fair parent A', '', 3, 'succeeded', 0)").bind(parentA, orgA),
      env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Fair parent B', '', 3, 'succeeded', 0)").bind(parentB, orgB),
      ...tasksA.map((id, index) => env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, ?, '', 2, 'queued', ?, 1)").bind(id, orgA, "Org A task " + index, parentA)),
      ...tasksB.map((id, index) => env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, ?, '', 2, 'queued', ?, 1)").bind(id, orgB, "Org B task " + index, parentB))
    ]);

    await runCron();
    const firstWave = await env.DB.prepare(
      "SELECT organization_id, COUNT(*) AS assigned FROM tasks WHERE id IN (?, ?, ?, ?, ?) AND status = 'running' GROUP BY organization_id"
    ).bind(...tasksA, ...tasksB).all<{ organization_id: string; assigned: number }>();
    expect(firstWave.results?.length).toBe(2);
    expect(firstWave.results?.every(row => row.assigned === 1)).toBe(true);

    await runCron();
    const secondWave = await env.DB.prepare(
      "SELECT organization_id, COUNT(*) AS assigned FROM tasks WHERE id IN (?, ?, ?, ?, ?) AND status = 'running' GROUP BY organization_id"
    ).bind(...tasksA, ...tasksB).all<{ organization_id: string; assigned: number }>();
    const assignedByOrg = new Map((secondWave.results ?? []).map(row => [row.organization_id, row.assigned]));
    expect(assignedByOrg.get(orgA)).toBe(2);
    expect(assignedByOrg.get(orgB)).toBe(2);
    const remainingA = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE id IN (?, ?, ?) AND status = 'queued'"
    ).bind(...tasksA).first<{ total: number }>();
    expect(remainingA?.total).toBe(1);
  });

  it("pauses queued organization work without interrupting active tasks and resumes cleanly", async () => {
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "Pause Resume Organization"
    });
    expect(organizationResponse.status).toBe(201);
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;

    const createWorker = async (name: string) => {
      const response = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name,
        role: "worker",
        provider: "external"
      });
      expect(response.status).toBe(201);
      return await response.json() as { agent: { id: string } };
    };
    const activeWorker = await createWorker("Active worker");
    const queuedWorker = await createWorker("Queued worker");

    const parentId = crypto.randomUUID();
    const activeTaskId = crypto.randomUUID();
    const queuedTaskId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Pause fixture parent', '', 2, 'succeeded', 0)"
      ).bind(parentId, organizationId),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, lease_expires_at) VALUES (?, ?, 'Already running task', '', 2, 'running', ?, ?, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
      ).bind(activeTaskId, organizationId, activeWorker.agent.id, parentId),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'Queued while paused', '', 2, 'queued', ?, 1)"
      ).bind(queuedTaskId, organizationId, parentId),
      env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(activeWorker.agent.id)
    ]);

    const pauseResponse = await api(`/api/organizations/${organizationId}/pause`, "POST", {
      reason: "maintenance window"
    });
    expect(pauseResponse.status).toBe(200);
    const pausePayload = await pauseResponse.json() as {
      paused: boolean;
      active_tasks_continue: boolean;
      active_tasks: number;
      queued_tasks: number;
    };
    expect(pausePayload).toMatchObject({
      paused: true,
      active_tasks_continue: true,
      active_tasks: 1,
      queued_tasks: 1
    });

    const queueResponse = await api("/api/queue", "GET");
    const queuePayload = await queueResponse.json() as { queue: Array<{ id: string }> };
    expect(queuePayload.queue.some(task => task.id === queuedTaskId)).toBe(false);

    const manualAssign = await api(`/api/tasks/${queuedTaskId}/assign`, "POST", {
      agent_id: queuedWorker.agent.id
    });
    expect(manualAssign.status).toBe(409);
    expect(await manualAssign.json()).toMatchObject({ error: "organization_paused" });

    await runCron();
    let taskStates = await env.DB.prepare(
      "SELECT id, status FROM tasks WHERE id IN (?, ?) ORDER BY id"
    ).bind(activeTaskId, queuedTaskId).all<{ id: string; status: string }>();
    expect(taskStates.results?.find(task => task.id === activeTaskId)?.status).toBe("running");
    expect(taskStates.results?.find(task => task.id === queuedTaskId)?.status).toBe("queued");

    const resumeResponse = await api(`/api/organizations/${organizationId}/resume`, "POST", {});
    expect(resumeResponse.status).toBe(200);
    expect(await resumeResponse.json()).toMatchObject({ paused: false, was_paused: true, queued_tasks_ready: 1 });

    await runCron();
    const resumedTask = await env.DB.prepare(
      "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
    ).bind(queuedTaskId).first<{ status: string; assigned_agent_id: string | null }>();
    expect(resumedTask).toMatchObject({
      status: "running",
      assigned_agent_id: queuedWorker.agent.id
    });
    const stillRunning = await env.DB.prepare(
      "SELECT status, assigned_agent_id FROM tasks WHERE id = ?"
    ).bind(activeTaskId).first<{ status: string; assigned_agent_id: string | null }>();
    expect(stillRunning).toMatchObject({
      status: "running",
      assigned_agent_id: activeWorker.agent.id
    });
  });

  it("exposes idempotent MCP organization pause and resume controls", async () => {
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "MCP Pause Resume Organization"
    });
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;
    const mcpEnv = { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" } as unknown as Cloudflare.Env;
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const response = await worker.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer mcp-test-secret",
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      }), mcpEnv);
      expect(response.status).toBe(200);
      const payload = await response.json() as { result: { content: Array<{ text: string }> } };
      return JSON.parse(payload.result.content[0].text) as Record<string, unknown>;
    };

    const pauseArgs = {
      organization_id: organizationId,
      reason: "maintenance window",
      idempotency_key: "pause-org-" + organizationId.slice(0, 8)
    };
    const paused = await mcpCall("paperclip_pause_organization", pauseArgs);
    const pauseReplay = await mcpCall("paperclip_pause_organization", pauseArgs);
    expect(paused).toMatchObject({
      organization: { id: organizationId, paused: true, pause_reason: "maintenance window", active_tasks_continue: true }
    });
    expect(pauseReplay).toEqual(paused);

    const pauseState = await env.DB.prepare(
      "SELECT paused_at, pause_reason FROM organizations WHERE id = ?"
    ).bind(organizationId).first<{ paused_at: string | null; pause_reason: string | null }>();
    expect(pauseState?.paused_at).toBeTruthy();
    expect(pauseState?.pause_reason).toBe("maintenance window");

    const resumeArgs = {
      organization_id: organizationId,
      idempotency_key: "resume-org-" + organizationId.slice(0, 8)
    };
    const resumed = await mcpCall("paperclip_resume_organization", resumeArgs);
    const resumeReplay = await mcpCall("paperclip_resume_organization", resumeArgs);
    expect(resumed).toMatchObject({
      organization: { id: organizationId, paused: false, was_paused: true }
    });
    expect(resumeReplay).toEqual(resumed);
    const resumedState = await env.DB.prepare(
      "SELECT paused_at, pause_reason FROM organizations WHERE id = ?"
    ).bind(organizationId).first<{ paused_at: string | null; pause_reason: string | null }>();
    expect(resumedState).toMatchObject({ paused_at: null, pause_reason: null });
  });

  it("exposes idempotent MCP task cancellation with descendant cascade", async () => {
    const organizationResponse = await api("/api/organizations", "POST", { name: "MCP Task Cancellation Org" });
    const organization = await organizationResponse.json() as { organization: { id: string } };
    const taskResponse = await api("/api/tasks", "POST", {
      organization_id: organization.organization.id,
      title: "MCP cancellation root",
      description: "Cancel this task and its descendants.",
      priority: 2
    });
    const taskPayload = await taskResponse.json() as { task: { id: string } };
    const rootId = taskPayload.task.id;
    const childId = crypto.randomUUID();
    const grandchildId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'MCP cancellation child', '', 2, 'queued', ?, 1)"
      ).bind(childId, organization.organization.id, rootId),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, parent_task_id, task_depth) VALUES (?, ?, 'MCP cancellation grandchild', '', 2, 'queued', ?, 2)"
      ).bind(grandchildId, organization.organization.id, childId)
    ]);

    const mcpEnv = { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-cancel-test-secret" } as unknown as Cloudflare.Env;
    const mcpCancel = async (args: Record<string, unknown>) => {
      const response = await worker.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer mcp-cancel-test-secret",
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "paperclip_cancel_task", arguments: args } })
      }), mcpEnv);
      return { response, payload: await response.json() as { result?: { content: Array<{ text: string }> }; error?: { message: string } } };
    };
    const args = {
      task_id: rootId,
      reason: "cancelled by coordinator",
      idempotency_key: "cancel-task-" + rootId.slice(0, 8)
    };
    const first = await mcpCancel(args);
    expect(first.response.status).toBe(200);
    const firstData = JSON.parse(first.payload.result!.content[0].text) as Record<string, unknown>;
    expect(firstData).toMatchObject({
      cancelled: true,
      task_id: rootId,
      already_cancelled: false,
      descendants_cancelled: 2
    });
    const replay = await mcpCancel(args);
    expect(replay.response.status).toBe(200);
    const replayData = JSON.parse(replay.payload.result!.content[0].text) as Record<string, unknown>;
    expect(replayData).toEqual(firstData);

    const tree = await env.DB.prepare(
      "SELECT id, status FROM tasks WHERE id IN (?, ?, ?)"
    ).bind(rootId, childId, grandchildId).all<{ id: string; status: string }>();
    expect(tree.results).toHaveLength(3);
    expect(tree.results?.every(item => item.status === "cancelled")).toBe(true);
    const eventCount = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM task_events WHERE task_id IN (?, ?, ?) AND event_type = 'cancelled'"
    ).bind(rootId, childId, grandchildId).first<{ total: number }>();
    expect(eventCount?.total).toBe(3);
  });

  it("retries explicit worker failures with bounded backoff and deduplicated events", async () => {
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "Explicit Failure Retry Organization"
    });
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;
    const workerResponse = await api("/api/agents", "POST", {
      organization_id: organizationId,
      name: "Failure Retry Worker",
      role: "worker",
      provider: "test"
    });
    const workerPayload = await workerResponse.json() as { agent: { id: string }; agent_token: string };
    const parentId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Failure retry parent', '', 2, 'succeeded', 0)"
      ).bind(parentId, organizationId),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Explicit failure retry task', '', 2, 'running', ?, ?, 1, 1, 3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
      ).bind(taskId, organizationId, workerPayload.agent.id, parentId),
      env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(workerPayload.agent.id)
    ]);

    const failTask = async () => worker.fetch(new Request("https://paperclip.test/agent/tasks/" + taskId + "/complete", {
      method: "POST",
      headers: {
        authorization: "Bearer " + workerPayload.agent_token,
        "content-type": "application/json",
        ...(await leaseHeaders(taskId))
      },
      body: JSON.stringify({ status: "failed", failure_class: "transient", summary: "simulated transient executor failure" })
    }), env);
    const concurrentFailures = await Promise.all([failTask(), failTask()]);
    expect(concurrentFailures.some(response => response.status === 200)).toBe(true);

    let taskState = await env.DB.prepare(
      "SELECT status, assigned_agent_id, attempts, max_attempts, next_attempt_at FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; max_attempts: number; next_attempt_at: string | null }>();
    expect(taskState).toMatchObject({ status: "queued", assigned_agent_id: null, attempts: 1, max_attempts: 3 });
    expect(taskState?.next_attempt_at).toBeTruthy();
    const firstRetryEvents = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'retry_scheduled'"
    ).bind(taskId).first<{ total: number }>();
    expect(firstRetryEvents?.total).toBe(1);

    await runCron();
    const delayedState = await env.DB.prepare(
      "SELECT status, attempts FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; attempts: number }>();
    expect(delayedState).toMatchObject({ status: "queued", attempts: 1 });

    await env.DB.prepare(
      "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
    ).bind(taskId).run();
    await runCron();
    const secondAttempt = await env.DB.prepare(
      "SELECT status, assigned_agent_id, attempts FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number }>();
    expect(secondAttempt).toMatchObject({ status: "running", assigned_agent_id: workerPayload.agent.id, attempts: 2 });

    const secondFailure = await failTask();
    expect(secondFailure.status).toBe(200);
    const secondFailureState = await env.DB.prepare(
      "SELECT status, attempts, next_attempt_at FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; attempts: number; next_attempt_at: string | null }>();
    expect(secondFailureState?.status).toBe("queued");
    expect(secondFailureState?.attempts).toBe(2);
    expect(secondFailureState?.next_attempt_at).toBeTruthy();

    await env.DB.prepare(
      "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
    ).bind(taskId).run();
    await runCron();
    const thirdAttempt = await env.DB.prepare(
      "SELECT status, assigned_agent_id, attempts FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number }>();
    expect(thirdAttempt).toMatchObject({ status: "running", assigned_agent_id: workerPayload.agent.id, attempts: 3 });

    const finalFailure = await failTask();
    expect(finalFailure.status).toBe(200);
    const finalState = await env.DB.prepare(
      "SELECT status, attempts, next_attempt_at FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; attempts: number; next_attempt_at: string | null }>();
    expect(finalState).toMatchObject({ status: "failed", attempts: 3, next_attempt_at: null });
    const retryEvents = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'retry_scheduled'"
    ).bind(taskId).first<{ total: number }>();
    expect(retryEvents?.total).toBe(2);
  });

  it("does not retry permanent or unclassified worker failures", async () => {
    const organizationResponse = await api("/api/organizations", "POST", { name: "Permanent Worker Failure Org" });
    const organization = await organizationResponse.json() as { organization: { id: string } };
    const workerResponse = await api("/api/agents", "POST", {
      organization_id: organization.organization.id,
      name: "Permanent Failure Worker",
      role: "worker",
      provider: "test"
    });
    const worker = await workerResponse.json() as { agent: { id: string }; agent_token: string };
    const parentId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Permanent failure parent', '', 2, 'succeeded', 0)"
      ).bind(parentId, organization.organization.id),
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, assigned_agent_id, parent_task_id, task_depth, attempts, max_attempts, lease_expires_at) VALUES (?, ?, 'Permanent failure task', '', 2, 'running', ?, ?, 1, 1, 3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'))"
      ).bind(taskId, organization.organization.id, worker.agent.id, parentId),
      env.DB.prepare("UPDATE agents SET status = 'working' WHERE id = ?").bind(worker.agent.id)
    ]);

    const complete = async (body: Record<string, unknown>) => workerModule.fetch(new Request(
      "https://paperclip.test/agent/tasks/" + taskId + "/complete",
      {
        method: "POST",
        headers: { authorization: "Bearer " + worker.agent_token, "content-type": "application/json", ...(await leaseHeaders(taskId)) },
        body: JSON.stringify(body)
      }
    ), env);
    const response = await complete({ status: "failed", failure_class: "permanent", summary: "lockfile mismatch" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      completed: true,
      status: "failed",
      retry_scheduled: false,
      failure_class: "permanent",
      retry_at: null
    });
    const state = await env.DB.prepare(
      "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
    expect(state).toMatchObject({ status: "failed", assigned_agent_id: worker.agent.id, attempts: 1, next_attempt_at: null });
    const agent = await env.DB.prepare("SELECT status FROM agents WHERE id = ?").bind(worker.agent.id).first<{ status: string }>();
    expect(agent?.status).toBe("idle");
    const retryEvents = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'retry_scheduled'"
    ).bind(taskId).first<{ total: number }>();
    expect(retryEvents?.total).toBe(0);
  });

  it("retries one transient Hermes summary failure without replaying completed child tasks", async () => {
    const originalFetch = globalThis.fetch;
    let summaryStarts = 0;
    let planStarts = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/capabilities") {
        return Response.json({ platform: "hermes-agent", model: "test-hermes", auth: { required: true }, features: { responses_api: true } });
      }
      if (url.pathname === "/v1/toolsets") {
        return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
      }
      if (url.pathname === "/v1/runs" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as { input: string };
        if (payload.input.startsWith("Подведи итог выполнения задачи")) {
          summaryStarts += 1;
          return Response.json({ run_id: "run_summary_retry_" + summaryStarts, status: "started" }, { status: 202 });
        }
        planStarts += 1;
        return Response.json({ run_id: "run_summary_retry_plan", status: "started" }, { status: 202 });
      }
      if (url.pathname === "/v1/runs/run_summary_retry_plan") {
        return Response.json({
          run_id: "run_summary_retry_plan",
          status: "completed",
          output: JSON.stringify({ subtasks: [{ title: "Summary retry child", description: "Complete one bounded test child.", priority: 2 }] }),
          provider: "groq",
          model: "openai/gpt-oss-20b",
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        });
      }
      if (url.pathname === "/v1/runs/run_summary_retry_1") {
        return Response.json({
          run_id: "run_summary_retry_1",
          status: "failed",
          error: "HTTP 503 temporary upstream failure",
          provider: "groq",
          model: "openai/gpt-oss-20b",
          usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 }
        });
      }
      if (url.pathname === "/v1/runs/run_summary_retry_2") {
        return Response.json({
          run_id: "run_summary_retry_2",
          status: "completed",
          output: JSON.stringify({ summary: "All child work completed and verified." }),
          provider: "cloudflare-workers-ai",
          model: "@cf/test-model",
          usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 }
        });
      }
      return Response.json({ error: "unexpected_test_request", path: url.pathname }, { status: 500 });
    };

    try {
      // Keep this integration scenario independent of earlier tests' daily Hermes budget fixtures.
      await env.DB.prepare("UPDATE coordinator_runs SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z'").run();
      const organizationResponse = await api("/api/organizations", "POST", { name: "Summary Retry Organization" });
      const organization = await organizationResponse.json() as { organization: { id: string } };
      const coordinatorResponse = await api("/api/agents", "POST", {
        organization_id: organization.organization.id,
        name: "Summary Retry Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const coordinator = await coordinatorResponse.json() as { agent: { id: string } };
      const workerResponse = await api("/api/agents", "POST", {
        organization_id: organization.organization.id,
        name: "Summary Retry Worker",
        role: "worker",
        provider: "test"
      });
      const worker = await workerResponse.json() as { agent: { id: string }; agent_token: string };
      const taskResponse = await api("/api/tasks", "POST", {
        organization_id: organization.organization.id,
        title: "Summary retry root task",
        description: "Plan one child and produce a final summary.",
        priority: 2
      });
      const rootPayload = await taskResponse.json() as { task: { id: string } };
      const rootId = rootPayload.task.id;

      await runCron();
      await runCron();
      await runCron();
      const child = await env.DB.prepare(
        "SELECT id, status, assigned_agent_id FROM tasks WHERE parent_task_id = ?"
      ).bind(rootId).first<{ id: string; status: string; assigned_agent_id: string | null }>();
      expect(child).toMatchObject({ status: "running", assigned_agent_id: worker.agent.id });
      expect(planStarts).toBe(1);

      const childComplete = await workerModule.fetch(new Request(
        "https://paperclip.test/agent/tasks/" + child!.id + "/complete",
        {
          method: "POST",
          headers: { authorization: "Bearer " + worker.agent_token, "content-type": "application/json", ...(await leaseHeaders(child!.id)) },
          body: JSON.stringify({ status: "succeeded", summary: "Child completed successfully." })
        }
      ), env);
      expect(childComplete.status).toBe(200);

      await runCron();
      expect(summaryStarts).toBe(1);
      await runCron();

      let rootState = await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(rootId).first<{ status: string }>();
      expect(rootState?.status).toBe("running");
      let summaryRun = await env.DB.prepare(
        "SELECT status, attempt_count, next_attempt_at, request_key, usage_json FROM coordinator_runs WHERE task_id = ? AND phase = 'summary'"
      ).bind(rootId).first<{ status: string; attempt_count: number; next_attempt_at: string | null; request_key: string; usage_json: string | null }>();
      expect(summaryRun).toMatchObject({ status: "submitting", attempt_count: 2 });
      expect(summaryRun?.next_attempt_at).toBeTruthy();
      expect(summaryRun?.request_key).toContain("-retry-2");
      expect(JSON.parse(summaryRun!.usage_json!)).toMatchObject({ input_tokens: 20, output_tokens: 5, total_tokens: 25 });

      const childCountBeforeRetry = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ?"
      ).bind(rootId).first<{ total: number }>();
      expect(childCountBeforeRetry?.total).toBe(1);
      await env.DB.prepare(
        "UPDATE coordinator_runs SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE task_id = ? AND phase = 'summary'"
      ).bind(rootId).run();

      await runCron();
      expect(summaryStarts).toBe(2);
      await runCron();

      rootState = await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(rootId).first<{ status: string }>();
      expect(rootState?.status).toBe("succeeded");
      summaryRun = await env.DB.prepare(
        "SELECT status, attempt_count, next_attempt_at, request_key, provider_name, model_name, usage_json FROM coordinator_runs WHERE task_id = ? AND phase = 'summary'"
      ).bind(rootId).first<{ status: string; attempt_count: number; next_attempt_at: string | null; request_key: string; provider_name: string | null; model_name: string | null; usage_json: string | null }>();
      expect(summaryRun).toMatchObject({
        status: "completed",
        attempt_count: 2,
        next_attempt_at: null,
        provider_name: "multiple",
        model_name: "multiple"
      });
      expect(JSON.parse(summaryRun!.usage_json!)).toMatchObject({ input_tokens: 50, output_tokens: 15, total_tokens: 65 });
      const childCountAfterRetry = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ?"
      ).bind(rootId).first<{ total: number }>();
      expect(childCountAfterRetry?.total).toBe(1);
      expect(summaryStarts).toBe(2);
      expect(planStarts).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries transient Hermes plan failures with bounded backoff", async () => {
    const originalFetch = globalThis.fetch;
    let runNumber = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/capabilities") {
        return Response.json({ platform: "hermes-agent", model: "test-hermes", auth: { required: true }, features: { responses_api: true } });
      }
      if (url.pathname === "/v1/toolsets") {
        return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
      }
      if (url.pathname === "/v1/runs" && init?.method === "POST") {
        runNumber += 1;
        return Response.json({ run_id: "run_plan_failure_" + runNumber, status: "started" }, { status: 202 });
      }
      const runMatch = url.pathname.match(/^\/v1\/runs\/(run_plan_failure_[0-9]+)$/);
      if (runMatch) {
        return Response.json({
          run_id: runMatch[1],
          status: "failed",
          error: "simulated transient model failure"
        });
      }
      return Response.json({ error: "unexpected_test_request", path: url.pathname }, { status: 500 });
    };

    try {
      // The preceding daily-quota test seeds 20 runs; age them out so this test exercises retry behavior.
      await env.DB.prepare("UPDATE coordinator_runs SET created_at = '2000-01-01T00:00:00.000Z'").run();
      const organizationResponse = await api("/api/organizations", "POST", {
        name: "Hermes Plan Retry Organization"
      });
      const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
      const organizationId = organizationPayload.organization.id;
      const coordinatorResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Plan Retry Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const coordinatorPayload = await coordinatorResponse.json() as { agent: { id: string } };
      const taskResponse = await api("/api/tasks", "POST", {
        organization_id: organizationId,
        title: "Retry transient Hermes plan failure",
        description: "The plan phase should retry once after a transient failure.",
        priority: 2
      });
      const taskPayload = await taskResponse.json() as { task: { id: string } };
      const taskId = taskPayload.task.id;
      await env.DB.prepare("UPDATE tasks SET max_attempts = 2 WHERE id = ?").bind(taskId).run();

      const assignment = await api("/api/tasks/" + taskId + "/assign", "POST", {
        agent_id: coordinatorPayload.agent.id
      });
      expect(assignment.status).toBe(200);

      await runCron();
      await runCron();
      const firstFailureState = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, max_attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; max_attempts: number; next_attempt_at: string | null }>();
      expect(firstFailureState).toMatchObject({ status: "queued", assigned_agent_id: null, attempts: 1, max_attempts: 2 });
      expect(firstFailureState?.next_attempt_at).toBeTruthy();
      expect(runNumber).toBe(1);

      await runCron();
      const stillBackedOff = await env.DB.prepare(
        "SELECT status, attempts FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string; attempts: number }>();
      expect(stillBackedOff).toMatchObject({ status: "queued", attempts: 1 });
      expect(runNumber).toBe(1);

      await env.DB.prepare(
        "UPDATE tasks SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ? AND status = 'queued'"
      ).bind(taskId).run();
      await runCron();
      const secondAssignment = await env.DB.prepare(
        "SELECT status, attempts, assigned_agent_id FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string; attempts: number; assigned_agent_id: string | null }>();
      expect(secondAssignment).toMatchObject({
        status: "running",
        attempts: 2,
        assigned_agent_id: coordinatorPayload.agent.id
      });

      await runCron();
      await runCron();
      const finalState = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(finalState).toMatchObject({ status: "failed", attempts: 2, next_attempt_at: null });
      expect(runNumber).toBe(2);
      const retryEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'retry_scheduled'"
      ).bind(taskId).first<{ total: number }>();
      const failedEvents = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM task_events WHERE task_id = ? AND event_type = 'failed'"
      ).bind(taskId).first<{ total: number }>();
      expect(retryEvents?.total).toBe(1);
      expect(failedEvents?.total).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("records sanitized provider/model token usage and exposes a read-only daily ledger", async () => {
    await env.DB.prepare("UPDATE coordinator_runs SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z'").run();
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "Model Usage Ledger Organization"
    });
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Usage ledger fixture', '', 2, 'succeeded', 0)"
      ).bind(taskId, organizationId),
      env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status, provider_name, model_name, usage_json) VALUES (?, ?, 1, 'plan', ?, 'completed', 'groq', 'openai/gpt-oss-20b', ?)"
      ).bind(runId, taskId, "usage-test-" + taskId, JSON.stringify({ input_tokens: 120, output_tokens: 40, total_tokens: 160 }))
    ]);

    const mcpEnv = { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-usage-test-secret" } as unknown as Cloudflare.Env;
    const response = await worker.fetch(new Request("https://paperclip.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer mcp-usage-test-secret",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "paperclip_get_model_usage", arguments: {} }
      })
    }), mcpEnv);
    expect(response.status).toBe(200);
    const payload = await response.json() as { result: { content: Array<{ text: string }> } };
    const usage = JSON.parse(payload.result.content[0].text) as {
      daily_runs: number;
      daily_tokens: { input: number; output: number; total: number };
      daily_token_limit: number;
      daily_tokens_remaining: number;
      token_limit_reached: boolean;
      token_limit_enforced: boolean;
      provider_usage: Array<{ provider: string; model: string; total_tokens: number }>;
    };
    expect(usage.daily_runs).toBeGreaterThanOrEqual(1);
    expect(usage.daily_tokens).toMatchObject({ input: 120, output: 40, total: 160 });
    expect(usage.daily_token_limit).toBe(100000);
    expect(usage.daily_tokens_remaining).toBe(99840);
    expect(usage.token_limit_reached).toBe(false);
    expect(usage.token_limit_enforced).toBe(true);
    expect(usage.provider_usage).toContainEqual(expect.objectContaining({
      provider: "groq",
      model: "openai/gpt-oss-20b",
      total_tokens: 160
    }));
  });

  it("defers new Hermes work when the daily token budget is exhausted", async () => {
    const originalFetch = globalThis.fetch;
    let runRequests = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/capabilities") {
        return Response.json({ platform: "hermes-agent", model: "test-hermes", auth: { required: true }, features: { responses_api: true } });
      }
      if (url.pathname === "/v1/toolsets") {
        return Response.json([{ name: "memory", enabled: true }, { name: "terminal", enabled: false }]);
      }
      if (url.pathname === "/v1/runs" && init?.method === "POST") {
        runRequests += 1;
        return Response.json({ run_id: "unexpected_token_budget_run", status: "started" }, { status: 202 });
      }
      return Response.json({ error: "unexpected_test_request", path: url.pathname }, { status: 500 });
    };

    try {
      await env.DB.prepare("UPDATE coordinator_runs SET created_at = '2000-01-01T00:00:00.000Z'").run();
      const organizationResponse = await api("/api/organizations", "POST", {
        name: "Hermes Token Budget Organization"
      });
      const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
      const organizationId = organizationPayload.organization.id;
      const coordinatorResponse = await api("/api/agents", "POST", {
        organization_id: organizationId,
        name: "Token Budget Coordinator",
        role: "coordinator",
        provider: "hermes"
      });
      const coordinatorPayload = await coordinatorResponse.json() as { agent: { id: string } };

      const seedTaskId = crypto.randomUUID();
      const seedRunId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority, status, task_depth) VALUES (?, ?, 'Token budget fixture', '', 2, 'succeeded', 0)"
        ).bind(seedTaskId, organizationId),
        env.DB.prepare(
          "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status, provider_name, model_name, usage_json) VALUES (?, ?, 1, 'plan', ?, 'completed', 'groq', 'openai/gpt-oss-20b', ?)"
        ).bind(seedRunId, seedTaskId, "token-budget-seed-" + seedTaskId, JSON.stringify({ input_tokens: 60000, output_tokens: 40000, total_tokens: 100000 }))
      ]);

      const taskResponse = await api("/api/tasks", "POST", {
        organization_id: organizationId,
        title: "Task beyond the daily token budget",
        description: "Must be deferred without calling Hermes.",
        priority: 1
      });
      const taskPayload = await taskResponse.json() as { task: { id: string } };
      const taskId = taskPayload.task.id;
      const assignment = await api("/api/tasks/" + taskId + "/assign", "POST", {
        agent_id: coordinatorPayload.agent.id
      });
      expect(assignment.status).toBe(200);
      // Simulate a previously reserved but not yet admitted plan run recovered after interruption.
      const pendingRunId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) VALUES (?, ?, 1, 'plan', ?, 'submitting')"
      ).bind(pendingRunId, taskId, "token-budget-pending-" + taskId).run();

      await runCron();
      const deferred = await env.DB.prepare(
        "SELECT status, assigned_agent_id, attempts, next_attempt_at FROM tasks WHERE id = ?"
      ).bind(taskId).first<{ status: string; assigned_agent_id: string | null; attempts: number; next_attempt_at: string | null }>();
      expect(deferred).toMatchObject({ status: "queued", assigned_agent_id: null, attempts: 1 });
      expect(deferred?.next_attempt_at).toBeTruthy();
      expect(runRequests).toBe(0);

      const deferredEvent = await env.DB.prepare(
        "SELECT message FROM task_events WHERE task_id = ? AND event_type = 'deferred' ORDER BY created_at DESC LIMIT 1"
      ).bind(taskId).first<{ message: string }>();
      expect(deferredEvent?.message).toContain("100000 токенов");
      const pendingCoordinatorRun = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM coordinator_runs WHERE task_id = ? AND status = 'submitting' AND hermes_run_id IS NULL AND lease_owner IS NULL"
      ).bind(taskId).first<{ total: number }>();
      expect(pendingCoordinatorRun?.total).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps root tasks queued while Hermes credentials are unavailable", async () => {
    const organizationResponse = await api("/api/organizations", "POST", {
      name: "Hermes Unavailable Regression Org"
    });
    expect(organizationResponse.status).toBe(201);
    const organizationPayload = await organizationResponse.json() as { organization: { id: string } };
    const organizationId = organizationPayload.organization.id;

    const agentResponse = await api("/api/agents", "POST", {
      organization_id: organizationId,
      name: "Waiting Coordinator",
      role: "coordinator",
      provider: "hermes"
    });
    expect(agentResponse.status).toBe(201);
    const agentPayload = await agentResponse.json() as { agent: { id: string } };

    const taskResponse = await api("/api/tasks", "POST", {
      organization_id: organizationId,
      title: "Wait for Hermes",
      description: "Must not consume an attempt without a ready coordinator",
      priority: 1
    });
    expect(taskResponse.status).toBe(201);
    const taskPayload = await taskResponse.json() as { task: { id: string } };

    const noHermesEnv = {
      ...schedulerTestEnv(),
      HERMES_API_URL: undefined,
      HERMES_API_KEY: undefined
    } as unknown as Cloudflare.Env;
    const context = createExecutionContext();
    await worker.scheduled({} as ScheduledController, noHermesEnv, context);
    await waitOnExecutionContext(context);

    const task = await env.DB.prepare(
      "SELECT status, attempts, assigned_agent_id FROM tasks WHERE id = ?"
    ).bind(taskPayload.task.id).first<{ status: string; attempts: number; assigned_agent_id: string | null }>();
    const agent = await env.DB.prepare(
      "SELECT status FROM agents WHERE id = ?"
    ).bind(agentPayload.agent.id).first<{ status: string }>();
    expect(task).toMatchObject({ status: "queued", attempts: 0, assigned_agent_id: null });
    expect(agent?.status).toBe("idle");
  });
});
