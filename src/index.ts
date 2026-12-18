import { getExnessOperationStatus, getExnessStrategyReconciliationData, handleExnessDemoReadiness, handleExnessMarketCandles, handleExnessReadOnlyStatus, submitDemoXauPosition } from "./exness";
import type { DemoXauOrderResult } from "./exness";
import { analyzeXauUsdWithAi } from "./trader/ai";
import type { Candle } from "./trader/analysis";
import { assessXauUsdRisk, isDemoPreflightReady, type RiskAssessment } from "./trader/risk";
import { evaluateXauStrategies, getXauStrategyIds, rotateXauStrategyIds, type XauStrategyId, type StrategyCandidate } from "./trader/strategies";
import { calculateExnessPositionOutcome } from "./trader/outcomes";
import {
  buildCoordinatorRunRequest,
  buildCoordinatorSummaryRequest,
  getHermesRun,
  makeHermesIdempotencyKey,
  parseCoordinatorPlan,
  parseCoordinatorSummary,
  startHermesRequest,
  type CoordinatorChildResult,
  type CoordinatorTaskInput
} from "./hermes";

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  ASSETS: Fetcher;
  AI: Ai;
  HUB_ADMIN_TOKEN: string;
  APP_ENV?: string;
  HERMES_API_URL?: string;
  HERMES_API_KEY?: string;
  EXNESS_API_KEY?: string;
  EXNESS_SECRET_KEY?: string;
  EXNESS_ACCOUNT_ID?: string;
  EXNESS_DISCOVERY_BASE_URL?: string;
  EXNESS_TRADING_FULL_ACCESS_CONFIRMED?: string;
  GROQ_API_KEY?: string;
  XAU_DEMO_TRADING_ENABLED?: string;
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

const MAX_JSON_BODY_BYTES = 64 * 1024;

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
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
      ).bind(agent.id),
      env.DB.prepare(
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      ).bind(agent.id)
    ]);
    return json({ alive: true, agent_id: agent.id });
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
      "SELECT id, title, description, priority, attempts, max_attempts, lease_expires_at, created_at FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ORDER BY updated_at ASC LIMIT 1"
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
    const body = await readJson(request);
    const outcome = body?.status;
    const summary = typeof body?.summary === "string" ? body.summary.trim().slice(0, 5000) : "";
    if (outcome !== "succeeded" && outcome !== "failed") {
      return json({ error: "invalid_task_outcome" }, 400);
    }
    const task = await env.DB.prepare(
      "SELECT id FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running'"
    ).bind(completeMatch[1], agent.id).first<{ id: string }>();
    if (!task) return json({ error: "assigned_running_task_not_found" }, 404);

    const completion = await env.DB.batch([
      env.DB.prepare(
        "UPDATE tasks SET status = ?, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND NOT EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
      ).bind(outcome, completeMatch[1], agent.id),
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', claim_token = NULL, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
      ).bind(agent.id, agent.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, ?, ? FROM tasks WHERE id = ? AND status = ?"
      ).bind(makeId(), outcome, summary || ("Агент завершил задачу: " + outcome), completeMatch[1], outcome)
    ]);
    if ((completion[0]?.meta?.changes ?? 0) !== 1) {
      const current = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
      ).bind(completeMatch[1], agent.id).first<{ total: number }>();
      return current?.total ? json({ error: "child_tasks_pending" }, 409) : json({ error: "task_completion_conflict" }, 409);
    }
    return json({ completed: true, task_id: completeMatch[1], status: outcome });
  }

  return json({ error: "not_found" }, 404);
}

async function dispatchQueuedTasks(env: Env): Promise<number> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'cancelled', last_error = 'parent_task_lease_expired', lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND status IN ('submitting', 'running')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE (parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) AND status IN ('queued', 'running')"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'cancelled', 'Дочерняя задача отменена после истечения lease родителя' FROM tasks WHERE status = 'cancelled' AND (parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'cancelled')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'queued', assigned_agent_id = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts < max_attempts"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'requeued', 'Lease истекла; задача возвращена в очередь, попытка ' || attempts FROM tasks WHERE status = 'queued' AND attempts > 0 AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'requeued' AND task_events.message = 'Lease истекла; задача возвращена в очередь, попытка ' || tasks.attempts)"
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT lower(hex(randomblob(16))), id, 'failed', 'Lease истекла; исчерпан лимит попыток (' || attempts || ')' FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts >= max_attempts AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_events.task_id = tasks.id AND task_events.event_type = 'failed' AND task_events.message = 'Lease истекла; исчерпан лимит попыток (' || tasks.attempts || ')')"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'failed', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts >= max_attempts"
    ),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.assigned_agent_id = agents.id AND tasks.status = 'running')"
    )
  ]);

  const coordinatorCandidate = await env.DB.prepare(
    "SELECT 1 AS available FROM tasks JOIN agents ON agents.organization_id = tasks.organization_id AND agents.role = 'coordinator' AND agents.status = 'idle' AND agents.claim_token IS NULL WHERE tasks.status = 'queued' AND tasks.assigned_agent_id IS NULL AND tasks.task_depth = 0 AND NOT EXISTS (SELECT 1 FROM tasks AS active WHERE active.assigned_agent_id = agents.id AND active.status = 'running') LIMIT 1"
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
    "SELECT id, organization_id, task_depth FROM tasks WHERE status = 'queued' AND assigned_agent_id IS NULL AND (task_depth > 0 OR ? = 1) AND EXISTS (SELECT 1 FROM agents WHERE agents.organization_id = tasks.organization_id AND agents.status = 'idle' AND agents.claim_token IS NULL AND agents.role = CASE WHEN tasks.task_depth = 0 THEN 'coordinator' ELSE 'worker' END AND NOT EXISTS (SELECT 1 FROM tasks AS active WHERE active.assigned_agent_id = agents.id AND active.status = 'running')) ORDER BY priority ASC, created_at ASC LIMIT 10"
  ).bind(coordinatorReady ? 1 : 0).all<{ id: string; organization_id: string; task_depth: number }>();

  let assigned = 0;
  for (const task of queued.results ?? []) {
    const agent = await env.DB.prepare(
      "SELECT id FROM agents WHERE organization_id = ? AND status = 'idle' AND role = ? ORDER BY created_at ASC LIMIT 1"
    ).bind(task.organization_id, task.task_depth === 0 ? "coordinator" : "worker").first<{ id: string }>();
    if (!agent) continue;

    const claimToken = makeId();
    const assignment = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET status = 'working', claim_token = ? WHERE id = ? AND status = 'idle' AND claim_token IS NULL AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL)"
      ).bind(claimToken, agent.id, agent.id, task.id),
      env.DB.prepare(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND status = 'working' AND claim_token = ?) AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND id != ?)"
      ).bind(agent.id, task.id, agent.id, claimToken, agent.id, task.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'assigned', ? FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND claim_token = ?)"
      ).bind(makeId(), "Планировщик назначил задачу агенту " + agent.id, task.id, agent.id, agent.id, claimToken),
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

async function reconcilePendingDemoOrders(env: Env): Promise<void> {
  const pending = await env.DB.prepare(
    "SELECT id, operation_id FROM xau_demo_orders WHERE status = 'PENDING' AND operation_id IS NOT NULL ORDER BY created_at ASC LIMIT 10"
  ).all<{ id: string; operation_id: string }>();
  for (const row of pending.results ?? []) {
    try {
      const operation = await getExnessOperationStatus(env, row.operation_id);
      const state = String(operation.status ?? "pending").toLowerCase();
      if (state === "confirmed" || state === "rejected" || state === "failed") {
        await env.DB.prepare(
          "UPDATE xau_demo_orders SET status = ?, error_code = ?, error_message = ?, response_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
        ).bind(
          state.toUpperCase(),
          typeof operation.error_code === "number" ? operation.error_code : null,
          typeof operation.error_message === "string" ? operation.error_message : null,
          JSON.stringify(operation),
          row.id
        ).run();
      }
    } catch {
      // Keep pending if status cannot be fetched; never submit a duplicate order.
    }
  }
}

interface StrategyOrderForOutcome {
  id: string;
  position_id: string | null;
  estimated_loss_usd: number | null;
  volume_lots: number;
  side: "BUY" | "SELL";
  created_at: string;
  strategy_id: string;
}

async function reconcileClosedStrategyTrades(env: Env): Promise<Record<string, unknown>> {
  const result = await env.DB.prepare(
    `SELECT o.id, o.position_id, o.estimated_loss_usd, o.volume_lots, o.side, o.created_at, s.strategy_id
     FROM xau_demo_orders o
     JOIN xau_ai_signals s ON s.id = o.signal_id
     WHERE o.status = 'CONFIRMED' AND o.closed_at IS NULL AND s.strategy_id != 'legacy'
     ORDER BY o.created_at ASC LIMIT 200`
  ).all<StrategyOrderForOutcome>();
  const orders = result.results ?? [];
  if (orders.length === 0) return { checked_orders: 0, position_ids_backfilled: 0, closed_orders: 0, unattributed_confirmed_orders: 0 };

  const oldestMs = Math.min(...orders.map(order => Date.parse(order.created_at)).filter(Number.isFinite));
  if (!Number.isFinite(oldestMs)) throw new Error("strategy_order_timestamp_invalid");
  const from = new Date(Math.max(0, oldestMs - 60_000)).toISOString();
  const history = await getExnessStrategyReconciliationData(env, from);
  const openPositionIds = new Set(history.openPositionIds);
  const claimedPositionIds = new Set(orders.map(order => order.position_id).filter((id): id is string => Boolean(id)));
  let positionIdsBackfilled = 0;
  let closedOrders = 0;

  for (const order of orders) {
    if (order.position_id) continue;
    const orderTime = Date.parse(order.created_at);
    const matches = history.openPositions.filter(position => {
      const positionId = position.position_id;
      const id = typeof positionId === "string" ? positionId : Number.isSafeInteger(positionId) ? String(positionId) : "";
      const direction = String(position.direction ?? "").toLowerCase();
      const createdAt = Date.parse(String(position.create_time ?? ""));
      const volume = Number(position.initial_volume ?? position.volume);
      return id.length > 0 && !claimedPositionIds.has(id) &&
        position.instrument === "XAUUSD" &&
        direction === order.side.toLowerCase() &&
        Number.isFinite(volume) && Math.abs(volume - order.volume_lots) <= 1e-8 &&
        Number.isFinite(createdAt) && createdAt >= orderTime - 30_000 && createdAt <= orderTime + 10 * 60_000;
    });
    if (matches.length === 1) {
      const rawId = matches[0].position_id;
      const positionId = typeof rawId === "string" ? rawId : String(rawId);
      await env.DB.prepare(
        "UPDATE xau_demo_orders SET position_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND position_id IS NULL"
      ).bind(positionId, order.id).run();
      order.position_id = positionId;
      claimedPositionIds.add(positionId);
      openPositionIds.add(positionId);
      positionIdsBackfilled += 1;
    }
  }

  for (const order of orders) {
    if (!order.position_id || openPositionIds.has(order.position_id)) continue;
    const outcome = calculateExnessPositionOutcome(history.deals, order.position_id, order.estimated_loss_usd);
    if (!outcome) continue;
    const closedAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE xau_demo_orders SET net_pnl_usd = ?, closed_at = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'CONFIRMED' AND closed_at IS NULL"
      ).bind(outcome.netPnlUsd, closedAt, order.id),
      env.DB.prepare(
        "UPDATE xau_strategy_signal_log SET outcome_r = ?, net_pnl_usd = ?, closed_at = ? WHERE demo_order_id = ? AND closed_at IS NULL"
      ).bind(outcome.outcomeR, outcome.netPnlUsd, closedAt, order.id)
    ]);
    closedOrders += 1;
  }

  return {
    checked_orders: orders.length,
    position_ids_backfilled: positionIdsBackfilled,
    closed_orders: closedOrders,
    unattributed_confirmed_orders: orders.filter(order => !order.position_id).length
  };
}

async function handleXauAnalysis(env: Env, allowDemoExecution = false, strategyId?: XauStrategyId): Promise<Response> {
    const timeframes = [
      { timeframe: "M5", count: 100, maxAgeMs: 10 * 60 * 1000 },
      { timeframe: "M15", count: 100, maxAgeMs: 20 * 60 * 1000 },
      { timeframe: "H1", count: 100, maxAgeMs: 70 * 60 * 1000 }
    ] as const;
    // The four strategy modules run sequentially over one immutable market snapshot.
    // Reuse M5/M15/H1 for this five-minute cycle to avoid 12 duplicate Exness candle requests.
    const marketSnapshotKey = strategyId ? `xau:market-snapshot:${Math.floor(Date.now() / 300_000)}` : null;
    let cachedMarketSnapshot: Record<"M5" | "M15" | "H1", Candle[]> | null = null;
    if (marketSnapshotKey) {
      try {
        const cached = await env.CACHE.get(marketSnapshotKey);
        if (cached) {
          const parsed = JSON.parse(cached) as Record<string, unknown>;
          if (["M5", "M15", "H1"].every(key => Array.isArray(parsed[key]) && (parsed[key] as unknown[]).length >= 60)) {
            cachedMarketSnapshot = parsed as Record<"M5" | "M15" | "H1", Candle[]>;
          }
        }
      } catch {
        cachedMarketSnapshot = null;
      }
    }
    const marketResponses = cachedMarketSnapshot
      ? timeframes.map(config => new Response(JSON.stringify({ candles: cachedMarketSnapshot![config.timeframe] })))
      : await Promise.all(timeframes.map(({ timeframe, count }) =>
          handleExnessMarketCandles(env, new URL(`https://paperclip.internal/api/trader/market-data?timeframe=${timeframe}&count=${count}`))
        ));
    const normalizedByTimeframe: Record<"M5" | "M15" | "H1", Candle[]> = { M5: [], M15: [], H1: [] };
    for (let index = 0; index < timeframes.length; index += 1) {
      const config = timeframes[index];
      const response = marketResponses[index];
      if (!response.ok) return json({
        error: "market_data_unavailable",
        timeframe: config.timeframe,
        upstream_status: response.status
      }, 502);
      const market = await response.json() as { candles?: unknown[]; instrument?: string; timeframe?: string };
      if (!Array.isArray(market.candles) || market.candles.length < 60) {
        return json({
          error: "insufficient_market_data",
          timeframe: config.timeframe,
          candle_count: Array.isArray(market.candles) ? market.candles.length : 0
        }, 409);
      }
      const normalized: Candle[] = [];
      for (const raw of market.candles) {
        if (!raw || typeof raw !== "object") continue;
        const c = raw as Record<string, unknown>;
        const bid = c.bid && typeof c.bid === "object" ? c.bid as Record<string, unknown> : null;
        const ask = c.ask && typeof c.ask === "object" ? c.ask as Record<string, unknown> : null;
        const source = bid && ask
          ? {
              open: (Number(bid.open) + Number(ask.open)) / 2,
              high: (Number(bid.high) + Number(ask.high)) / 2,
              low: (Number(bid.low) + Number(ask.low)) / 2,
              close: (Number(bid.close) + Number(ask.close)) / 2
            }
          : c;
        const candle: Candle = {
          time: String(c.time ?? ""),
          open: Number(source.open),
          high: Number(source.high),
          low: Number(source.low),
          close: Number(source.close),
          ...(Number.isFinite(Number(c.tick_volume ?? c.tickVolume ?? c.volume)) && Number(c.tick_volume ?? c.tickVolume ?? c.volume) > 0
            ? { tickVolume: Number(c.tick_volume ?? c.tickVolume ?? c.volume) } : {})
        };
        if (Number.isFinite(Date.parse(candle.time)) &&
            [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) normalized.push(candle);
      }
      if (normalized.length < 60) return json({
        error: "candle_schema_unrecognized",
        timeframe: config.timeframe
      }, 502);
      const latestTime = Date.parse(normalized[normalized.length - 1].time);
      if (!Number.isFinite(latestTime) || Date.now() - latestTime > config.maxAgeMs || latestTime > Date.now() + 60_000) {
        return json({
          error: "market_data_stale",
          timeframe: config.timeframe,
          latest_candle_time: normalized[normalized.length - 1].time
        }, 409);
      }
      normalizedByTimeframe[config.timeframe] = normalized;
    }
    if (marketSnapshotKey && !cachedMarketSnapshot) {
      await env.CACHE.put(marketSnapshotKey, JSON.stringify(normalizedByTimeframe), { expirationTtl: 240 });
    }
    const normalized = normalizedByTimeframe.M5;
    const candleTime = normalized[normalized.length - 1].time;
    const strategyKey = strategyId ?? "legacy";
    let strategyCandidate: StrategyCandidate | undefined;
    if (strategyId) {
      const state = await env.DB.prepare("SELECT enabled FROM xau_strategy_state WHERE strategy_id = ?")
        .bind(strategyId).first<{ enabled: number }>();
      if (!state || state.enabled !== 1) return json({ strategy_id: strategyId, status: "DISABLED", candidate: false }, 200);
      const evaluation = evaluateXauStrategies(normalized).find(item => item.strategyId === strategyId);
      strategyCandidate = evaluation?.candidate ?? undefined;
      await env.DB.prepare(
        "INSERT INTO xau_strategy_signal_log (id, strategy_id, candle_time, side, entry_price, stop_loss_price, take_profit_price, confidence, reward_risk, status, rationale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(strategy_id, candle_time) DO UPDATE SET side = excluded.side, entry_price = excluded.entry_price, stop_loss_price = excluded.stop_loss_price, take_profit_price = excluded.take_profit_price, confidence = excluded.confidence, reward_risk = excluded.reward_risk, status = CASE WHEN xau_strategy_signal_log.ai_signal_id IS NOT NULL THEN xau_strategy_signal_log.status ELSE excluded.status END, rationale = excluded.rationale"
      ).bind(
        makeId(), strategyId, candleTime, strategyCandidate?.side ?? "HOLD",
        strategyCandidate?.entryPrice ?? null, strategyCandidate?.stopLossPrice ?? null,
        strategyCandidate?.takeProfitPrice ?? null, strategyCandidate?.confidence ?? 0,
        strategyCandidate?.rewardRisk ?? null, strategyCandidate ? "CANDIDATE_READY" : "NO_SETUP",
        strategyCandidate?.rationale ?? evaluation?.reason ?? "no_setup"
      ).run();
      if (!strategyCandidate) return json({
        strategy_id: strategyId, candle_time: candleTime, status: "NO_SETUP", candidate: false,
        reason: evaluation?.reason ?? "no_setup", mode: "DEMO_AUTO"
      }, 200);
    }
    const existing = await env.DB.prepare(
      "SELECT id, status FROM xau_ai_signals WHERE timeframe = 'M5' AND candle_time = ? AND strategy_id = ? LIMIT 1"
    ).bind(candleTime, strategyKey).first<{ id: string; status: string }>();
    if (existing) return json({ signal_id: existing.id, strategy_id: strategyKey, already_processed: true,
      status: existing.status, mode: "PAPER_ONLY", order_execution_enabled: false }, 200);
    const analysis = await analyzeXauUsdWithAi(env, normalized, {
      M15: normalizedByTimeframe.M15,
      H1: normalizedByTimeframe.H1
    }, strategyCandidate);
    const idea = analysis.idea;
    let riskAssessment: RiskAssessment | null = null;
    let storedEntry = idea.entryPrice;
    let storedStop = idea.stopLossPrice;
    let storedTarget = idea.takeProfitPrice;
    let riskContext: Record<string, unknown> | null = null;
    if (analysis.consensus && idea.side !== "HOLD") {
      const preflightResponse = await handleExnessDemoReadiness(env);
      const preflight = await preflightResponse.json() as Record<string, unknown>;
      const instrument = preflight.instrument && typeof preflight.instrument === "object"
        ? preflight.instrument as Record<string, unknown> : {};
      const blockers = Array.isArray(preflight.blockers)
        ? preflight.blockers as string[]
        : ["demo_preflight_unavailable"];
      const balanceUsd = Number(preflight.balance_usd);
      const dailyNetPnlUsd = Number(preflight.daily_net_pnl_usd);
      const openPositions = Number(preflight.open_positions);
      const bid = Number(preflight.live_tick_bid);
      const ask = Number(preflight.live_tick_ask);
      const pointDigits = Number(instrument.point_digits);
      const contractSize = Number(instrument.contract_size);
      const volumeMin = Number(instrument.volume_min);
      const volumeMax = Number(instrument.volume_max);
      const volumeStep = Number(instrument.volume_step);
      const spreadPrice = ask - bid;
      const stopDistance = idea.side === "BUY"
        ? Number(idea.entryPrice) - Number(idea.stopLossPrice)
        : Number(idea.stopLossPrice) - Number(idea.entryPrice);
      const targetDistance = idea.side === "BUY"
        ? Number(idea.takeProfitPrice) - Number(idea.entryPrice)
        : Number(idea.entryPrice) - Number(idea.takeProfitPrice);
      const entryPrice = idea.side === "BUY" ? ask : bid;
      const factor = Number.isInteger(pointDigits) && pointDigits >= 0 && pointDigits <= 8 ? 10 ** pointDigits : 0;
      const roundPrice = (price: number) => factor > 0 ? Number((Math.round(price * factor) / factor).toFixed(pointDigits)) : price;
      const stopLossPrice = idea.side === "BUY" ? roundPrice(entryPrice - stopDistance) : roundPrice(entryPrice + stopDistance);
      const takeProfitPrice = idea.side === "BUY" ? roundPrice(entryPrice + targetDistance) : roundPrice(entryPrice - targetDistance);
      const commissionAmount = Number(instrument.commission_amount ?? 0);
      const commissionType = String(instrument.commission_type ?? "undefined");
      const commissionCurrency = String(instrument.commission_currency ?? "USD");
      let commissionPerLotUsd = 0;
      if (commissionCurrency !== "USD" && commissionAmount > 0) blockers.push("commission_currency_not_usd");
      else if (!Number.isFinite(commissionAmount) || commissionAmount < 0) blockers.push("commission_amount_invalid");
      else if (commissionAmount > 0 && (commissionType === "per_lot_per_side" || commissionType === "per_lot_per_trade")) commissionPerLotUsd = commissionAmount * 2;
      else if (commissionAmount > 0 && commissionType === "per_million_usd") commissionPerLotUsd = 2 * commissionAmount * entryPrice * contractSize / 1_000_000;
      else if (commissionAmount > 0 && commissionType === "undefined") blockers.push("commission_type_unsupported");
      riskContext = { accountMode: preflight.account_mode, currency: preflight.currency, balanceUsd, dailyNetPnlUsd, openPositions, bid, ask, spreadPrice, liveTickAgeMs: preflight.live_tick_age_ms, liveTickTimestamp: preflight.live_tick_timestamp, instrument, blockers };
      if (blockers.length > 0 || !isDemoPreflightReady(preflight.ready_for_demo_order, blockers) || preflight.account_mode !== "DEMO" || preflight.currency !== "USD" || !preflight.live_tick_verified) {
        const budget = Number.isFinite(balanceUsd) && balanceUsd > 0 ? Number((balanceUsd * 0.01).toFixed(2)) : 0;
        const dailyLimit = 0;
        riskAssessment = { allowed: false, reason: blockers.join(",") || "demo_preflight_invalid", riskBudgetUsd: budget, dailyLossLimitUsd: dailyLimit, estimatedLossUsd: null, volumeLots: null, stopDistancePrice: Math.abs(entryPrice - stopLossPrice) };
      } else {
        riskAssessment = assessXauUsdRisk({
          balanceUsd, dailyNetPnlUsd, openPositions, side: idea.side, entryPrice, stopLossPrice,
          spreadPrice, maxSpreadPrice: 0.3, slippagePrice: 0.1, commissionPerLotUsd,
          instrument: { volumeMin, volumeMax, volumeStep, contractSize }
        });
      }
      if (riskAssessment.allowed) {
        storedEntry = entryPrice;
        storedStop = stopLossPrice;
        storedTarget = takeProfitPrice;
      }
    }
    const storedIdea = { ...idea, entryPrice: storedEntry, stopLossPrice: storedStop, takeProfitPrice: storedTarget };
    const status = analysis.consensus && riskAssessment?.allowed ? "PAPER_PENDING" : "REJECTED";
    const id = makeId();
    const signalInsert = await env.DB.prepare(
      "INSERT OR IGNORE INTO xau_ai_signals (id, timeframe, candle_time, strategy_id, side, confidence, entry_price, stop_loss_price, take_profit_price, primary_json, review_json, consensus, status) VALUES (?, 'M5', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      id, normalized[normalized.length - 1].time, strategyKey, storedIdea.side, storedIdea.confidence,
      storedIdea.entryPrice, storedIdea.stopLossPrice, storedIdea.takeProfitPrice,
      JSON.stringify({
        ...storedIdea,
        technical: analysis.technical,
        technical_by_timeframe: analysis.technicalByTimeframe,
        timeframe_alignment: analysis.timeframeAlignment,
        timeframe_roles: { H1: "direction_filter", M15: "setup_confirmation", M5: "entry_timing" },
        models: analysis.models,
        risk_assessment: riskAssessment,
        risk_context: riskContext
      }),
      JSON.stringify(analysis.review), analysis.consensus ? 1 : 0, status
    ).run();
    if ((signalInsert.meta.changes ?? 0) === 0) {
      const saved = await env.DB.prepare("SELECT id, status FROM xau_ai_signals WHERE timeframe = 'M5' AND candle_time = ? AND strategy_id = ? LIMIT 1").bind(candleTime, strategyKey).first<{ id: string; status: string }>();
      return json({ signal_id: saved?.id ?? null, already_processed: true, status: saved?.status ?? "UNKNOWN", mode: "PAPER_ONLY", order_execution_enabled: false }, 200);
    }

    let demoOrder: Record<string, unknown> | null = null;
    if (allowDemoExecution && env.XAU_DEMO_TRADING_ENABLED === "true" && status === "PAPER_PENDING" &&
        riskAssessment?.allowed && riskContext && (storedIdea.side === "BUY" || storedIdea.side === "SELL") &&
        typeof riskAssessment.volumeLots === "number") {
      // No lifetime/batch attempt cap. Keep the unresolved-submission guard so
      // an ambiguous broker response cannot create a duplicate position.
      const unresolved = await env.DB.prepare(
          "SELECT id, status FROM xau_demo_orders WHERE status IN ('SUBMITTING', 'PENDING', 'UNKNOWN', 'BLOCKED_PERMISSION') LIMIT 1"
        ).first<{ id: string; status: string }>();
        if (unresolved) {
          demoOrder = { status: "BLOCKED_UNRESOLVED_ORDER", blocking_order_status: unresolved.status };
        } else {
      const orderRowId = makeId();
      const idempotencyKey = "xau-" + id.replace(/[^A-Za-z0-9._~-]/g, "");
      const instrumentContext = riskContext.instrument as Record<string, unknown>;
      const volumeLots = riskAssessment.volumeLots;
      const requestRecord = {
          signal_id: id, side: storedIdea.side, volume_lots: volumeLots,
          entry_price: storedIdea.entryPrice, stop_loss_price: storedIdea.stopLossPrice,
          take_profit_price: storedIdea.takeProfitPrice, estimated_loss_usd: riskAssessment.estimatedLossUsd,
          live_tick_timestamp: riskContext.liveTickTimestamp
        };
        // Reserve by unique signal/idempotency key only. There is no total
        // attempt cap and no cap on already-confirmed open DEMO positions.
        const inserted = await env.DB.prepare(
          `INSERT OR IGNORE INTO xau_demo_orders
           (id, signal_id, idempotency_key, status, side, volume_lots, entry_price, stop_loss_price, take_profit_price, estimated_loss_usd, request_json)
           VALUES (?, ?, ?, 'SUBMITTING', ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          orderRowId, id, idempotencyKey, storedIdea.side, volumeLots,
          Number(storedIdea.entryPrice), Number(storedIdea.stopLossPrice), Number(storedIdea.takeProfitPrice),
          riskAssessment.estimatedLossUsd, JSON.stringify(requestRecord)
        ).run();
        if ((inserted.meta.changes ?? 0) > 0) {
          const result: DemoXauOrderResult = await submitDemoXauPosition(env, {
            signalId: id, side: storedIdea.side, volumeLots,
            stopLossPrice: Number(storedIdea.stopLossPrice), takeProfitPrice: Number(storedIdea.takeProfitPrice),
            pointDigits: Number(instrumentContext.point_digits), liveBid: Number(riskContext.bid), liveAsk: Number(riskContext.ask),
            liveTickTimestamp: String(riskContext.liveTickTimestamp), maxRiskUsd: riskAssessment.riskBudgetUsd
          });
          const dbStatus = result.status === "BLOCKED_PERMISSION" ? "BLOCKED_PERMISSION" :
            result.status === "PENDING" ? "PENDING" : result.status === "CONFIRMED" ? "CONFIRMED" :
            result.status === "FAILED" ? "FAILED" : result.status === "UNKNOWN" ? "UNKNOWN" : "REJECTED";
          await env.DB.prepare(
            "UPDATE xau_demo_orders SET operation_id = ?, status = ?, error_code = ?, error_message = ?, response_json = ?, entry_price = ?, stop_loss_price = ?, take_profit_price = ?, position_id = ?, estimated_loss_usd = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
          ).bind(
            result.operationId ?? null, dbStatus, result.errorCode ?? null,
            result.errorMessage ?? (result.status === "CONFIRMED" || result.status === "PENDING" ? null : result.status),
            JSON.stringify(result), result.entryPrice ?? Number(storedIdea.entryPrice),
            result.stopLossPrice ?? Number(storedIdea.stopLossPrice),
            result.takeProfitPrice ?? Number(storedIdea.takeProfitPrice), result.positionId ?? null,
            riskAssessment.estimatedLossUsd, orderRowId
          ).run();
          demoOrder = { ...result, database_status: dbStatus };
        } else {
          const existing = await env.DB.prepare("SELECT status, operation_id FROM xau_demo_orders WHERE signal_id = ? LIMIT 1").bind(id).first<{ status: string; operation_id: string | null }>();
          demoOrder = existing
            ? { status: existing.status, operation_id: existing.operation_id }
            : { status: "BLOCKED_DUPLICATE_OR_RESERVATION_CONFLICT" };
        }
        }
    }

    if (strategyId) {
      const strategyStatus = demoOrder?.status === "CONFIRMED" ? "DEMO_CONFIRMED" :
        demoOrder?.status === "PENDING" ? "DEMO_PENDING" :
        analysis.consensus && riskAssessment?.allowed ? "AI_APPROVED" : status;
      await env.DB.prepare("UPDATE xau_strategy_signal_log SET ai_signal_id = ?, demo_order_id = (SELECT id FROM xau_demo_orders WHERE signal_id = ? LIMIT 1), status = ? WHERE strategy_id = ? AND candle_time = ?")
        .bind(id, id, strategyStatus, strategyId, candleTime).run();
    }
    return json({
      signal_id: id,
      strategy_id: strategyKey,
      strategy_candidate: strategyCandidate ?? null,
      mode: allowDemoExecution && env.XAU_DEMO_TRADING_ENABLED === "true" ? "DEMO_AUTO" : "PAPER_ONLY",
      order_execution_enabled: allowDemoExecution && env.XAU_DEMO_TRADING_ENABLED === "true",
      consensus: analysis.consensus,
      signal: storedIdea,
      independent_review: analysis.review,
      risk_assessment: riskAssessment,
      demo_order: demoOrder,
      technical: analysis.technical,
      models: analysis.models,
      status
    }, 201);
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  // Exness exposes only a read-only, sanitized connection check. It does not
  // grant access to the Paperclip administration API.
  if (request.method === "GET" && url.pathname === "/api/trader/demo-readiness") {
    try {
    const cached = await env.CACHE.get("xau:demo-readiness");
    if (cached) return json(JSON.parse(cached));
    const response = await handleExnessDemoReadiness(env);
    const data = await response.json() as Record<string, unknown>;
    const safe = {
      ready_for_demo_order: data.ready_for_demo_order === true,
      account_mode: data.account_mode ?? null,
      currency: data.currency ?? null,
      open_positions: data.open_positions ?? null,
      instrument: data.instrument && typeof data.instrument === "object"
        ? { name: (data.instrument as Record<string, unknown>).name, trade_mode: (data.instrument as Record<string, unknown>).trade_mode }
        : null,
      trading_full_permission_verified: data.trading_full_permission_verified === true,
      live_tick_verified: data.live_tick_verified === true,
      live_tick_age_ms: data.live_tick_age_ms ?? null,
      live_tick_spread_price: data.live_tick_spread_price ?? null,
      blockers: Array.isArray(data.blockers) ? data.blockers : ["preflight_failed"]
    };
    await env.CACHE.put("xau:demo-readiness", JSON.stringify(safe), { expirationTtl: 60 });
    return json({ ...safe, upstream_http_status: response.status }, env.APP_ENV === "test" ? 200 : response.status);
    } catch (error) {
      const diagnostic = env.APP_ENV === "test" && error instanceof Error ? error.message.slice(0, 160) : undefined;
      return json({ ready_for_demo_order: false, blockers: ["preflight_internal_error"], ...(diagnostic ? { diagnostic } : {}) }, env.APP_ENV === "test" ? 200 : 500);
    }
  }

  if (url.pathname === "/api/exness/status") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    return handleExnessReadOnlyStatus(env);
  }

  if (request.method === "GET" && url.pathname === "/api/trader/ai-usage") {
    const now = new Date();
    const dayUtc = now.toISOString().slice(0, 10);
    const minuteUtc = now.toISOString().slice(0, 16);
    const resetAtUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    const workersUsage = await env.DB.prepare(
      "SELECT reserved_neurons, tracked_reserved_neurons, request_count, total_prompt_chars, max_prompt_chars FROM xau_ai_usage_daily WHERE day_utc = ?"
    ).bind(dayUtc).first<{ reserved_neurons: number; tracked_reserved_neurons: number; request_count: number; total_prompt_chars: number; max_prompt_chars: number }>();
    const groqUsage = await env.DB.prepare(
      "SELECT reserved_requests, reserved_tokens, provider_limit_requests, provider_remaining_requests, provider_limit_tokens, provider_remaining_tokens, provider_reset_requests, provider_reset_tokens, provider_rate_limit_observed_at FROM xau_groq_usage_daily WHERE day_utc = ?"
    ).bind(dayUtc).first<{
      reserved_requests: number; reserved_tokens: number;
      provider_limit_requests: number | null; provider_remaining_requests: number | null;
      provider_limit_tokens: number | null; provider_remaining_tokens: number | null;
      provider_reset_requests: string | null; provider_reset_tokens: string | null;
      provider_rate_limit_observed_at: string | null;
    }>();
    const groqMinute = await env.DB.prepare(
      "SELECT reserved_requests, reserved_tokens FROM xau_groq_usage_minute WHERE minute_utc = ?"
    ).bind(minuteUtc).first<{ reserved_requests: number; reserved_tokens: number }>();
    const neurons = Number(workersUsage?.reserved_neurons ?? 0);
    const aiCalls = Number(workersUsage?.request_count ?? 0);
    const trackedNeurons = Number(workersUsage?.tracked_reserved_neurons ?? 0);
    const avgNeurons = aiCalls > 0 ? trackedNeurons / aiCalls : null;
    const groqRequests = Number(groqUsage?.reserved_requests ?? 0);
    const groqTokens = Number(groqUsage?.reserved_tokens ?? 0);
    return json({
      day_utc: dayUtc,
      reset_at_utc: resetAtUtc,
      cloudflare_workers_ai: {
        model: "@cf/zai-org/glm-4.7-flash",
        free_account_allocation_neurons: 10000,
        paperclip_daily_ceiling_neurons: 8000,
        protected_account_reserve_neurons: 2000,
        reserved_neurons: neurons,
        tracked_reserved_neurons: trackedNeurons,
        historical_reservations_without_request_count_neurons: Math.max(0, neurons - trackedNeurons),
        remaining_paperclip_neurons: Math.max(0, 8000 - neurons),
        reserved_requests: aiCalls,
        average_reserved_neurons_per_request: avgNeurons,
        average_prompt_chars: aiCalls > 0 ? Number(workersUsage?.total_prompt_chars ?? 0) / aiCalls : null,
        max_prompt_chars: Number(workersUsage?.max_prompt_chars ?? 0),
        estimated_additional_requests_at_current_average: avgNeurons && avgNeurons > 0
          ? Math.floor(Math.max(0, 8000 - neurons) / avgNeurons) : null,
        estimated_additional_requests_worst_case: Math.floor(Math.max(0, 8000 - neurons) / 118),
        historical_request_count_unknown: aiCalls === 0 && neurons > 0
      },
      groq: {
        model: "openai/gpt-oss-20b",
        daily_request_ceiling: 80,
        daily_estimated_token_ceiling: 150000,
        minute_request_ceiling: 8,
        minute_estimated_token_ceiling: 6000,
        reserved_requests: groqRequests,
        remaining_daily_requests: Math.max(0, 80 - groqRequests),
        reserved_estimated_tokens: groqTokens,
        remaining_estimated_tokens: Math.max(0, 150000 - groqTokens),
        reserved_requests_this_minute: Number(groqMinute?.reserved_requests ?? 0),
        remaining_requests_this_minute: Math.max(0, 8 - Number(groqMinute?.reserved_requests ?? 0)),
        reserved_estimated_tokens_this_minute: Number(groqMinute?.reserved_tokens ?? 0),
        remaining_estimated_tokens_this_minute: Math.max(0, 6000 - Number(groqMinute?.reserved_tokens ?? 0)),
        historical_usage_before_tracking_unknown: groqUsage === null,
        provider_reported_limits: groqUsage?.provider_rate_limit_observed_at ? {
          observed_at: groqUsage.provider_rate_limit_observed_at,
          limit_requests: groqUsage.provider_limit_requests,
          remaining_requests: groqUsage.provider_remaining_requests,
          limit_tokens: groqUsage.provider_limit_tokens,
          remaining_tokens: groqUsage.provider_remaining_tokens,
          reset_requests: groqUsage.provider_reset_requests,
          reset_tokens: groqUsage.provider_reset_tokens
        } : null
      },
      accounting: "conservative_reservations_not_provider_billing"
    });
  }

  if (request.method === "GET" && url.pathname === "/api/trader/status") {
    const total = await env.DB.prepare("SELECT COUNT(*) AS total FROM xau_ai_signals").first<{ total: number }>();
    const approved = await env.DB.prepare("SELECT COUNT(*) AS total FROM xau_ai_signals WHERE consensus = 1").first<{ total: number }>();
    const latest = await env.DB.prepare("SELECT created_at, candle_time, side, confidence, status FROM xau_ai_signals ORDER BY created_at DESC LIMIT 1").first<{ created_at: string; candle_time: string; side: string; confidence: number; status: string }>();
    const lastCycle = await env.CACHE.get("xau:paper:last-cycle");
    const demoOrdersTotal = await env.DB.prepare("SELECT COUNT(*) AS total FROM xau_demo_orders").first<{ total: number }>();
    const latestDemoOrder = await env.DB.prepare(
      "SELECT created_at, status, side, volume_lots, entry_price, stop_loss_price, take_profit_price, operation_id, error_code, error_message FROM xau_demo_orders ORDER BY created_at DESC LIMIT 1"
    ).first();
    const unresolvedDemoOrders = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM xau_demo_orders WHERE status IN ('SUBMITTING', 'PENDING', 'UNKNOWN', 'BLOCKED_PERMISSION')"
    ).first<{ total: number }>();
    const demoEnabled = env.XAU_DEMO_TRADING_ENABLED === "true";
    return json({
      mode: demoEnabled ? "DEMO_AUTO" : "PAPER_ONLY",
      scheduler: "every_5_minutes",
      order_execution_enabled: demoEnabled,
      signals_total: total?.total ?? 0,
      consensus_signals: approved?.total ?? 0,
      latest_signal: latest ?? null,
      demo_orders_total: demoOrdersTotal?.total ?? 0,
      unresolved_demo_orders: unresolvedDemoOrders?.total ?? 0,
      latest_demo_order: latestDemoOrder ?? null,
      last_cycle: lastCycle ? JSON.parse(lastCycle) : null
    });
  }

  if (request.method === "GET" && url.pathname === "/api/trader/strategies") {
    const result = await env.DB.prepare(
      "SELECT st.strategy_id, st.enabled, COUNT(log.id) AS evaluated_candles, SUM(CASE WHEN log.status != 'NO_SETUP' THEN 1 ELSE 0 END) AS candidates, SUM(CASE WHEN log.status IN ('AI_APPROVED', 'DEMO_PENDING', 'DEMO_CONFIRMED') THEN 1 ELSE 0 END) AS ai_approved, SUM(CASE WHEN orders.status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmed_orders, SUM(CASE WHEN orders.status = 'PENDING' THEN 1 ELSE 0 END) AS pending_orders, SUM(CASE WHEN log.closed_at IS NOT NULL THEN 1 ELSE 0 END) AS closed_trades, AVG(log.outcome_r) AS average_r, SUM(log.net_pnl_usd) AS net_pnl_usd FROM xau_strategy_state st LEFT JOIN xau_strategy_signal_log log ON log.strategy_id = st.strategy_id LEFT JOIN xau_demo_orders orders ON orders.id = log.demo_order_id GROUP BY st.strategy_id, st.enabled ORDER BY st.strategy_id"
    ).all();
    return json({ strategies: result.results ?? [] });
  }

  if (request.method === "PATCH" && url.pathname.startsWith("/api/trader/strategies/")) {
    const strategyId = url.pathname.slice("/api/trader/strategies/".length);
    if (!getXauStrategyIds().includes(strategyId as XauStrategyId)) return json({ error: "unknown_strategy" }, 404);
    const body = await readJson(request);
    if (typeof body?.enabled !== "boolean") return json({ error: "enabled_boolean_required" }, 400);
    const result = await env.DB.prepare(
      "UPDATE xau_strategy_state SET enabled = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE strategy_id = ?"
    ).bind(body.enabled ? 1 : 0, strategyId).run();
    if ((result.meta.changes ?? 0) !== 1) return json({ error: "strategy_state_not_found" }, 404);
    return json({ strategy_id: strategyId, enabled: body.enabled });
  }

  if (!isAuthorized(request, env)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/api/trader/demo-orders") {
    const result = await env.DB.prepare(
      "SELECT id, signal_id, operation_id, status, side, volume_lots, entry_price, stop_loss_price, take_profit_price, error_code, error_message, created_at, updated_at FROM xau_demo_orders ORDER BY created_at DESC LIMIT 50"
    ).all();
    return json({ demo_orders: result.results ?? [] });
  }

  if (request.method === "GET" && url.pathname === "/api/trader/signals") {
    const result = await env.DB.prepare(
      "SELECT id, instrument, timeframe, candle_time, created_at, side, confidence, entry_price, stop_loss_price, take_profit_price, consensus, status, outcome_json FROM xau_ai_signals ORDER BY created_at DESC LIMIT 100"
    ).all();
    const total = await env.DB.prepare("SELECT COUNT(*) AS total FROM xau_ai_signals").first<{ total: number }>();
    return json({ mode: env.XAU_DEMO_TRADING_ENABLED === "true" ? "DEMO_AUTO" : "PAPER_ONLY", total: total?.total ?? 0, signals: result.results ?? [] });
  }

  if (request.method === "GET" && url.pathname === "/api/trader/market-data") {
    return handleExnessMarketCandles(env, url);
  }
  if (url.pathname === "/api/trader/market-data") {
    return json({ error: "method_not_allowed" }, 405);
  }


  if (request.method === "POST" && url.pathname === "/api/trader/analyze") {
    return handleXauAnalysis(env);
  }

  if (request.method === "GET" && url.pathname === "/api/hermes/preflight") {
    return checkHermesSafety(env);
  }

  if (url.pathname === "/api/exness/status") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    return handleExnessReadOnlyStatus(env);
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
    return json({ task: { id, organization_id: organizationId, title, description, priority, status: "queued" } }, 201);
  }

  if (request.method === "GET" && url.pathname === "/api/queue") {
    const result = await env.DB.prepare(
      "SELECT id, organization_id, title, description, priority, created_at FROM tasks WHERE status = 'queued' AND assigned_agent_id IS NULL ORDER BY priority ASC, created_at ASC LIMIT 100"
    ).all();
    return json({ queue: result.results ?? [] });
  }

  const assignMatch = url.pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/assign$/i);
  if (request.method === "POST" && assignMatch) {
    const body = await readJson(request);
    const agentId = typeof body?.agent_id === "string" ? body.agent_id.trim() : "";
    if (!agentId) return json({ error: "invalid_agent_id" }, 400);

    const task = await env.DB.prepare(
      "SELECT id, organization_id, status, assigned_agent_id, task_depth FROM tasks WHERE id = ?"
    ).bind(assignMatch[1]).first<{ id: string; organization_id: string; status: string; assigned_agent_id: string | null; task_depth: number }>();
    if (!task) return json({ error: "task_not_found" }, 404);
    if (task.status !== "queued" || task.assigned_agent_id) {
      return json({ error: "task_not_assignable" }, 409);
    }
    if (task.task_depth === 0 && (await checkHermesSafety(env)).status !== 200) {
      return json({ error: "coordinator_not_ready", reason: "hermes_preflight_failed" }, 503);
    }

    const claimToken = makeId();
    const assignment = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET status = 'working', claim_token = ? WHERE id = ? AND organization_id = ? AND status = 'idle' AND claim_token IS NULL AND role = ? AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL)"
      ).bind(claimToken, agentId, task.organization_id, task.task_depth === 0 ? "coordinator" : "worker", agentId, task.id),
      env.DB.prepare(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND status = 'working' AND claim_token = ?) AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running' AND id != ?)"
      ).bind(agentId, task.id, agentId, claimToken, agentId, task.id),
      env.DB.prepare(
        "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, id, 'assigned', ? FROM tasks WHERE id = ? AND status = 'running' AND assigned_agent_id = ? AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND claim_token = ?)"
      ).bind(makeId(), "Задача назначена агенту " + agentId, task.id, agentId, agentId, claimToken),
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
          "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE (parent_task_id = ? OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id = ?)) AND status IN ('queued', 'running') AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status IN ('queued', 'running'))"
        ).bind(task.id, task.id, task.id),
        env.DB.prepare(
          "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status IN ('queued', 'running')"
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
        "UPDATE tasks SET status = ?, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND NOT EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('succeeded', 'failed', 'cancelled'))"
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
}

interface CoordinatorTaskRow extends CoordinatorTaskInput {
  organization_id: string;
  assigned_agent_id: string;
}

async function releaseCoordinatorRun(env: Env, runId: string, owner: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ?"
  ).bind(runId, owner).run();
}

async function failCoordinatorTask(env: Env, task: CoordinatorTaskRow, run: CoordinatorRunRow, owner: string, reason: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'failed', last_error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status IN ('submitting', 'running')"
    ).bind(reason.slice(0, 1000), run.id, owner),
    env.DB.prepare(
      "UPDATE tasks SET status = 'failed', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'failed' AND lease_owner = ?)"
    ).bind(task.id, task.attempts, run.id, owner),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE assigned_agent_id = ? AND status = 'running')"
    ).bind(task.assigned_agent_id, task.assigned_agent_id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) SELECT ?, ?, 'failed', ? WHERE EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'failed' AND lease_owner = ?)"
    ).bind(makeId(), task.id, "Hermes coordinator остановил задачу: " + reason.slice(0, 500), run.id, owner),
    env.DB.prepare(
      "UPDATE coordinator_runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'failed' AND lease_owner = ?"
    ).bind(run.id, owner)
  ]);
}

async function finishCoordinatorRun(
  env: Env,
  task: CoordinatorTaskRow,
  run: CoordinatorRunRow,
  owner: string,
  summary: string,
  outcome: "succeeded" | "failed"
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE coordinator_runs SET status = 'completed', output_text = ?, result_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'running'"
    ).bind(summary, JSON.stringify({ summary, outcome }), run.id, owner),
    env.DB.prepare(
      "UPDATE tasks SET status = ?, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ? AND EXISTS (SELECT 1 FROM coordinator_runs WHERE id = ? AND status = 'completed' AND lease_owner = ?)"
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

async function stopCoordinatorForDailyLimit(env: Env, task: CoordinatorTaskRow): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE tasks SET status = 'failed', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running' AND attempts = ?"
    ).bind(task.id, task.attempts),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle', claim_token = NULL WHERE id = ? AND status = 'working'"
    ).bind(task.assigned_agent_id),
    env.DB.prepare(
      "INSERT OR IGNORE INTO task_events (id, task_id, event_type, message) VALUES (?, ?, 'failed', 'Достигнут дневной лимит Hermes: 20 запусков UTC')"
    ).bind(makeId(), task.id)
  ]);
}

async function processHermesCoordinator(env: Env): Promise<boolean> {
  if (!env.HERMES_API_URL || !env.HERMES_API_KEY) return false;

  const candidates = await env.DB.prepare(
    "SELECT t.id, t.organization_id, t.title, t.description, t.priority, t.attempts, t.assigned_agent_id FROM tasks t JOIN agents a ON a.id = t.assigned_agent_id WHERE t.status = 'running' AND t.task_depth = 0 AND t.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND a.role = 'coordinator' ORDER BY t.updated_at ASC LIMIT 10"
  ).all<CoordinatorTaskRow>();
  const tasks = candidates.results ?? [];
  if (tasks.length === 0) return false;

  const preflight = await checkHermesSafety(env);
  if (!preflight.ok) return false;

  for (const task of tasks) {
    const planRun = await env.DB.prepare(
      "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'plan'"
    ).bind(task.id, task.attempts).first<CoordinatorRunRow>();

    let phase: "plan" | "summary" = "plan";
    if (planRun?.status === "failed" || planRun?.status === "cancelled") continue;
    if (planRun?.status === "completed") {
      const childState = await env.DB.prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN status NOT IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS pending FROM tasks WHERE parent_task_id = ?"
      ).bind(task.id).first<{ total: number; pending: number | null }>();
      if ((childState?.pending ?? 0) > 0) continue;
      const summaryRun = await env.DB.prepare(
        "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'summary'"
      ).bind(task.id, task.attempts).first<CoordinatorRunRow>();
      if (summaryRun?.status === "completed") continue;
      if (summaryRun?.status === "failed" || summaryRun?.status === "cancelled") continue;
      phase = "summary";
    }

    let run = phase === "plan" ? planRun : await env.DB.prepare(
      "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = 'summary'"
    ).bind(task.id, task.attempts).first<CoordinatorRunRow>();

    if (!run) {
      const id = makeId();
      const requestKey = await makeHermesIdempotencyKey(task.id, task.attempts, phase);
      // The quota check and row insertion are one SQLite write statement.
      // This prevents concurrent Cron invocations from reserving more than 20
      // new Hermes runs in the same UTC day.
      await env.DB.prepare(
        "INSERT INTO coordinator_runs (id, task_id, task_attempt, phase, request_key, status) SELECT ?, ?, ?, ?, ?, 'submitting' WHERE (SELECT COUNT(*) FROM coordinator_runs WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z', 'now')) < 20 ON CONFLICT(task_id, task_attempt, phase) DO NOTHING"
      ).bind(id, task.id, task.attempts, phase, requestKey).run();
      run = await env.DB.prepare(
        "SELECT id, task_id, task_attempt, phase, request_key, hermes_run_id, status, output_text FROM coordinator_runs WHERE task_id = ? AND task_attempt = ? AND phase = ?"
      ).bind(task.id, task.attempts, phase).first<CoordinatorRunRow>();
      if (!run) {
        await stopCoordinatorForDailyLimit(env, task);
        return true;
      }
    }
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") continue;

    const owner = makeId();
    const claimed = await env.DB.prepare(
      "UPDATE coordinator_runs SET lease_owner = ?, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+45 seconds'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status IN ('submitting', 'running') AND (lease_expires_at IS NULL OR lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AND EXISTS (SELECT 1 FROM tasks WHERE id = coordinator_runs.task_id AND status = 'running' AND attempts = coordinator_runs.task_attempt AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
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
        "UPDATE coordinator_runs SET hermes_run_id = ?, status = 'running', lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'submitting'"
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
      await failCoordinatorTask(env, task, run, owner, "hermes_run_" + remoteRun.status + (remoteRun.error ? ": " + remoteRun.error : ""));
      return true;
    }

    if (phase === "plan") {
      const plan = parseCoordinatorPlan(remoteRun.output);
      if (!plan) {
        await failCoordinatorTask(env, task, run, owner, "hermes_plan_invalid_json_or_schema");
        return true;
      }
      const statements: D1PreparedStatement[] = [];
      for (let index = 0; index < plan.subtasks.length; index += 1) {
        const child = plan.subtasks[index];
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
        "UPDATE coordinator_runs SET status = 'completed', output_text = ?, result_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND lease_owner = ? AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'running'"
      ).bind(remoteRun.output.slice(0, 20000), JSON.stringify(plan), run.id, owner));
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
      await failCoordinatorTask(env, task, run, owner, "hermes_summary_invalid_json_or_schema");
      return true;
    }
    const childState = await env.DB.prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'succeeded' THEN 1 ELSE 0 END) AS unsuccessful FROM tasks WHERE parent_task_id = ?"
    ).bind(task.id).first<{ total: number; unsuccessful: number | null }>();
    const outcome = (childState?.unsuccessful ?? 0) === 0 ? "succeeded" : "failed";
    await finishCoordinatorRun(env, task, run, owner, summary.summary, outcome);
    return true;
  }
  return false;
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Keep XAUUSD analysis independent of Hermes latency. A slow coordinator
    // must not delay or skip the five-minute market-analysis cycle.
    if (new Date(_controller.scheduledTime).getUTCMinutes() % 5 === 0) {
      ctx.waitUntil((async () => {
        try {
          await reconcilePendingDemoOrders(env);
          let outcomeReconciliation: Record<string, unknown> = { status: "deferred" };
          try {
            outcomeReconciliation = { status: "ok", ...(await reconcileClosedStrategyTrades(env)) };
          } catch (error) {
            outcomeReconciliation = {
              status: "deferred",
              reason: error instanceof Error ? error.message.slice(0, 120) : "outcome_reconciliation_failed"
            };
          }
          const strategyResults: Array<Record<string, unknown>> = [];
          const strategyOrder = rotateXauStrategyIds(Math.floor(Date.now() / 300_000));
          for (const strategyId of strategyOrder) {
            try {
              const response = await handleXauAnalysis(env, true, strategyId);
              const result = await response.json().catch(() => ({})) as Record<string, unknown>;
              strategyResults.push({ strategy_id: strategyId, http_status: response.status, ...result });
            } catch (error) {
              strategyResults.push({ strategy_id: strategyId, http_status: 500,
                reason: error instanceof Error ? error.message.slice(0, 120) : "strategy_cycle_failed" });
            }
          }
          await env.CACHE.put("xau:paper:last-cycle", JSON.stringify({
            checked_at: new Date().toISOString(),
            http_status: strategyResults.every(item => Number(item.http_status) < 500) ? 200 : 207,
            strategies: strategyResults,
            outcome_reconciliation: outcomeReconciliation
          }), { expirationTtl: 86400 });
        } catch (error) {
          await env.CACHE.put("xau:paper:last-cycle", JSON.stringify({
            checked_at: new Date().toISOString(),
            http_status: 500,
            reason: error instanceof Error ? error.message.slice(0, 120) : "unknown_error"
          }), { expirationTtl: 86400 });
        }
      })());
    }

    ctx.waitUntil((async () => {
      try {
        await processHermesCoordinator(env);
      } catch {
        // A failed coordinator tick must not prevent queue recovery and dispatch.
      }
      await dispatchQueuedTasks(env);
    })());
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
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch {
        return json({ error: "internal_error" }, 500);
      }
    }
    return secureResponse(await env.ASSETS.fetch(request));
  }
};