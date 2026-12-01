import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

const worker = exports.default as unknown as {
  fetch(request: Request): Promise<Response>;
  scheduled(controller: ScheduledController, env: Cloudflare.Env, ctx: ExecutionContext): Promise<void>;
};

async function api(path: string, method = "GET", body?: unknown, token = "integration-admin-token"): Promise<Response> {
  return worker.fetch(new Request("https://paperclip.test" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
}

async function runCron(): Promise<void> {
  const context = createExecutionContext();
  await worker.scheduled({} as ScheduledController, env, context);
  await waitOnExecutionContext(context);
}

describe("Paperclip D1 and Hermes integration", () => {
  afterEach(() => {
    // Restore the runtime fetch after each test, including failed assertions.
    vi.unstubAllGlobals();
  });

  it("applies every migration and completes task → plan → worker → summary", async () => {
    const migrationCount = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM d1_migrations"
    ).first<{ total: number }>();
    expect(migrationCount?.total).toBe(6);

    const originalFetch = globalThis.fetch;
    const runRequests: Array<{ run_id: string; session_id: string }> = [];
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
        const runId = payload.session_id.endsWith("-summary") ? "run_summary01" : "run_plan0001";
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

      // Second Cron submits the plan request to the mocked Hermes API.
      await runCron();
      expect(runRequests).toHaveLength(1);
      expect(runRequests[0].session_id).toContain("-attempt-1");

      // Third Cron receives the plan and dispatches its child to a worker.
      await runCron();
      const child = await env.DB.prepare(
        "SELECT id, status, assigned_agent_id FROM tasks WHERE parent_task_id = ?"
      ).bind(taskId).first<{ id: string; status: string; assigned_agent_id: string }>();
      expect(child).toMatchObject({ status: "running", assigned_agent_id: workerPayload.agent.id });

      const workerTaskResponse = await worker.fetch(new Request("https://paperclip.test/agent/task", {
        headers: { authorization: "Bearer " + workerPayload.agent_token }
      }));
      expect(workerTaskResponse.status).toBe(200);
      expect(await workerTaskResponse.json()).toMatchObject({ task: { id: child?.id } });

      const completeResponse = await worker.fetch(new Request("https://paperclip.test/agent/tasks/" + child?.id + "/complete", {
        method: "POST",
        headers: {
          authorization: "Bearer " + workerPayload.agent_token,
          "content-type": "application/json"
        },
        body: JSON.stringify({ status: "succeeded", summary: "Проверка завершена успешно" })
      }));
      expect(completeResponse.status).toBe(200);

      // Fourth Cron submits the summary request; fifth receives and commits it.
      await runCron();
      await runCron();
      expect(runRequests).toHaveLength(2);
      expect(runRequests[1].session_id).toContain("-summary");

      root = await env.DB.prepare("SELECT status, assigned_agent_id FROM tasks WHERE id = ?")
        .bind(taskId).first<{ status: string; assigned_agent_id: string }>();
      expect(root?.status).toBe("succeeded");
      const finalEvent = await env.DB.prepare(
        "SELECT message FROM task_events WHERE task_id = ? AND event_type = 'succeeded' ORDER BY created_at DESC LIMIT 1"
      ).bind(taskId).first<{ message: string }>();
      expect(finalEvent?.message).toBe("Подзадача успешно выполнена.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
