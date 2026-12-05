import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  buildCoordinatorRunRequest,
  buildCoordinatorSummaryRequest,
  getHermesRun,
  makeHermesIdempotencyKey,
  parseCoordinatorPlan,
  parseCoordinatorSummary,
  startHermesRequest,
  type CoordinatorChildResult,
  type CoordinatorTaskInput,
  type HermesRunStatus
} from "./hermes";

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  ASSETS: Fetcher;
  HUB_ADMIN_TOKEN: string;
  APP_ENV?: string;
  HERMES_API_URL?: string;
  HERMES_API_KEY?: string;
  HERMES_DAILY_TOKEN_LIMIT?: string;
  HERMES_DAILY_RUN_LIMIT?: string;
  PAPERCLIP_ASSISTANT_TOKEN?: string;
  PAPERCLIP_TICK_WORKFLOW?: WorkflowBinding<{ scheduled_time: number }>;
  ENABLE_DURABLE_SCHEDULER?: string;
  TEST_MIGRATIONS?: unknown;
  TASK_DISPATCH_QUEUE?: QueueBinding<TaskDispatchMessage>;
  TASK_DISPATCH_QUEUE_ENABLED?: string;
}

interface QueueBinding<T> {
  send(message: T): Promise<void>;
}

interface TaskDispatchMessage {
  type: "task-dispatch";
  task_id: string;
  event_id: string;
}

interface WorkflowBinding<T> {
  create(options: { id: string; params: T }): Promise<{ id: string }>;
}

type JsonRecord = Record<string, unknown>;

function secureResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("strict-transport-security", "max-age=15552000");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function json(data: unknown, status = 200): Response {
  return secureResponse(new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  }));
}

function isAuthorized(request: Request, env: Env): boolean {
  const token = env.HUB_ADMIN_TOKEN;
  return Boolean(token) && (request.headers.get("authorization") ?? "") === `Bearer ${token}`;
}

function makeId(): string {
  return crypto.randomUUID();
}

async function enqueueTaskDispatch(env: Env, taskId: string): Promise<void> {
  if (env.TASK_DISPATCH_QUEUE_ENABLED !== "true" || !env.TASK_DISPATCH_QUEUE) return;
  try {
    await env.TASK_DISPATCH_QUEUE.send({ type: "task-dispatch", task_id: taskId, event_id: makeId() });
  } catch {
    // D1 is authoritative; the minute scheduler remains the durable recovery path.
  }
}

const MAX_JSON_BODY_BYTES = 64 * 1024;
const HERMES_DAILY_RUN_LIMIT = 20;
const DEFAULT_HERMES_DAILY_TOKEN_LIMIT = 100_000;

function hermesDailyRunLimit(env: Env): number {
  const configured = Number(env.HERMES_DAILY_RUN_LIMIT ?? HERMES_DAILY_RUN_LIMIT);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 1_000
    ? configured
    : HERMES_DAILY_RUN_LIMIT;
}

function hermesDailyTokenLimit(env: Env): number {
  const configured = Number(env.HERMES_DAILY_TOKEN_LIMIT ?? DEFAULT_HERMES_DAILY_TOKEN_LIMIT);
  return Number.isSafeInteger(configured) && configured >= 1_000 && configured <= 10_000_000
    ? configured
    : DEFAULT_HERMES_DAILY_TOKEN_LIMIT;
}

async function readJson(request: Request): Promise<JsonRecord | null> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) return null;
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    const value: unknown = JSON.parse(decoded);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as JsonRecord
      : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function makeAgentToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function authenticateAgent(request: Request, env: Env): Promise<{ id: string; organization_id: string; role: string } | null> {
  const authorization = request.headers.get("authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return null;
  const token = authorization.slice(7);
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  return env.DB.prepare(
    "SELECT id, organization_id, role FROM agents WHERE token_hash = ? AND status IN ('idle', 'working')"
  ).bind(tokenHash).first<{ id: string; organization_id: string; role: string }>();
}

async function handleAgentApi(request: Request, env: Env, url: URL): Promise<Response> {
  const agent = await authenticateAgent(request, env);
  if (!agent) return json({ error: "agent_unauthorized" }, 401);

  if (request.method === "POST" && url.pathname === "/agent/heartbeat") {
    const leaseToken = request.headers.get("x-paperclip-lease-token") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(leaseToken)) return json({ error: "lease_token_required" }, 400);
    const heartbeatResults = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
      ).bind(agent.id),
      env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE assigned_agent_id = ? AND status = 'running' AND lease_token = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      ).bind(agent.id, leaseToken)
    ]);
    return json({
      alive: true,
      agent_id: agent.id,
      task_active: (heartbeatResults[1]?.meta?.changes ?? 0) > 0
    });
  }

  if (request.method === "GET" && url.pathname === "/agent/task") {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
      ).bind(agent.id),
      env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes') WHERE assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      ).bind(agent.id)
    ]);
    if (agent.role === "coordinator" && env.HERMES_API_URL && env.HERMES_API_KEY) {
      return json({ task: null, coordinator_managed_by: "hermes" });
    }
    const task = await env.DB.prepare(
      "SELECT id, title, description, priority, attempts, max_attempts, lease_expires_at, lease_token, lease_generation, created_at FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ORDER BY updated_at ASC LIMIT 1"
    ).bind(agent.id).first();
    return json({ task: task ?? null });
  }

  if (request.method === "POST" && url.pathname === "/agent/tasks") {
    if (agent.role !== "coordinator") return json({ error: "coordinator_role_required" }, 403);
    if (env.HERMES_API_URL && env.HERMES_API_KEY) return json({ error: "coordinator_managed_by_hermes" }, 409);
    const body = await readJson(request);
    const parentId = typeof body?.parent_task_id === "string" ? body.parent_task_id.trim() : "";
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const description = typeof body?.description === "string" ? body.description : "";
    const priority = Number.isInteger(body?.priority) ? Number(body?.priority) : 3;
    if (!/^[0-9a-f-]{36}$/i.test(parentId) || !title || title.length > 200 || description.length > 10000) {
      return json({ error: "invalid_subtask_input" }, 400);
    }
    if (priority < 1 || priority > 5) return json({ error: "invalid_priority" }, 400);

    const parent = await env.DB.prepare(
      "SELECT id, organization_id, task_depth FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    ).bind(parentId, agent.id).first<{ id: string; organization_id: string; task_depth: number }>();
    if (!parent) return json({ error: "active_parent_task_not_found" }, 404);
    if (parent.task_depth >= 2) return json({ error: "maximum_delegation_depth_reached" }, 409);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ?"
    ).bind(parent.id).first<{ total: number }>();
    if ((count?.total ?? 0) >= 10) return json({ error: "subtask_limit_reached" }, 409);

    const id = makeId();
    const created = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority, parent_task_id, task_depth) SELECT ?, organization_id, ?, ?, ?, id, task_depth + 1 FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND task_depth < 2 AND (SELECT COUNT(*) FROM tasks AS child WHERE child.parent_task_id = tasks.id) < 10"
      ).bind(id, title, description, priority, parent.id, agent.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'created', 'Подзадача создана координатором' FROM tasks WHERE id = ? AND parent_task_id = ?"
      ).bind(makeId(), id, parent.id)
    ]);
    if ((created[0]?.meta?.changes ?? 0) !== 1) return json({ error: "subtask_limit_or_parent_state_conflict" }, 409);
    return json({ task: { id, parent_task_id: parent.id, title, description, priority, status: "queued" } }, 201);
  }

  const childrenMatch = url.pathname.match(/^\/agent\/tasks\/([0-9a-f-]{36})\/children$/i);
  if (request.method === "GET" && childrenMatch) {
    if (agent.role === "coordinator" && env.HERMES_API_URL && env.HERMES_API_KEY) {
      return json({ error: "coordinator_managed_by_hermes" }, 409);
    }
    const parent = await env.DB.prepare(
      "SELECT id FROM tasks WHERE id = ? AND assigned_agent_id = ?"
    ).bind(childrenMatch[1], agent.id).first<{ id: string }>();
    if (!parent) return json({ error: "parent_task_not_found" }, 404);
    const result = await env.DB.prepare(
      "SELECT id, title, status, priority, assigned_agent_id, attempts, max_attempts, created_at, updated_at FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC"
    ).bind(parent.id).all();
    return json({ tasks: result.results ?? [] });
  }

  const completeMatch = url.pathname.match(/^\/agent\/tasks\/([0-9a-f-]{36})\/complete$/i);
  if (request.method === "POST" && completeMatch) {
    if (agent.role === "coordinator" && env.HERMES_API_URL && env.HERMES_API_KEY) {
      return json({ error: "coordinator_managed_by_hermes" }, 409);
    }
    const leaseToken = request.headers.get("x-paperclip-lease-token") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(leaseToken)) return json({ error: "lease_token_required" }, 400);
    const body = await readJson(request);
    const outcome = body?.status;
    const summary = typeof body?.summary === "string" ? body.summary.trim().slice(0, 5000) : "";
    const failureClass = body?.failure_class === "transient" ? "transient" : "permanent";
    if (outcome !== "succeeded" && outcome !== "failed") {
      return json({ error: "invalid_task_outcome" }, 400);
    }
    if (outcome === "failed" && body?.failure_class !== undefined && body.failure_class !== "transient" && body.failure_class !== "permanent") {
      return json({ error: "invalid_failure_class" }, 400);
    }
    const task = await env.DB.prepare(
      "SELECT id, attempts, max_attempts FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND lease_token = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    ).bind(completeMatch[1], agent.id, leaseToken).first<{ id: string; attempts: number; max_attempts: number }>();
    if (!task) return json({ error: "assigned_running_task_not_found" }, 404);
    // Only explicitly classified transient failures consume an automatic retry.
    // Missing/unknown classification is permanent by default to avoid retry storms.
    // This keeps deterministic test/configuration failures from wasting free executor capacity.
    const retryableFailure = outcome === "failed" && failureClass === "transient" && task.attempts < task.max_attempts;
    const retryDelaySeconds = Math.min(60, 15 * 2 ** Math.max(0, task.attempts - 1));
    const retryModifier = "+" + retryDelaySeconds + " seconds";
    const resultingStatus = retryableFailure ? "queued" : outcome;
    const retryMessage = "Повтор " + (task.attempts + 1) + "/" + task.max_attempts + " запланирован с backoff после ошибки исполнителя";

    const completion = await env.DB.batch([
      env.DB.prepare(
        "UPDATE tasks SET status = ?, assigned_agent_id = CASE WHEN ? = 1 THEN NULL ELSE assigned_agent_id END, lease_expires_at = NULL, lease_token = NULL, next_attempt_at = CASE WHEN ? = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) ELSE NULL END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND NOT EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
      ).bind(resultingStatus, retryableFailure ? 1 : 0, retryableFailure ? 1 : 0, retryModifier, completeMatch[1], agent.id),
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
      ).bind(agent.id, agent.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, ?, ? FROM tasks WHERE id = ? AND status = ? AND assigned_agent_id IS ?"
      ).bind(makeId(), retryableFailure ? "retry_scheduled" : outcome, retryableFailure ? retryMessage : (summary || ("Агент завершил задачу: " + outcome)), completeMatch[1], resultingStatus, retryableFailure ? null : agent.id)
    ]);
    if ((completion[0]?.meta?.changes ?? 0) !== 1) {
      const current = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
      ).bind(completeMatch[1], agent.id).first<{ total: number }>();
      return current?.total ? json({ error: "child_tasks_pending" }, 409) : json({ error: "task_completion_conflict" }, 409);
    }
    const updatedTask = retryableFailure
      ? await env.DB.prepare("SELECT next_attempt_at FROM tasks WHERE id = ?").bind(completeMatch[1]).first<{ next_attempt_at: string | null }>()
      : null;
    return json({
      completed: true,
      task_id: completeMatch[1],
      status: resultingStatus,
      retry_scheduled: retryableFailure,
      failure_class: outcome === "failed" ? failureClass : null,
      retry_at: updatedTask?.next_attempt_at ?? null
    });
  }

  return json({ error: "not_found" }, 404);
}

// Retry scheduling is bounded and fair: one ready task per organization per dispatch tick.
async function dispatchQueuedTasks(env: Env): Promise<number> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'cancelled', last_error = 'parent_task_lease_expired', lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND status IN ('submitting', 'running')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE (parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) AND status IN ('queued', 'running')"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'cancelled', 'Дочерняя задача отменена после истечения lease родителя' FROM tasks WHERE status = 'cancelled' AND (parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'cancelled')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'queued', assigned_agent_id = NULL, lease_expires_at = NULL, lease_token = NULL, next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', CASE WHEN attempts <= 1 THEN '+15 seconds' WHEN attempts = 2 THEN '+30 seconds' ELSE '+60 seconds' END), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts < max_attempts"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'requeued', 'Lease истекла; повтор ' || attempts || '/' || max_attempts || ' запланирован с backoff' FROM tasks WHERE status = 'queued' AND attempts > 0 AND next_attempt_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'requeued' AND task_events.message = 'Lease истекла; повтор ' || tasks.attempts || '/' || tasks.max_attempts || ' запланирован с backoff')"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'failed', 'Lease истекла; исчерпан лимит попыток (' || attempts || ')' FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts >= max_attempts AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'failed' AND task_events.message = 'Lease истекла; исчерпан лимит попыток (' || tasks.attempts || ')')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'failed', lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts >= max_attempts"
    ),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.assigned_agent_id = agents.id AND tasks.status = 'running')"
    )
  ]);

  const coordinatorCandidate = await env.DB.prepare(
    "SELECT 1 AS available FROM tasks JOIN agents ON agents.organization_id = tasks.organization_id AND agents.role = 'coordinator' AND agents.status = 'idle' AND agents.claim_token IS NULL WHERE tasks.status = 'queued' AND tasks.assigned_agent_id IS NULL AND tasks.task_depth = 0 AND (tasks.next_attempt_at IS NULL OR tasks.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND EXISTS (SELECT 1 FROM organizations WHERE organizations.id = tasks.organization_id AND organizations.paused_at IS NULL) AND NOT EXISTS (SELECT 1 FROM tasks AS active WHERE active.assigned_agent_id = agents.id AND active.status = 'running') LIMIT 1"
  ).first<{ available: number }>();
  let coordinatorReady = false;
  if (coordinatorCandidate && env.HERMES_API_URL && env.HERMES_API_KEY) {
    try {
      coordinatorReady = (await checkHermesSafety(env)).status === 200;
    } catch {
      coordinatorReady = false;
    }
  }

  const queued = await env.DB.prepare(
    "SELECT id, organization_id, title, task_depth FROM (SELECT tasks.id, tasks.organization_id, tasks.title, tasks.task_depth, tasks.priority, tasks.created_at, organizations.last_dispatched_at, ROW_NUMBER() OVER (PARTITION BY tasks.organization_id ORDER BY tasks.priority ASC, tasks.created_at ASC) AS org_rank FROM tasks JOIN organizations ON organizations.id = tasks.organization_id WHERE tasks.status = 'queued' AND tasks.assigned_agent_id IS NULL AND organizations.paused_at IS NULL AND (tasks.next_attempt_at IS NULL OR tasks.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND (tasks.task_depth > 0 OR ? = 1) AND EXISTS (SELECT 1 FROM agents WHERE agents.organization_id = tasks.organization_id AND agents.status = 'idle' AND agents.claim_token IS NULL AND agents.role = CASE WHEN tasks.task_depth = 0 THEN 'coordinator' ELSE 'worker' END AND ((substr(tasks.title, 1, 12) <> '[repo-check]' AND substr(tasks.title, 1, 14) <> '[repo-inspect]') OR agents.provider = 'github-actions') AND NOT EXISTS (SELECT 1 FROM tasks AS active WHERE active.assigned_agent_id = agents.id AND active.status = 'running'))) AS eligible WHERE org_rank = 1 ORDER BY priority ASC, COALESCE(last_dispatched_at, '1970-01-01T00:00:00.000Z') ASC, created_at ASC LIMIT 10"
  ).bind(coordinatorReady ? 1 : 0).all<{ id: string; organization_id: string; title: string; task_depth: number }>();

  let assigned = 0;
  for (const task of queued.results ?? []) {
    const requiresGitHubExecutor = task.title.startsWith("[repo-check]") || task.title.startsWith("[repo-inspect]");
    const agent = requiresGitHubExecutor
      ? await env.DB.prepare(
        "SELECT id FROM agents WHERE organization_id = ? AND status = 'idle' AND role = 'worker' AND provider = 'github-actions' ORDER BY created_at ASC LIMIT 1"
      ).bind(task.organization_id).first<{ id: string }>()
      : await env.DB.prepare(
        "SELECT id FROM agents WHERE organization_id = ? AND status = 'idle' AND role = ? ORDER BY created_at ASC LIMIT 1"
      ).bind(task.organization_id, task.task_depth === 0 ? "coordinator" : "worker").first<{ id: string }>();
    if (!agent) continue;

    const claimToken = makeId();
    const assignment = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET status = 'working', claim_token = ? WHERE id = ? AND status = 'idle' AND claim_token IS NULL AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL)"
      ).bind(claimToken, agent.id, agent.id, task.id),
      env.DB.prepare(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), lease_token = ?, lease_generation = lease_generation + 1, next_attempt_at = NULL WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND status = 'working' AND claim_token = ?) AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND id != ?)"
      ).bind(agent.id, claimToken, task.id, agent.id, claimToken, agent.id, task.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'assigned', ? FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND claim_token = ?)"
      ).bind(makeId(), "Планировщик назначил задачу агенту " + agent.id, task.id, agent.id, agent.id, claimToken),
      env.DB.prepare(
        "UPDATE organizations SET last_dispatched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ?)"
      ).bind(task.organization_id, task.id, agent.id),
      env.DB.prepare(
        "UPDATE agents SET claim_token = NULL WHERE id = ? AND claim_token = ?"
      ).bind(agent.id, claimToken),
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working' AND claim_token IS NULL AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
      ).bind(agent.id, agent.id)
    ]);
    if ((assignment[0]?.meta?.changes ?? 0) !== 1 || (assignment[1]?.meta?.changes ?? 0) !== 1) continue;
    assigned += 1;
  }
  return assigned;
}

const HERMES_ALLOWED_TOOLSETS = new Set(["memory"]);
const HERMES_FORBIDDEN_TOOLSETS = new Set([
  "terminal", "file", "browser", "code_execution", "computer_use",
  "coding", "debugging", "delegation", "cronjob", "discord",
  "discord_admin", "desktop_ui", "project", "catalog", "kanban",
  "connections", "image_gen", "video_gen", "video", "tts", "web",
  "search", "x_search", "vision", "safe", "session_search", "skills",
  "todo", "clarify", "context_engine"
]);

async function checkHermesSafety(env: Env): Promise<Response> {
  if (!env.HERMES_API_URL || !env.HERMES_API_KEY) {
    return json({ ready: false, configured: false, reason: "hermes_credentials_missing" }, 503);
  }

  let base: URL;
  try {
    base = new URL(env.HERMES_API_URL);
  } catch {
    return json({ ready: false, configured: true, reason: "invalid_hermes_api_url" }, 503);
  }
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    return json({ ready: false, configured: true, reason: "hermes_api_url_must_be_https_without_credentials_or_query" }, 503);
  }

  const endpoint = (path: string) => new URL(base.pathname.replace(/\/$/, "") + path, base.origin).toString();
  const headers = { authorization: "Bearer " + env.HERMES_API_KEY, accept: "application/json" };
  try {
    const [capabilitiesResponse, toolsetsResponse] = await Promise.all([
      fetch(endpoint("/v1/capabilities"), { headers, signal: AbortSignal.timeout(10000) }),
      fetch(endpoint("/v1/toolsets"), { headers, signal: AbortSignal.timeout(10000) })
    ]);
    if (!capabilitiesResponse.ok || !toolsetsResponse.ok) {
      return json({ ready: false, configured: true, reason: "hermes_api_unavailable", capabilities_status: capabilitiesResponse.status, toolsets_status: toolsetsResponse.status }, 503);
    }

    const capabilities: unknown = await capabilitiesResponse.json();
    const toolsetsPayload: unknown = await toolsetsResponse.json();
    const toolsetsRecord = toolsetsPayload !== null && typeof toolsetsPayload === "object" && !Array.isArray(toolsetsPayload)
      ? toolsetsPayload as JsonRecord
      : null;
    const toolsets = Array.isArray(toolsetsPayload)
      ? toolsetsPayload
      : toolsetsRecord && toolsetsRecord.object === "list" &&
          toolsetsRecord.platform === "api_server" && Array.isArray(toolsetsRecord.data)
        ? toolsetsRecord.data
        : toolsetsRecord && Array.isArray(toolsetsRecord.toolsets)
          ? toolsetsRecord.toolsets
          : null;

    const capabilityRecord = capabilities !== null && typeof capabilities === "object"
      ? capabilities as JsonRecord
      : null;
    const features = capabilityRecord?.features !== null && typeof capabilityRecord?.features === "object"
      ? capabilityRecord.features as JsonRecord
      : null;
    const auth = capabilityRecord?.auth !== null && typeof capabilityRecord?.auth === "object"
      ? capabilityRecord.auth as JsonRecord
      : null;
    if (!capabilityRecord || capabilityRecord.platform !== "hermes-agent" ||
        features?.responses_api !== true || auth?.required !== true ||
        !toolsets || !toolsets.every(item => item !== null && typeof item === "object" &&
          typeof (item as JsonRecord).name === "string" && typeof (item as JsonRecord).enabled === "boolean")) {
      return json({ ready: false, configured: true, reason: "hermes_preflight_schema_unrecognized" }, 503);
    }

    const enabled = toolsets
      .filter(item => (item as JsonRecord).enabled === true)
      .map(item => String((item as JsonRecord).name));
    const forbiddenEnabled = enabled.filter(name => HERMES_FORBIDDEN_TOOLSETS.has(name));
    const unsafeEnabled = enabled.filter(name => !HERMES_ALLOWED_TOOLSETS.has(name));
    if (unsafeEnabled.length > 0) {
      return json({
        ready: false,
        configured: true,
        reason: "hermes_toolsets_must_be_disabled_for_coordinator",
        enabled_toolsets: enabled,
        forbidden_toolsets: forbiddenEnabled.length ? forbiddenEnabled : unsafeEnabled
      }, 409);
    }

    return json({
      ready: true,
      configured: true,
      platform: "hermes-agent",
      model: typeof capabilityRecord.model === "string" ? capabilityRecord.model : null,
      enabled_toolsets: enabled
    });
  } catch {
    return json({ ready: false, configured: true, reason: "hermes_preflight_request_failed" }, 503);
  }
}

type McpIdempotencyOutcome =
  | { kind: "result"; data: unknown }
  | { kind: "error"; status: number; message: string };

async function executeMcpIdempotent(
  env: Env,
  toolName: string,
  key: string,
  requestHash: string,
  responseData: unknown,
  buildStatements: (claimId: string) => D1PreparedStatement[],
  successSql: string,
  successValues: unknown[]
): Promise<McpIdempotencyOutcome> {
  const existing = await env.DB.prepare(
    "SELECT request_hash, claim_id, response_json FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ?"
  ).bind(toolName, key).first<{ request_hash: string; claim_id: string; response_json: string | null }>();

  if (existing) {
    if (existing.request_hash !== requestHash) return { kind: "error", status: 409, message: "idempotency_key_reused_with_different_payload" };
    if (existing.response_json) return { kind: "result", data: JSON.parse(existing.response_json) };
    return { kind: "error", status: 409, message: "idempotency_request_in_progress" };
  }

  const claimId = makeId();
  const responseJson = JSON.stringify(responseData);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO mcp_idempotency (tool_name, idempotency_key, request_hash, claim_id) VALUES (?, ?, ?, ?)"
    ).bind(toolName, key, requestHash, claimId),
    ...buildStatements(claimId),
    env.DB.prepare(
      "UPDATE mcp_idempotency SET response_json = ? WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ? AND EXISTS (" + successSql + ")"
    ).bind(responseJson, toolName, key, claimId, ...successValues)
  ]);

  const saved = await env.DB.prepare(
    "SELECT request_hash, claim_id, response_json FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ?"
  ).bind(toolName, key).first<{ request_hash: string; claim_id: string; response_json: string | null }>();
  if (!saved) return { kind: "error", status: 503, message: "idempotency_state_unavailable" };
  if (saved.request_hash !== requestHash) return { kind: "error", status: 409, message: "idempotency_key_reused_with_different_payload" };
  if (saved.response_json) return { kind: "result", data: JSON.parse(saved.response_json) };
  if (saved.claim_id === claimId) {
    await env.DB.prepare("DELETE FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?")
      .bind(toolName, key, claimId).run();
    return { kind: "error", status: 404, message: "mcp_write_target_not_found" };
  }
  return { kind: "error", status: 409, message: "idempotency_request_in_progress" };
}

function mcpIdempotencyKey(request: Request, args: JsonRecord): string | null {
  const headerKey = request.headers.get("idempotency-key")?.trim() ?? "";
  const argumentKey = typeof args.idempotency_key === "string" ? args.idempotency_key.trim() : "";
  if (headerKey && argumentKey && headerKey !== argumentKey) return null;
  const key = argumentKey || headerKey;
  return /^[A-Za-z0-9._:-]{8,128}$/.test(key) ? key : null;
}

type McpWriteGate = { toolName: string; key: string; claimId: string };

function buildTaskCancellationStatements(
  env: Env,
  taskId: string,
  reason: string,
  gate?: McpWriteGate
): D1PreparedStatement[] {
  const tree = "(id = ? OR parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?))";
  const guard = gate
    ? " AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)"
    : "";
  const gateValues = gate ? [gate.toolName, gate.key, gate.claimId] : [];
  return [
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'cancelled', last_error = 'task_cancelled_by_admin', lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE task_id IN (SELECT id FROM tasks WHERE " + tree + ") AND status IN ('submitting', 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status IN ('queued', 'running'))" + guard
    ).bind(taskId, taskId, taskId, taskId, ...gateValues),
    env.DB.prepare(
      "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE " + tree + " AND status IN ('queued', 'running')" + guard
    ).bind(taskId, taskId, taskId, ...gateValues),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'cancelled', CASE WHEN id = ? THEN ? ELSE 'Дочерняя задача отменена после отмены родительской задачи' END FROM tasks WHERE " + tree + " AND status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'cancelled')" + guard
    ).bind(taskId, "Задача отменена администратором: " + reason, taskId, taskId, taskId, ...gateValues),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT assigned_agent_id FROM tasks WHERE " + tree + " AND assigned_agent_id IS NOT NULL) AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.assigned_agent_id = agents.id AND tasks.status = 'running')" + guard
    ).bind(taskId, taskId, taskId, ...gateValues)
  ];
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/mcp") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const supplied = request.headers.get("authorization") ?? "";
    if (!env.PAPERCLIP_ASSISTANT_TOKEN || supplied !== `Bearer ${env.PAPERCLIP_ASSISTANT_TOKEN}`) {
      return json({ error: "mcp_unauthorized" }, env.PAPERCLIP_ASSISTANT_TOKEN ? 401 : 503);
    }
    const rpc = await readJson(request);
    if (!rpc || typeof rpc.method !== "string") return json({ jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32600, message: "Invalid Request" } }, 400);
    const id = rpc.id ?? null;
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "initialize") return json({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "paperclip-control-plane", version: "1.0.0" }
      }
    });
    if (rpc.method === "ping") return json({ jsonrpc: "2.0", id, result: {} });
    if (rpc.method === "tools/list") return json({
      jsonrpc: "2.0", id,
      result: { tools: [
        { name: "paperclip_list_organizations", description: "List organizations available in Paperclip.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
        { name: "paperclip_list_tasks", description: "List recent Paperclip tasks and their current statuses.", inputSchema: { type: "object", properties: { organization_id: { type: "string" } }, additionalProperties: false } },
        { name: "paperclip_create_task", description: "Create one queued task in an existing Paperclip organization.", inputSchema: { type: "object", properties: { organization_id: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 10000 }, priority: { type: "integer", minimum: 1, maximum: 5 }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["organization_id", "title", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_create_chat_thread", description: "Create a persistent chat thread in a Paperclip organization.", inputSchema: { type: "object", properties: { organization_id: { type: "string" }, title: { type: "string", maxLength: 200 }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["organization_id", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_send_chat_message", description: "Send a prompt into a Paperclip chat thread. This creates a queued task and stores both chat messages.", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, content: { type: "string", minLength: 1, maxLength: 10000 }, priority: { type: "integer", minimum: 1, maximum: 5 }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["thread_id", "content", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_get_task_result", description: "Read a task status, event history, Hermes coordinator output and errors.", inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"], additionalProperties: false } },
        { name: "paperclip_cancel_task", description: "Cancel a queued or running task and its descendants. Stops further lease heartbeats and prevents late completion. Requires an idempotency key.", inputSchema: { type: "object", properties: { task_id: { type: "string" }, reason: { type: "string", maxLength: 240 }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["task_id", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_pause_organization", description: "Pause new task assignments for an organization. Already-running tasks continue until completion. Requires an idempotency key.", inputSchema: { type: "object", properties: { organization_id: { type: "string" }, reason: { type: "string", maxLength: 240 }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["organization_id", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_resume_organization", description: "Resume queued task assignments for a paused organization. Requires an idempotency key.", inputSchema: { type: "object", properties: { organization_id: { type: "string" }, idempotency_key: { type: "string", minLength: 8, maxLength: 128 } }, required: ["organization_id", "idempotency_key"], additionalProperties: false } },
        { name: "paperclip_get_model_usage", description: "Read UTC-day Hermes request/token usage and provider/model breakdown. Read-only.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
        { name: "paperclip_check_hermes_preflight", description: "Run a read-only Hermes connectivity and safe-toolset preflight. Returns sanitized readiness details and never exposes credentials.", inputSchema: { type: "object", properties: {}, additionalProperties: false } }
      ]}
    });
    if (rpc.method === "tools/call") {
      const params = rpc.params && typeof rpc.params === "object" ? rpc.params as JsonRecord : {};
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments as JsonRecord : {};
      let data: unknown;
      if (name === "paperclip_list_organizations") {
        const result = await env.DB.prepare("SELECT id, name, created_at, last_dispatched_at, paused_at, pause_reason FROM organizations ORDER BY created_at DESC LIMIT 100").all();
        data = { organizations: result.results ?? [] };
      } else if (name === "paperclip_list_tasks") {
        const org = typeof args.organization_id === "string" ? args.organization_id : "";
        const result = org
          ? await env.DB.prepare("SELECT id, organization_id, title, status, priority, assigned_agent_id, attempts, max_attempts, next_attempt_at, created_at, updated_at FROM tasks WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100").bind(org).all()
          : await env.DB.prepare("SELECT id, organization_id, title, status, priority, assigned_agent_id, attempts, max_attempts, next_attempt_at, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 100").all();
        data = { tasks: result.results ?? [] };
      } else if (name === "paperclip_create_task") {
        const organizationId = typeof args.organization_id === "string" ? args.organization_id.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const description = typeof args.description === "string" ? args.description : "";
        const priorityValue = args.priority;
        const priority = priorityValue === undefined ? 3 : typeof priorityValue === "number" ? priorityValue : Number.NaN;
        if (!organizationId || !title || title.length > 200 || description.length > 10000 || !Number.isInteger(priority) || priority < 1 || priority > 5) {
          return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid_task_input" } }, 400);
        }
        const key = mcpIdempotencyKey(request, args);
        if (!key) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_idempotency_key_required" } }, 400);
        const org = await env.DB.prepare("SELECT id FROM organizations WHERE id = ?").bind(organizationId).first();
        if (!org) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "organization_not_found" } }, 404);
        const taskId = makeId();
        const taskData = { task: { id: taskId, organization_id: organizationId, title, description, priority, status: "queued" } };
        const outcome = await executeMcpIdempotent(env, name, key, await sha256Hex(JSON.stringify([organizationId, title, description, priority])), taskData,
          claimId => [
            env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority) SELECT ?, id, ?, ?, ? FROM organizations WHERE id = ? AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)").bind(taskId, organizationId, title, description, priority, organizationId, name, key, claimId),
            env.DB.prepare("INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'created', 'Задача создана через MCP' FROM tasks WHERE id = ?").bind(makeId(), taskId)
          ],
          "SELECT 1 FROM tasks WHERE id = ?", [taskId]);
        if (outcome.kind === "error") return json({ jsonrpc: "2.0", id, error: { code: -32000, message: outcome.message } }, outcome.status);
        data = outcome.data;
        await enqueueTaskDispatch(env, taskId);
      } else if (name === "paperclip_create_chat_thread") {
        const org = typeof args.organization_id === "string" ? args.organization_id.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim().slice(0, 200) : "ChatGPT";
        if (!org) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "organization_id_required" } }, 400);
        const key = mcpIdempotencyKey(request, args);
        if (!key) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_idempotency_key_required" } }, 400);
        const organization = await env.DB.prepare("SELECT id FROM organizations WHERE id = ?").bind(org).first();
        if (!organization) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "organization_not_found" } }, 404);
        const threadId = makeId();
        const threadData = { thread: { id: threadId, organization_id: org, title: title || "ChatGPT" } };
        const outcome = await executeMcpIdempotent(env, name, key, await sha256Hex(JSON.stringify([org, title || "ChatGPT"])), threadData,
          claimId => [
            env.DB.prepare("INSERT INTO assistant_threads (id, organization_id, title) SELECT ?, id, ? FROM organizations WHERE id = ? AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)").bind(threadId, org, title || "ChatGPT", org, name, key, claimId)
          ],
          "SELECT 1 FROM assistant_threads WHERE id = ?", [threadId]);
        if (outcome.kind === "error") return json({ jsonrpc: "2.0", id, error: { code: -32000, message: outcome.message } }, outcome.status);
        data = outcome.data;
      } else if (name === "paperclip_send_chat_message") {
        const threadId = typeof args.thread_id === "string" ? args.thread_id : "";
        const content = typeof args.content === "string" ? args.content.trim() : "";
        const priority = Number.isInteger(args.priority) ? Number(args.priority) : 3;
        if (!/^[0-9a-f-]{36}$/i.test(threadId) || !content || content.length > 10000 || priority < 1 || priority > 5) {
          return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid_thread_content_or_priority" } }, 400);
        }
        const key = mcpIdempotencyKey(request, args);
        if (!key) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_idempotency_key_required" } }, 400);
        const thread = await env.DB.prepare("SELECT id, organization_id FROM assistant_threads WHERE id = ?").bind(threadId).first<{ id: string; organization_id: string }>();
        if (!thread) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "thread_not_found" } }, 404);
        const taskId = makeId();
        const title = (content.split(/\\r?\\n/).map(line => line.trim()).find(Boolean) || "Задача из чата").slice(0, 200);
        const userId = makeId(), assistantId = makeId();
        const messageData = { thread_id: thread.id, task: { id: taskId, title, status: "queued" } };
        const outcome = await executeMcpIdempotent(env, name, key, await sha256Hex(JSON.stringify([threadId, content, priority])), messageData,
          claimId => [
            env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM assistant_threads WHERE id = ?) AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)").bind(taskId, thread.organization_id, title, content, priority, thread.id, name, key, claimId),
            env.DB.prepare("INSERT INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'created', 'Задача создана из MCP-чата' FROM tasks WHERE id = ?").bind(makeId(), taskId),
            env.DB.prepare("INSERT INTO assistant_messages (id, thread_id, role, content, task_id) SELECT ?, ?, 'user', ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)").bind(userId, thread.id, content, taskId, taskId),
            env.DB.prepare("INSERT INTO assistant_messages (id, thread_id, role, content, task_id) SELECT ?, ?, 'assistant', ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)").bind(assistantId, thread.id, "Запрос принят и поставлен в очередь Paperclip.", taskId, taskId),
            env.DB.prepare("UPDATE assistant_threads SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ?)").bind(thread.id, taskId)
          ],
          "SELECT 1 FROM tasks WHERE id = ?", [taskId]);
        if (outcome.kind === "error") return json({ jsonrpc: "2.0", id, error: { code: -32000, message: outcome.message } }, outcome.status);
        data = outcome.data;
      } else if (name === "paperclip_cancel_task") {
        const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
        if (!/^[0-9a-f-]{36}$/i.test(taskId)) {
          return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_task_id_required" } }, 400);
        }
        const key = mcpIdempotencyKey(request, args);
        if (!key) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_idempotency_key_required" } }, 400);
        const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 240) || "Cancelled by assistant" : "Cancelled by assistant";
        const task = await env.DB.prepare("SELECT id, status FROM tasks WHERE id = ?").bind(taskId).first<{ id: string; status: string }>();
        if (!task) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "task_not_found" } }, 404);
        if (task.status !== "queued" && task.status !== "running" && task.status !== "cancelled") {
          return json({ jsonrpc: "2.0", id, error: { code: -32009, message: "task_already_terminal", data: { status: task.status } } }, 409);
        }
        const pendingDescendants = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM tasks WHERE (parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?)) AND status IN ('queued', 'running')"
        ).bind(taskId, taskId).first<{ total: number }>();
        const responseData = {
          cancelled: true,
          task_id: taskId,
          already_cancelled: task.status === "cancelled",
          descendants_cancelled: pendingDescendants?.total ?? 0,
          active_executor_stopped_by_lease: true
        };
        const outcome = await executeMcpIdempotent(
          env,
          name,
          key,
          await sha256Hex(JSON.stringify([taskId, reason])),
          responseData,
          claimId => buildTaskCancellationStatements(env, taskId, reason, { toolName: name, key, claimId }),
          "SELECT 1 FROM tasks WHERE id = ? AND status = 'cancelled'",
          [taskId]
        );
        if (outcome.kind === "error") return json({ jsonrpc: "2.0", id, error: { code: -32000, message: outcome.message } }, outcome.status);
        data = outcome.data;
      // Organization pause/resume is idempotent and only gates new assignments.
      } else if (name === "paperclip_pause_organization" || name === "paperclip_resume_organization") {
        const organizationId = typeof args.organization_id === "string" ? args.organization_id.trim() : "";
        if (!/^[0-9a-f-]{36}$/i.test(organizationId)) {
          return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_organization_id_required" } }, 400);
        }
        const key = mcpIdempotencyKey(request, args);
        if (!key) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "valid_idempotency_key_required" } }, 400);
        const organization = await env.DB.prepare(
          "SELECT id, paused_at FROM organizations WHERE id = ?"
        ).bind(organizationId).first<{ id: string; paused_at: string | null }>();
        if (!organization) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "organization_not_found" } }, 404);
        const pause = name === "paperclip_pause_organization";
        const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 240) || "Paused by assistant" : "Paused by assistant";
        const responseData = pause
          ? { organization: { id: organizationId, paused: true, already_paused: Boolean(organization.paused_at), pause_reason: reason, active_tasks_continue: true } }
          : { organization: { id: organizationId, paused: false, was_paused: Boolean(organization.paused_at) } };
        const outcome = await executeMcpIdempotent(
          env,
          name,
          key,
          await sha256Hex(JSON.stringify(pause ? [organizationId, reason] : [organizationId])),
          responseData,
          claimId => [
            pause
              ? env.DB.prepare("UPDATE organizations SET paused_at = COALESCE(paused_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), pause_reason = ? WHERE id = ? AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)").bind(reason, organizationId, name, key, claimId)
              : env.DB.prepare("UPDATE organizations SET paused_at = NULL, pause_reason = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM mcp_idempotency WHERE tool_name = ? AND idempotency_key = ? AND claim_id = ?)").bind(organizationId, name, key, claimId)
          ],
          pause
            ? "SELECT 1 FROM organizations WHERE id = ? AND paused_at IS NOT NULL"
            : "SELECT 1 FROM organizations WHERE id = ? AND paused_at IS NULL",
          [organizationId]
        );
        if (outcome.kind === "error") return json({ jsonrpc: "2.0", id, error: { code: -32000, message: outcome.message } }, outcome.status);
        data = outcome.data;
      } else if (name === "paperclip_get_model_usage") {
        data = await getHermesUsage(env);
      } else if (name === "paperclip_check_hermes_preflight") {
        const preflight = await checkHermesSafety(env);
        data = { hermes_preflight: await preflight.json() };
      } else if (name === "paperclip_get_task_result") {
        const taskId = typeof args.task_id === "string" ? args.task_id : "";
        const task = await env.DB.prepare("SELECT t.id, t.organization_id, t.title, t.description, t.status, t.priority, t.assigned_agent_id, t.attempts, t.max_attempts, t.next_attempt_at, t.created_at, t.updated_at, a.name AS agent_name FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE t.id = ?").bind(taskId).first();
        if (!task) return json({ jsonrpc: "2.0", id, error: { code: -32004, message: "task_not_found" } }, 404);
        const [events, runs] = await Promise.all([
          env.DB.prepare("SELECT event_type, message, created_at FROM task_events WHERE task_id = ? ORDER BY created_at ASC LIMIT 100").bind(taskId).all(),
          env.DB.prepare("SELECT phase, status, output_text, result_json, provider_name, model_name, usage_json, last_error, created_at, updated_at FROM coordinator_runs WHERE task_id = ? ORDER BY created_at ASC LIMIT 20").bind(taskId).all()
        ]);
        data = { task, events: events.results ?? [], coordinator_runs: runs.results ?? [] };
      } else {
        return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool" } }, 404);
      }
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], isError: false } });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, 404);
  }
  const assistantApi = url.pathname.startsWith("/api/assistant/");
  const assistantToken = Boolean(env.PAPERCLIP_ASSISTANT_TOKEN) && (request.headers.get("authorization") ?? "") === `Bearer ${env.PAPERCLIP_ASSISTANT_TOKEN}`;
  if (!isAuthorized(request, env) && !(assistantApi && assistantToken)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/api/hermes/preflight") {
    return checkHermesSafety(env);
  }

  if (request.method === "GET" && url.pathname === "/api/usage") {
    return json(await getHermesUsage(env));
  }

  if (request.method === "GET" && url.pathname === "/api/organizations") {
    const result = await env.DB.prepare(
      "SELECT id, name, created_at FROM organizations ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ organizations: result.results ?? [] });
  }

  if (request.method === "POST" && url.pathname === "/api/organizations") {
    const body = await readJson(request);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 120) return json({ error: "invalid_organization_name" }, 400);
    const id = makeId();
    await env.DB.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(id, name).run();
    return json({ organization: { id, name } }, 201);
  }

  // Organization pause stops new assignments; active leases finish normally.
  const organizationPauseMatch = url.pathname.match(/^\/api\/organizations\/([0-9a-f-]{36})\/pause$/i);
  if (request.method === "POST" && organizationPauseMatch) {
    const organizationId = organizationPauseMatch[1];
    const organization = await env.DB.prepare(
      "SELECT id, paused_at FROM organizations WHERE id = ?"
    ).bind(organizationId).first<{ id: string; paused_at: string | null }>();
    if (!organization) return json({ error: "organization_not_found" }, 404);
    const body = await readJson(request);
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 240) : "Paused by administrator";
    const [active, queued] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS total FROM tasks WHERE organization_id = ? AND status = 'running'").bind(organizationId).first<{ total: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS total FROM tasks WHERE organization_id = ? AND status = 'queued' AND assigned_agent_id IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").bind(organizationId).first<{ total: number }>()
    ]);
    await env.DB.prepare(
      "UPDATE organizations SET paused_at = COALESCE(paused_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), pause_reason = ? WHERE id = ?"
    ).bind(reason || "Paused by administrator", organizationId).run();
    return json({
      paused: true,
      already_paused: Boolean(organization.paused_at),
      organization_id: organizationId,
      active_tasks_continue: true,
      active_tasks: active?.total ?? 0,
      queued_tasks: queued?.total ?? 0,
      pause_reason: reason || "Paused by administrator"
    });
  }

  const organizationResumeMatch = url.pathname.match(/^\/api\/organizations\/([0-9a-f-]{36})\/resume$/i);
  if (request.method === "POST" && organizationResumeMatch) {
    const organizationId = organizationResumeMatch[1];
    const organization = await env.DB.prepare(
      "SELECT id, paused_at FROM organizations WHERE id = ?"
    ).bind(organizationId).first<{ id: string; paused_at: string | null }>();
    if (!organization) return json({ error: "organization_not_found" }, 404);
    await env.DB.prepare(
      "UPDATE organizations SET paused_at = NULL, pause_reason = NULL WHERE id = ?"
    ).bind(organizationId).run();
    const queued = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE organization_id = ? AND status = 'queued' AND assigned_agent_id IS NULL"
    ).bind(organizationId).first<{ total: number }>();
    return json({
      paused: false,
      was_paused: Boolean(organization.paused_at),
      organization_id: organizationId,
      queued_tasks_ready: queued?.total ?? 0
    });
  }

  if (request.method === "GET" && url.pathname === "/api/agents") {
    const result = await env.DB.prepare(
      "SELECT id, organization_id, name, role, provider, status, created_at FROM agents ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ agents: result.results ?? [] });
  }

  if (request.method === "POST" && url.pathname === "/api/agents") {
    const body = await readJson(request);
    const organizationId = typeof body?.organization_id === "string" ? body.organization_id.trim() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const role = typeof body?.role === "string" ? body.role.trim() : "worker";
    const provider = typeof body?.provider === "string" ? body.provider.trim().slice(0, 40) : "external";
    if (!organizationId || !name || name.length > 120 || !["coordinator", "worker"].includes(role)) {
      return json({ error: "invalid_agent_input" }, 400);
    }
    const id = makeId();
    const agentToken = makeAgentToken();
    const tokenHash = await sha256Hex(agentToken);
    try {
      await env.DB.prepare(
        "INSERT INTO agents (id, organization_id, name, role, provider, token_hash) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(id, organizationId, name, role || "worker", provider || "external", tokenHash).run();
    } catch {
      return json({ error: "agent_creation_failed" }, 400);
    }
    return json({ agent: { id, organization_id: organizationId, name, role, provider, status: "idle" }, agent_token: agentToken }, 201);
  }

  if (request.method === "GET" && url.pathname === "/api/tasks") {
    const result = await env.DB.prepare(
      "SELECT id, organization_id, title, description, status, priority, assigned_agent_id, task_depth, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ tasks: result.results ?? [] });
  }

  if (request.method === "POST" && url.pathname === "/api/tasks") {
    const body = await readJson(request);
    const organizationId = typeof body?.organization_id === "string" ? body.organization_id.trim() : "";
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const description = typeof body?.description === "string" ? body.description : "";
    const priority = Number.isInteger(body?.priority) ? Number(body?.priority) : 3;
    if (!organizationId || !title || title.length > 200 || description.length > 10000) {
      return json({ error: "invalid_task_input" }, 400);
    }
    if (priority < 1 || priority > 5) return json({ error: "invalid_priority" }, 400);

    const id = makeId();
    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tasks (id, organization_id, title, description, priority) VALUES (?, ?, ?, ?, ?)"
        ).bind(id, organizationId, title, description, priority),
        env.DB.prepare(
          "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
        ).bind(makeId(), id, "created", "Задача создана")
      ]);
    } catch {
      return json({ error: "task_creation_failed" }, 400);
    }
    await enqueueTaskDispatch(env, id);
    return json({ task: { id, organization_id: organizationId, title, description, priority, status: "queued" } }, 201);
  }

  const cancelTaskMatch = url.pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/cancel$/i);
  if (request.method === "POST" && cancelTaskMatch) {
    const taskId = cancelTaskMatch[1];
    const body = await readJson(request);
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 240) || "Cancelled by administrator" : "Cancelled by administrator";
    const task = await env.DB.prepare(
      "SELECT id, status FROM tasks WHERE id = ?"
    ).bind(taskId).first<{ id: string; status: string }>();
    if (!task) return json({ error: "task_not_found" }, 404);
    if (task.status === "cancelled") return json({ cancelled: true, task_id: taskId, already_cancelled: true, descendants_cancelled: 0 });
    if (task.status !== "queued" && task.status !== "running") {
      return json({ error: "task_already_terminal", status: task.status }, 409);
    }
    const cancellation = await env.DB.batch(buildTaskCancellationStatements(env, taskId, reason));
    if ((cancellation[1]?.meta?.changes ?? 0) < 1) {
      const latest = await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(taskId).first<{ status: string }>();
      if (latest?.status === "cancelled") return json({ cancelled: true, task_id: taskId, already_cancelled: true, descendants_cancelled: 0 });
      return json({ error: "task_cancel_conflict", status: latest?.status ?? "missing" }, 409);
    }
    return json({
      cancelled: true,
      task_id: taskId,
      already_cancelled: false,
      descendants_cancelled: Math.max(0, (cancellation[1]?.meta?.changes ?? 1) - 1),
      active_executor_stopped_by_lease: true
    });
  }

  if (request.method === "GET" && url.pathname === "/api/queue") {
    const result = await env.DB.prepare(
      "SELECT t.id, t.organization_id, t.title, t.description, t.priority, t.next_attempt_at, t.created_at FROM tasks t JOIN organizations o ON o.id = t.organization_id WHERE t.status = 'queued' AND t.assigned_agent_id IS NULL AND o.paused_at IS NULL AND (t.next_attempt_at IS NULL OR t.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ORDER BY t.priority ASC, COALESCE(o.last_dispatched_at, '1970-01-01T00:00:00.000Z') ASC, t.created_at ASC LIMIT 100"
    ).all();
    return json({ queue: result.results ?? [] });
  }

  const assignMatch = url.pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/assign$/i);
  if (request.method === "POST" && assignMatch) {
    const body = await readJson(request);
    const agentId = typeof body?.agent_id === "string" ? body.agent_id.trim() : "";
    if (!agentId) return json({ error: "invalid_agent_id" }, 400);

    const task = await env.DB.prepare(
      "SELECT tasks.id, tasks.organization_id, tasks.title, tasks.status, tasks.assigned_agent_id, tasks.task_depth, tasks.next_attempt_at, organizations.paused_at AS organization_paused_at FROM tasks JOIN organizations ON organizations.id = tasks.organization_id WHERE tasks.id = ?"
    ).bind(assignMatch[1]).first<{ id: string; organization_id: string; title: string; status: string; assigned_agent_id: string | null; task_depth: number; next_attempt_at: string | null; organization_paused_at: string | null }>();
    if (!task) return json({ error: "task_not_found" }, 404);
    if (task.organization_paused_at) return json({ error: "organization_paused" }, 409);
    if (task.status !== "queued" || task.assigned_agent_id) {
      return json({ error: "task_not_assignable" }, 409);
    }
    if (task.next_attempt_at && task.next_attempt_at > new Date().toISOString()) {
      return json({ error: "retry_backoff_active", retry_at: task.next_attempt_at }, 409);
    }
    if (task.task_depth === 0 && (await checkHermesSafety(env)).status !== 200) {
      return json({ error: "coordinator_not_ready", reason: "hermes_preflight_failed" }, 503);
    }

    const claimToken = makeId();
    const assignment = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET status = 'working', claim_token = ? WHERE id = ? AND organization_id = ? AND status = 'idle' AND claim_token IS NULL AND role = ? AND (? = 0 OR provider = 'github-actions') AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL)"
      ).bind(claimToken, agentId, task.organization_id, task.task_depth === 0 ? "coordinator" : "worker", (task.title.startsWith("[repo-check]") || task.title.startsWith("[repo-inspect]")) ? 1 : 0, agentId, task.id),
      env.DB.prepare(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), lease_token = ?, lease_generation = lease_generation + 1, next_attempt_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND status = 'working' AND claim_token = ?) AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND id != ?)"
      ).bind(agentId, claimToken, task.id, agentId, claimToken, agentId, task.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'assigned', ? FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND claim_token = ?)"
      ).bind(makeId(), "Задача назначена агенту " + agentId, task.id, agentId, agentId, claimToken),
      env.DB.prepare(
        "UPDATE organizations SET last_dispatched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ?)"
      ).bind(task.organization_id, task.id, agentId),
      env.DB.prepare(
        "UPDATE agents SET claim_token = NULL WHERE id = ? AND claim_token = ?"
      ).bind(agentId, claimToken),
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working' AND claim_token IS NULL AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
      ).bind(agentId, agentId)
    ]);
    if ((assignment[0]?.meta?.changes ?? 0) !== 1 || (assignment[1]?.meta?.changes ?? 0) !== 1) {
      return json({ error: "agent_or_task_assignment_conflict" }, 409);
    }
    return json({ assigned: true, task_id: task.id, agent_id: agentId, status: "running" });
  }

  const finishMatch = url.pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/finish$/i);
  if (request.method === "POST" && finishMatch) {
    const body = await readJson(request);
    const outcome = body?.status;
    if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "cancelled") {
      return json({ error: "invalid_task_outcome" }, 400);
    }
    const task = await env.DB.prepare(
      "SELECT id, assigned_agent_id, status FROM tasks WHERE id = ? AND status IN ('queued', 'running')"
    ).bind(finishMatch[1]).first<{ id: string; assigned_agent_id: string | null }>();
    if (!task) return json({ error: "running_task_not_found" }, 404);

    if (outcome === "cancelled") {
      const cancellation = await env.DB.batch([
        env.DB.prepare(
          "UPDATE coordinator_runs SET status = 'cancelled', last_error = 'parent_task_cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE task_id IN (SELECT id FROM tasks WHERE id = ? OR parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?)) AND status IN ('submitting', 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status IN ('queued', 'running'))"
        ).bind(task.id, task.id, task.id, task.id),
        env.DB.prepare(
          "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE (parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?)) AND status IN ('queued', 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status IN ('queued', 'running'))"
        ).bind(task.id, task.id, task.id),
        env.DB.prepare(
          "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status IN ('queued', 'running')"
        ).bind(task.id),
        env.DB.prepare(
          "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'cancelled', 'Задача отменена вместе с родительской задачей' FROM tasks WHERE (parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?)) AND status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'cancelled') AND EXISTS (SELECT 1 FROM tasks AS parent WHERE parent.id = ? AND parent.status = 'cancelled')"
        ).bind(task.id, task.id, task.id),
        env.DB.prepare(
          "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'cancelled', 'Задача отменена администратором' FROM tasks WHERE id = ? AND status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'cancelled') AND EXISTS (SELECT 1 FROM tasks AS parent WHERE parent.id = ? AND parent.status = 'cancelled')"
        ).bind(makeId(), task.id, task.id),
        env.DB.prepare(
          "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.assigned_agent_id = agents.id AND tasks.status = 'running')"
        )
      ]);
      if ((cancellation[2]?.meta?.changes ?? 0) !== 1) return json({ error: "task_finish_conflict" }, 409);
      return json({ finished: true, task_id: task.id, status: "cancelled", descendants_cancelled: cancellation[1]?.meta?.changes ?? 0 });
    }

    const completion = await env.DB.batch([
      env.DB.prepare(
        "UPDATE tasks SET status = ?, lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND NOT EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
      ).bind(outcome, task.id),
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
      ).bind(task.assigned_agent_id ?? "", task.assigned_agent_id ?? ""),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, ?, ? FROM tasks WHERE id = ? AND status = ?"
      ).bind(makeId(), outcome, "Задача завершена: " + outcome, task.id, outcome)
    ]);
    if ((completion[0]?.meta?.changes ?? 0) !== 1) {
      const pendingChildren = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')"
      ).bind(task.id).first<{ total: number }>();
      return pendingChildren?.total
        ? json({ error: "child_tasks_pending" }, 409)
        : json({ error: "task_finish_conflict" }, 409);
    }
    return json({ finished: true, task_id: task.id, status: outcome });
  }

  if (request.method === "GET" && url.pathname === "/api/events") {
    const result = await env.DB.prepare(
      "SELECT e.id, e.task_id, e.event_type, e.message, e.created_at, t.title AS task_title FROM task_events e JOIN tasks t ON t.id = e.task_id ORDER BY e.created_at DESC LIMIT 100"
    ).all();
    return json({ events: result.results ?? [] });
  }

  const assistantRoute = url.pathname.startsWith("/api/assistant/");
  if (assistantRoute) {
    const supplied = request.headers.get("authorization") ?? "";
    const assistantAuthorized = Boolean(env.PAPERCLIP_ASSISTANT_TOKEN) &&
      supplied === `Bearer ${env.PAPERCLIP_ASSISTANT_TOKEN}`;
    if (!assistantAuthorized && !isAuthorized(request, env)) {
      return json({ error: env.PAPERCLIP_ASSISTANT_TOKEN ? "unauthorized" : "assistant_api_not_configured" }, env.PAPERCLIP_ASSISTANT_TOKEN ? 401 : 503);
    }

    if (request.method === "GET" && url.pathname === "/api/assistant/threads") {
      const result = await env.DB.prepare(
        "SELECT id, organization_id, title, created_at, updated_at FROM assistant_threads ORDER BY updated_at DESC LIMIT 50"
      ).all();
      return json({ threads: result.results ?? [] });
    }

    if (request.method === "POST" && url.pathname === "/api/assistant/threads") {
      const body = await readJson(request);
      const organizationId = typeof body?.organization_id === "string" ? body.organization_id.trim() : "";
      const title = typeof body?.title === "string" ? body.title.trim().slice(0, 200) : "Новый диалог";
      if (!organizationId) return json({ error: "organization_id_required" }, 400);
      const id = makeId();
      const created = await env.DB.prepare(
        "INSERT INTO assistant_threads (id, organization_id, title) SELECT ?, id, ? FROM organizations WHERE id = ?"
      ).bind(id, title || "Новый диалог", organizationId).run();
      if ((created.meta?.changes ?? 0) !== 1) return json({ error: "organization_not_found" }, 404);
      return json({ thread: { id, organization_id: organizationId, title: title || "Новый диалог" } }, 201);
    }

    const threadMessagesMatch = url.pathname.match(/^\/api\/assistant\/threads\/([0-9a-f-]{36})\/messages$/i);
    if (threadMessagesMatch && request.method === "GET") {
      const thread = await env.DB.prepare("SELECT id FROM assistant_threads WHERE id = ?")
        .bind(threadMessagesMatch[1]).first<{ id: string }>();
      if (!thread) return json({ error: "thread_not_found" }, 404);
      const result = await env.DB.prepare(
        "SELECT id, role, content, task_id, created_at FROM assistant_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 200"
      ).bind(thread.id).all();
      return json({ messages: result.results ?? [] });
    }

    if (threadMessagesMatch && request.method === "POST") {
      const body = await readJson(request);
      const content = typeof body?.content === "string" ? body.content.trim() : "";
      const priority = Number.isInteger(body?.priority) ? Number(body?.priority) : 3;
      if (!content || content.length > 10000) return json({ error: "invalid_message_content" }, 400);
      if (priority < 1 || priority > 5) return json({ error: "invalid_priority" }, 400);
      const thread = await env.DB.prepare(
        "SELECT id, organization_id FROM assistant_threads WHERE id = ?"
      ).bind(threadMessagesMatch[1]).first<{ id: string; organization_id: string }>();
      if (!thread) return json({ error: "thread_not_found" }, 404);
      const taskId = makeId();
      const userMessageId = makeId();
      const assistantMessageId = makeId();
      const title = (content.split(/\\r?\\n/).map(line => line.trim()).find(Boolean) || "Задача из чата").slice(0, 200);
      try {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO tasks (id, organization_id, title, description, priority) VALUES (?, ?, ?, ?, ?)")
            .bind(taskId, thread.organization_id, title, content, priority),
          env.DB.prepare("INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, 'created', 'Задача создана из чата ассистента')")
            .bind(makeId(), taskId),
          env.DB.prepare("INSERT INTO assistant_messages (id, thread_id, role, content, task_id) VALUES (?, ?, 'user', ?, ?)")
            .bind(userMessageId, thread.id, content, taskId),
          env.DB.prepare("INSERT INTO assistant_messages (id, thread_id, role, content, task_id) VALUES (?, ?, 'assistant', ?, ?)")
            .bind(assistantMessageId, thread.id, "Запрос принят. Задача помещена в очередь Paperclip. Выполнение и итоговый отчёт можно получить по ID задачи.", taskId),
          env.DB.prepare("UPDATE assistant_threads SET title = CASE WHEN title = 'Новый диалог' THEN ? ELSE title END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
            .bind(title, thread.id)
        ]);
      } catch {
        return json({ error: "assistant_message_create_failed" }, 400);
      }
      return json({
        thread_id: thread.id,
        task: { id: taskId, organization_id: thread.organization_id, title, status: "queued" },
        messages: [
          { id: userMessageId, role: "user", content, task_id: taskId },
          { id: assistantMessageId, role: "assistant", content: "Запрос принят. Задача помещена в очередь Paperclip. Выполнение и итоговый отчёт можно получить по ID задачи.", task_id: taskId }
        ]
      }, 201);
    }

    const assistantTaskMatch = url.pathname.match(/^\/api\/assistant\/tasks\/([0-9a-f-]{36})$/i);
    if (assistantTaskMatch && request.method === "GET") {
      const task = await env.DB.prepare(
        "SELECT t.id, t.organization_id, t.title, t.description, t.status, t.priority, t.assigned_agent_id, t.task_depth, t.created_at, t.updated_at, a.name AS agent_name FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id WHERE t.id = ?"
      ).bind(assistantTaskMatch[1]).first();
      if (!task) return json({ error: "task_not_found" }, 404);
      const [events, runs] = await Promise.all([
        env.DB.prepare("SELECT id, event_type, message, created_at FROM task_events WHERE task_id = ? ORDER BY created_at ASC LIMIT 100")
          .bind(assistantTaskMatch[1]).all(),
        env.DB.prepare("SELECT id, phase, status, output_text, result_json, last_error, created_at, updated_at FROM coordinator_runs WHERE task_id = ? ORDER BY created_at ASC LIMIT 20")
          .bind(assistantTaskMatch[1]).all()
      ]);
      return json({ task, events: events.results ?? [], coordinator_runs: runs.results ?? [] });
    }

    if (request.method === "GET" && url.pathname === "/api/assistant/tasks") {
      const organizationId = url.searchParams.get("organization_id");
      const result = organizationId
        ? await env.DB.prepare("SELECT id, title, status, priority, created_at, updated_at FROM tasks WHERE organization_id = ? ORDER BY created_at DESC LIMIT 50").bind(organizationId).all()
        : await env.DB.prepare("SELECT id, title, status, priority, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 50").all();
      return json({ tasks: result.results ?? [] });
    }
  }

  return json({ error: "not_found" }, 404);
}


interface CoordinatorRunRow {
  id: string;
  task_id: string;
  task_attempt: number;
  phase: "plan" | "summary";
  request_key: string;
  hermes_run_id: string | null;
  status: "submitting" | "running" | "completed" | "failed" | "cancelled";
  output_text: string | null;
  attempt_count?: number;
  next_attempt_at?: string | null;
  usage_json?: string | null;
  provider_name?: string | null;
  model_name?: string | null;
}

interface CoordinatorTaskRow extends CoordinatorTaskInput {
  organization_id: string;
  assigned_agent_id: string;
  max_attempts: number;
}

async function releaseCoordinatorRun(env: Env, runId: string, owner: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ?"
  ).bind(runId, owner).run();
}

function mergeCoordinatorUsage(existingJson: string | null | undefined, incoming: HermesRunStatus["usage"] | undefined): string | null {
  if (!incoming) return existingJson ?? null;
  let existing: { input_tokens?: number; output_tokens?: number; total_tokens?: number } = {};
  try {
    existing = existingJson ? JSON.parse(existingJson) as typeof existing : {};
  } catch {
    existing = {};
  }
  const existingInput = Math.max(0, Number(existing.input_tokens) || 0);
  const existingOutput = Math.max(0, Number(existing.output_tokens) || 0);
  const incomingInput = Math.max(0, Number(incoming.input_tokens) || 0);
  const incomingOutput = Math.max(0, Number(incoming.output_tokens) || 0);
  const input = existingInput + incomingInput;
  const output = existingOutput + incomingOutput;
  const existingTotal = Math.max(0, Number(existing.total_tokens) || (existingInput + existingOutput));
  const incomingTotal = Math.max(0, Number(incoming.total_tokens) || (incomingInput + incomingOutput));
  return JSON.stringify({ input_tokens: input, output_tokens: output, total_tokens: existingTotal + incomingTotal });
}

function mergeCoordinatorLabel(existing: string | null | undefined, incoming: string | undefined): string | null {
  if (!incoming) return existing ?? null;
  if (!existing) return incoming;
  return existing === incoming ? existing : "multiple";
}

function isTransientCoordinatorFailure(reason: string): boolean {
  const match = reason.match(/(?:HTTP |http_)(\d{3})/);
  const status = match ? Number(match[1]) : null;
  return status === 429 || (status !== null && status >= 500) ||
    /timeout|temporar|network|connection reset|econnreset|eai_again|rate limit/i.test(reason);
}

// Retry transient plan failures and one transient summary attempt without replaying completed children.
async function failCoordinatorTask(
  env: Env,
  task: CoordinatorTaskRow,
  run: CoordinatorRunRow,
  owner: string,
  reason: string,
  runMetadata?: Pick<HermesRunStatus, "provider" | "model" | "usage">
): Promise<void> {
  const httpStatusMatch = reason.match(/(?:HTTP |http_)(\d{3})/);
  const httpStatus = httpStatusMatch ? Number(httpStatusMatch[1]) : null;
  const retryablePlan = run.phase === "plan" &&
    task.attempts < task.max_attempts &&
    (httpStatus === null || httpStatus === 429 || httpStatus >= 500);
  const retryableSummary = run.phase === "summary" &&
    (run.attempt_count ?? 1) < 2 &&
    isTransientCoordinatorFailure(reason);
  const retryable = retryablePlan;
  const retryDelaySeconds = Math.min(60, 15 * 2 ** Math.max(0, task.attempts - 1));
  const retryModifier = "+" + retryDelaySeconds + " seconds";
  const resultingStatus = retryablePlan ? "queued" : retryableSummary ? "running" : "failed";
  const retryMessage = retryableSummary
    ? "Повтор Hermes summary запланирован через 15 секунд; завершённые подзадачи не запускаются повторно"
    : "Повтор " + (task.attempts + 1) + "/" + task.max_attempts + " запланирован с backoff после ошибки Hermes plan";

  const previous = await env.DB.prepare(
    "SELECT provider_name, model_name, usage_json FROM coordinator_runs WHERE id = ?"
  ).bind(run.id).first<{ provider_name: string | null; model_name: string | null; usage_json: string | null }>();
  const mergedUsage = mergeCoordinatorUsage(previous?.usage_json, runMetadata?.usage);
  const mergedProvider = mergeCoordinatorLabel(previous?.provider_name, runMetadata?.provider);
  const mergedModel = mergeCoordinatorLabel(previous?.model_name, runMetadata?.model);

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = CASE WHEN ? = 1 THEN 'submitting' ELSE 'failed' END, last_error = ?, hermes_run_id = CASE WHEN ? = 1 THEN NULL ELSE hermes_run_id END, request_key = CASE WHEN ? = 1 THEN request_key || '-retry-' || CAST(attempt_count + 1 AS TEXT) ELSE request_key END, attempt_count = CASE WHEN ? = 1 THEN attempt_count + 1 ELSE attempt_count END, next_attempt_at = CASE WHEN ? = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+15 seconds') ELSE NULL END, provider_name = ?, model_name = ?, usage_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status IN ('submitting', 'running')"
    ).bind(retryableSummary ? 1 : 0, reason.slice(0, 1000), retryableSummary ? 1 : 0, retryableSummary ? 1 : 0, retryableSummary ? 1 : 0, retryableSummary ? 1 : 0, mergedProvider, mergedModel, mergedUsage, run.id, owner),
    env.DB.prepare(
      "UPDATE tasks SET status = ?, assigned_agent_id = CASE WHEN ? = 1 THEN NULL ELSE assigned_agent_id END, lease_expires_at = CASE WHEN ? = 1 THEN NULL WHEN ? = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes') ELSE NULL END, next_attempt_at = CASE WHEN ? = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) ELSE NULL END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status IN ('failed', 'submitting') AND lease_owner = ?)"
    ).bind(resultingStatus, retryablePlan ? 1 : 0, retryablePlan ? 1 : 0, retryableSummary ? 1 : 0, retryablePlan ? 1 : 0, retryModifier, task.id, task.attempts, run.id, owner),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
    ).bind(task.assigned_agent_id, task.assigned_agent_id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = ? AND assigned_agent_id IS ?) AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status IN ('failed', 'submitting') AND lease_owner = ?)"
    ).bind(
      makeId(),
      task.id,
      retryablePlan ? "retry_scheduled" : retryableSummary ? "summary_retry_scheduled" : "failed",
      retryablePlan || retryableSummary ? retryMessage : "Hermes coordinator остановил задачу: " + reason.slice(0, 500),
      task.id,
      resultingStatus,
      retryablePlan ? null : task.assigned_agent_id,
      run.id,
      owner
    ),
    env.DB.prepare(
      "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status IN ('failed', 'submitting') AND lease_owner = ?"
    ).bind(run.id, owner)
  ]);
}
async function finishCoordinatorRun(
  env: Env,
  task: CoordinatorTaskRow,
  run: CoordinatorRunRow,
  owner: string,
  summary: string,
  outcome: "succeeded" | "failed",
  runMetadata: Pick<HermesRunStatus, "provider" | "model" | "usage">
): Promise<void> {
  const previous = await env.DB.prepare(
    "SELECT provider_name, model_name, usage_json FROM coordinator_runs WHERE id = ?"
  ).bind(run.id).first<{ provider_name: string | null; model_name: string | null; usage_json: string | null }>();
  const mergedUsage = mergeCoordinatorUsage(previous?.usage_json, runMetadata.usage);
  const mergedProvider = mergeCoordinatorLabel(previous?.provider_name, runMetadata.provider);
  const mergedModel = mergeCoordinatorLabel(previous?.model_name, runMetadata.model);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'completed', output_text = ?, result_json = ?, provider_name = ?, model_name = ?, usage_json = ?, next_attempt_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'running'"
    ).bind(summary, JSON.stringify({ summary, outcome }), mergedProvider, mergedModel, mergedUsage, run.id, owner),
    env.DB.prepare(
      "UPDATE tasks SET status = ?, lease_expires_at = NULL, lease_token = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'completed' AND lease_owner = ?)"
    ).bind(outcome, task.id, task.attempts, run.id, owner),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
    ).bind(task.assigned_agent_id, task.assigned_agent_id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'completed' AND lease_owner = ?)"
    ).bind(makeId(), task.id, outcome, summary.slice(0, 5000), run.id, owner),
    env.DB.prepare(
      "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'completed' AND lease_owner = ?"
    ).bind(run.id, owner)
  ]);
}

async function stopCoordinatorForDailyLimit(
  env: Env,
  task: CoordinatorTaskRow,
  reason: "run_limit" | "token_limit" = "run_limit"
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE tasks SET status = 'queued', assigned_agent_id = NULL, lease_expires_at = NULL, lease_token = NULL, next_attempt_at = strftime('%Y-%m-%dT00:00:00.000Z', 'now', '+1 day'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ?"
    ).bind(task.id, task.attempts),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working'"
    ).bind(task.assigned_agent_id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) VALUES (?, ?, 'deferred', ?)"
    ).bind(
      makeId(),
      task.id,
      reason === "token_limit"
        ? `Достигнут дневной лимит Hermes: ${hermesDailyTokenLimit(env)} токенов UTC; задача отложена до следующего UTC-дня`
        : `Достигнут дневной лимит Hermes: ${HERMES_DAILY_RUN_LIMIT} запусков UTC; задача отложена до следующего UTC-дня`
    )
  ]);
}

// Aggregate only sanitized provider/model labels and validated token counters; never persist prompts or credentials.
async function getHermesUsage(env: Env): Promise<JsonRecord> {
  const [totals, providers, recent] = await Promise.all([
    env.DB.prepare(
      "SELECT (SELECT COALESCE(SUM(attempt_count), 0) FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')) AS requests, COALESCE(SUM(CAST(json_extract(usage_json, '$.input_tokens') AS INTEGER)), 0) AS input_tokens, COALESCE(SUM(CAST(json_extract(usage_json, '$.output_tokens') AS INTEGER)), 0) AS output_tokens, COALESCE(SUM(CAST(json_extract(usage_json, '$.total_tokens') AS INTEGER)), 0) AS total_tokens FROM coordinator_runs WHERE updated_at >= strftime('%Y-%m-%dT00:00:00Z', 'now') AND usage_json IS NOT NULL"
    ).first<{ requests: number; input_tokens: number; output_tokens: number; total_tokens: number }>(),
    env.DB.prepare(
      "SELECT COALESCE(provider_name, 'unknown') AS provider, COALESCE(model_name, 'unknown') AS model, SUM(attempt_count) AS requests, COALESCE(SUM(CAST(json_extract(usage_json, '$.total_tokens') AS INTEGER)), 0) AS total_tokens FROM coordinator_runs WHERE updated_at >= strftime('%Y-%m-%dT00:00:00Z', 'now') AND usage_json IS NOT NULL GROUP BY provider_name, model_name ORDER BY requests DESC LIMIT 20"
    ).all(),
    env.DB.prepare(
      "SELECT task_id, phase, status, provider_name, model_name, usage_json, created_at, updated_at FROM coordinator_runs ORDER BY updated_at DESC LIMIT 20"
    ).all()
  ]);
  const requests = totals?.requests ?? 0;
  const tokenLimit = hermesDailyTokenLimit(env);
  const usedTokens = totals?.total_tokens ?? 0;
  return {
    date_utc: new Date().toISOString().slice(0, 10),
    daily_run_limit: hermesDailyRunLimit(env),
    daily_runs: requests,
    daily_runs_remaining: Math.max(0, hermesDailyRunLimit(env) - requests),
    daily_tokens: {
      input: totals?.input_tokens ?? 0,
      output: totals?.output_tokens ?? 0,
      total: usedTokens
    },
    daily_token_limit: tokenLimit,
    daily_tokens_remaining: Math.max(0, tokenLimit - usedTokens),
    token_limit_reached: usedTokens >= tokenLimit,
    token_limit_enforced: true,
    provider_usage: providers.results ?? [],
    recent_runs: recent.results ?? []
  };
}

async function processHermesCoordinator(env: Env): Promise<boolean> {
  if (!env.HERMES_API_URL || !env.HERMES_API_KEY) return false;

  const candidates = await env.DB.prepare(
    "SELECT t.id, t.organization_id, t.title, t.description, t.priority, t.attempts, t.max_attempts, t.assigned_agent_id FROM tasks t JOIN agents a ON a.id = t.assigned_agent_id WHERE t.status = 'running' AND t.task_depth = 0 AND t.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND a.role = 'coordinator' ORDER BY t.updated_at ASC LIMIT 10"
  ).all<CoordinatorTaskRow>();
  const tasks = candidates.results ?? [];
  if (tasks.length === 0) return false;

  const preflight = await checkHermesSafety(env);
  if (!preflight.ok) return false;

  for (const task of tasks) {
    const planRun = await env.DB.prepare(
      "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text, attempt_count, next_attempt_at, usage_json, provider_name, model_name FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'plan'"
    ).bind(task.id, task.attempts).first<CoordinatorRunRow>();

    let phase: "plan" | "summary" = "plan";
    if (planRun?.status === "failed" || planRun?.status === "cancelled") continue;
    if (planRun?.status === "completed") {
      const childState = await env.DB.prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN status NOT IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS pending FROM tasks WHERE parent_task_id = ?"
      ).bind(task.id).first<{ total: number; pending: number | null }>();
      if ((childState?.pending ?? 0) > 0) {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
          ).bind(task.id, task.attempts),
          env.DB.prepare(
            "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working'"
          ).bind(task.assigned_agent_id)
        ]);
        continue;
      }
      const summaryRun = await env.DB.prepare(
        "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text, attempt_count, next_attempt_at, usage_json, provider_name, model_name FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'summary'"
      ).bind(task.id, task.attempts).first<CoordinatorRunRow>();
      if (summaryRun?.status === "completed") continue;
      if (summaryRun?.status === "failed" || summaryRun?.status === "cancelled") continue;
      if (summaryRun?.next_attempt_at && summaryRun.next_attempt_at > new Date().toISOString()) {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
          ).bind(task.id, task.attempts),
          env.DB.prepare(
            "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working'"
          ).bind(task.assigned_agent_id)
        ]);
        continue;
      }
      phase = "summary";
    }

    let run = phase === "plan" ? planRun : await env.DB.prepare(
      "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text, attempt_count, next_attempt_at, usage_json, provider_name, model_name FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'summary'"
    ).bind(task.id, task.attempts).first<CoordinatorRunRow>();

    if (!run) {
      const id = makeId();
      const requestKey = await makeHermesIdempotencyKey(task.id, task.attempts, phase);
      // The quota check and row insertion are one SQLite write statement.
      // This prevents concurrent Cron invocations from reserving more than 20
      // new Hermes runs in the same UTC day.
      const runLimit = hermesDailyRunLimit(env);
      const tokenLimit = hermesDailyTokenLimit(env);
      await env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) SELECT ?, ?, ?, ?, ?, 'submitting' WHERE (SELECT COALESCE(SUM(attempt_count), 0) FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')) < ? AND (SELECT COALESCE(SUM(CAST(json_extract(usage_json, '$.total_tokens') AS INTEGER)), 0) FROM coordinator_runs WHERE updated_at >= strftime('%Y-%m-%dT00:00:00Z', 'now') AND usage_json IS NOT NULL) < ? ON CONFLICT(task_id, task_attempt, phase) DO NOTHING"
      ).bind(id, task.id, task.attempts, phase, requestKey, runLimit, tokenLimit).run();
      run = await env.DB.prepare(
        "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = ?"
      ).bind(task.id, task.attempts, phase).first<CoordinatorRunRow>();
      if (!run) {
        const usage = await env.DB.prepare(
          "SELECT (SELECT COALESCE(SUM(attempt_count), 0) FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')) AS runs, (SELECT COALESCE(SUM(CAST(json_extract(usage_json, '$.total_tokens') AS INTEGER)), 0) FROM coordinator_runs WHERE updated_at >= strftime('%Y-%m-%dT00:00:00Z', 'now') AND usage_json IS NOT NULL) AS tokens"
        ).first<{ runs: number; tokens: number }>();
        await stopCoordinatorForDailyLimit(
          env,
          task,
          (usage?.tokens ?? 0) >= tokenLimit ? "token_limit" : "run_limit"
        );
        return true;
      }
    }
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") continue;

    const owner = makeId();
    const claimed = await env.DB.prepare(
      "UPDATE coordinator_runs SET lease_owner = ?, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status IN ('submitting', 'running') AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND (lease_expires_at IS NULL OR lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND EXISTS (SELECT 1 FROM tasks WHERE id = coordinator_runs.task_id AND status = 'running' AND attempts = coordinator_runs.task_attempt AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
    ).bind(owner, run.id).run();
    if ((claimed.meta?.changes ?? 0) !== 1) continue;

    const leaseRefresh = await env.DB.batch([
      env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
      ).bind(task.id, task.attempts, run.id, owner),
      env.DB.prepare(
        "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working'"
      ).bind(task.assigned_agent_id)
    ]);
    if ((leaseRefresh[0]?.meta?.changes ?? 0) !== 1) {
      await releaseCoordinatorRun(env, run.id, owner);
      continue;
    }

    const config = { baseUrl: env.HERMES_API_URL, apiKey: env.HERMES_API_KEY };
    if (!run.hermes_run_id) {
      // Re-check the token budget before every upstream admission, including an existing
      // submitting row recovered after a previous Cron/Worker interruption.
      const currentUsage = await env.DB.prepare(
        "SELECT COALESCE(SUM(CAST(json_extract(usage_json, '$.total_tokens') AS INTEGER)), 0) AS tokens FROM coordinator_runs WHERE updated_at >= strftime('%Y-%m-%dT00:00:00Z', 'now') AND usage_json IS NOT NULL"
      ).first<{ tokens: number }>();
      if ((currentUsage?.tokens ?? 0) >= hermesDailyTokenLimit(env)) {
        await releaseCoordinatorRun(env, run.id, owner);
        await stopCoordinatorForDailyLimit(env, task, "token_limit");
        return true;
      }
      let requestBody: { input: string; instructions: string; session_id: string };
      if (phase === "plan") {
        requestBody = buildCoordinatorRunRequest(task);
      } else {
        const childRows = await env.DB.prepare(
          "SELECT t.id, t.title, t.status, COALESCE((SELECT e.message FROM task_events e WHERE e.task_id = t.id AND e.event_type IN ('succeeded', 'failed', 'cancelled') ORDER BY e.created_at DESC LIMIT 1), '') AS summary FROM tasks t WHERE t.parent_task_id = ? ORDER BY t.created_at ASC"
        ).bind(task.id).all<CoordinatorChildResult>();
        requestBody = buildCoordinatorSummaryRequest(task, childRows.results ?? []);
      }
      const admission = await startHermesRequest(config, requestBody, run.request_key);
      if (admission.kind === "retry") {
        await releaseCoordinatorRun(env, run.id, owner);
        return true;
      }
      if (admission.kind === "rejected") {
        await failCoordinatorTask(env, task, run, owner, admission.reason + " (HTTP " + admission.httpStatus + ")");
        return true;
      }
      await env.DB.prepare(
        "UPDATE coordinator_runs SET hermes_run_id = ?, status = 'running', next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'submitting'"
      ).bind(admission.run.run_id, run.id, owner).run();
      return true;
    }

    const statusResult = await getHermesRun(config, run.hermes_run_id);
    if (statusResult.kind === "retry") {
      await releaseCoordinatorRun(env, run.id, owner);
      return true;
    }
    if (statusResult.kind === "rejected") {
      await failCoordinatorTask(env, task, run, owner, "hermes_run_status_rejected_http_" + statusResult.httpStatus);
      return true;
    }
    const remoteRun = statusResult.run;
    if (remoteRun.status === "started" || remoteRun.status === "running") {
      await releaseCoordinatorRun(env, run.id, owner);
      return true;
    }
    if (remoteRun.status !== "completed" || typeof remoteRun.output !== "string") {
      await failCoordinatorTask(env, task, run, owner, "hermes_run_" + remoteRun.status + (remoteRun.error ? ": " + remoteRun.error : ""), remoteRun);
      return true;
    }

    if (phase === "plan") {
      const plan = parseCoordinatorPlan(remoteRun.output);
      if (!plan) {
        await failCoordinatorTask(env, task, run, owner, "hermes_plan_invalid_json_or_schema", remoteRun);
        return true;
      }
      const statements: D1PreparedStatement[] = [];
      // An empty plan means one worker should execute the original task, not that it is complete.
      // The dedicated E2E profile must still satisfy the executor's explicit [repo-check] allowlist.
      const isWorkerE2E = /^\\[e2e-worker\\]/i.test(task.title);
      const executionSubtasks = plan.subtasks.length > 0 ? plan.subtasks : [{
        title: isWorkerE2E
          ? "[repo-check] Paperclip worker E2E repository validation"
          : "Исполнение: " + task.title.slice(0, 180),
        description: task.description,
        priority: task.priority
      }];
      for (let index = 0; index < executionSubtasks.length; index += 1) {
        const child = executionSubtasks[index];
        const childId = makeId();
        const delegationKey = "hermes-plan-" + task.attempts + "-" + index;
        statements.push(env.DB.prepare(
          "INSERT OR IGNORE INTO tasks (id, organization_id, title, description, priority, parent_task_id, task_depth, delegation_key) SELECT ?, organization_id, ?, ?, ?, id, task_depth + 1, ? FROM tasks WHERE id = ? AND status = 'running' AND task_depth < 2 AND (SELECT COUNT(*) FROM tasks AS child WHERE child.parent_task_id = tasks.id) < 10 AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        ).bind(childId, child.title, child.description, child.priority, delegationKey, task.id, run.id, owner));
        statements.push(env.DB.prepare(
          "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'created', 'Подзадача создана Hermes' FROM tasks WHERE parent_task_id = ? AND delegation_key = ? AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        ).bind(makeId(), task.id, delegationKey, run.id, owner));
      }
      statements.push(env.DB.prepare(
        "UPDATE coordinator_runs SET status = 'completed', output_text = ?, result_json = ?, provider_name = ?, model_name = ?, usage_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'running'"
      ).bind(remoteRun.output.slice(0, 20000), JSON.stringify(plan), remoteRun.provider ?? null, remoteRun.model ?? null, remoteRun.usage ? JSON.stringify(remoteRun.usage) : null, run.id, owner));
      statements.push(env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, ?, 'planned', ? WHERE EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'completed' AND lease_owner = ?)"
      ).bind(makeId(), task.id, "Hermes подготовил план: " + plan.subtasks.length + " подзадач", run.id, owner));
      statements.push(env.DB.prepare(
        "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'completed' AND lease_owner = ?"
      ).bind(run.id, owner));
      await env.DB.batch(statements);
      return true;
    }

    const summary = parseCoordinatorSummary(remoteRun.output);
    if (!summary) {
      await failCoordinatorTask(env, task, run, owner, "hermes_summary_invalid_json_or_schema", remoteRun);
      return true;
    }
    const childState = await env.DB.prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'succeeded' THEN 1 ELSE 0 END) AS unsuccessful FROM tasks WHERE parent_task_id = ?"
    ).bind(task.id).first<{ total: number; unsuccessful: number | null }>();
    const outcome = (childState?.unsuccessful ?? 0) === 0 ? "succeeded" : "failed";
    await finishCoordinatorRun(env, task, run, owner, summary.summary, outcome, remoteRun);
    return true;
  }
  return false;
}

async function runSchedulerTick(env: Env): Promise<{ coordinator_processed: boolean; assigned_tasks: number }> {
  let coordinatorProcessed = false;
  try {
    coordinatorProcessed = await processHermesCoordinator(env);
  } catch {
    // D1 leases and bounded retries make the next scheduler tick safe.
  }
  const assignedTasks = await dispatchQueuedTasks(env);
  return { coordinator_processed: coordinatorProcessed, assigned_tasks: assignedTasks };
}

export class PaperclipSchedulerWorkflow extends WorkflowEntrypoint<Env, { scheduled_time: number }> {
  async run(_event: WorkflowEvent<{ scheduled_time: number }>, step: WorkflowStep): Promise<{ coordinator_processed: boolean; assigned_tasks: number }> {
    return step.do(
      "paperclip-scheduler-tick",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" } },
      async () => runSchedulerTick(this.env)
    );
  }
}

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const scheduledTime = Number.isFinite(controller.scheduledTime) ? controller.scheduledTime : Date.now();
    if (env.PAPERCLIP_TICK_WORKFLOW && env.ENABLE_DURABLE_SCHEDULER === "true" && !env.TEST_MIGRATIONS) {
      ctx.waitUntil(env.PAPERCLIP_TICK_WORKFLOW.create({
        id: "scheduler-" + Math.floor(scheduledTime / 60_000),
        params: { scheduled_time: scheduledTime }
      }).then(() => undefined).catch(() => runSchedulerTick(env)));
      return;
    }
    ctx.waitUntil(runSchedulerTick(env));
  },

  async queue(batch: MessageBatch<TaskDispatchMessage>, env: Env): Promise<void> {
    const messages = batch.messages;
    if (messages.length === 0) return;
    try {
      await runSchedulerTick(env);
      for (const message of messages) message.ack();
    } catch {
      for (const message of messages) message.retry();
    }
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok", service: "paperclip-cloudflare-control-plane", environment: env.APP_ENV ?? "unknown" });
    }
    if (url.pathname.startsWith("/agent/")) {
      try {
        return await handleAgentApi(request, env, url);
      } catch {
        return json({ error: "internal_error" }, 500);
      }
    }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch {
        return json({ error: "internal_error" }, 500);
      }
    }
    return secureResponse(await env.ASSETS.fetch(request));
  }
};