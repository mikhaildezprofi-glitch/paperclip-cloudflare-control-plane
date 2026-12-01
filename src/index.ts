export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  ASSETS: Fetcher;
  HUB_ADMIN_TOKEN: string;
  APP_ENV?: string;
  HERMES_API_URL?: string;
  HERMES_API_KEY?: string;
}

type JsonRecord = Record<string, unknown>;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  const token = env.HUB_ADMIN_TOKEN;
  return Boolean(token) && (request.headers.get("authorization") ?? "") === `Bearer ${token}`;
}

function makeId(): string {
  return crypto.randomUUID();
}

async function readJson(request: Request): Promise<JsonRecord | null> {
  try {
    const value: unknown = await request.json();
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as JsonRecord
      : null;
  } catch {
    return null;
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
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE assigned_agent_id = ? AND status = 'running'"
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
        "UPDATE tasks SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes') WHERE assigned_agent_id = ? AND status = 'running'"
      ).bind(agent.id)
    ]);
    const task = await env.DB.prepare(
      "SELECT id, title, description, priority, attempts, max_attempts, lease_expires_at, created_at FROM tasks WHERE assigned_agent_id = ? AND status = 'running' ORDER BY updated_at ASC LIMIT 1"
    ).bind(agent.id).first();
    return json({ task: task ?? null });
  }

  if (request.method === "POST" && url.pathname === "/agent/tasks") {
    if (agent.role !== "coordinator") return json({ error: "coordinator_role_required" }, 403);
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
      "SELECT id, organization_id, task_depth FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running'"
    ).bind(parentId, agent.id).first<{ id: string; organization_id: string; task_depth: number }>();
    if (!parent) return json({ error: "active_parent_task_not_found" }, 404);
    if (parent.task_depth >= 2) return json({ error: "maximum_delegation_depth_reached" }, 409);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ?"
    ).bind(parent.id).first<{ total: number }>();
    if ((count?.total ?? 0) >= 10) return json({ error: "subtask_limit_reached" }, 409);

    const id = makeId();
    const created = await env.DB.prepare(
      "INSERT INTO tasks (id, organization_id, title, description, priority, parent_task_id, task_depth) SELECT ?, organization_id, ?, ?, ?, id, task_depth + 1 FROM tasks WHERE id = ? AND assigned_agent_id = ? AND status = 'running' AND task_depth < 2 AND (SELECT COUNT(*) FROM tasks AS child WHERE child.parent_task_id = tasks.id) < 10"
    ).bind(id, title, description, priority, parent.id, agent.id).run();
    if ((created.meta?.changes ?? 0) !== 1) return json({ error: "subtask_limit_or_parent_state_conflict" }, 409);
    await env.DB.prepare(
      "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
    ).bind(makeId(), id, "created", "Подзадача создана координатором").run();
    return json({ task: { id, parent_task_id: parent.id, title, description, priority, status: "queued" } }, 201);
  }

  const childrenMatch = url.pathname.match(/^\/agent\/tasks\/([0-9a-f-]{36})\/children$/i);
  if (request.method === "GET" && childrenMatch) {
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

    const children = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE parent_task_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')"
    ).bind(task.id).first<{ total: number }>();
    if ((children?.total ?? 0) > 0) return json({ error: "child_tasks_pending" }, 409);

    const completion = await env.DB.prepare(
      "UPDATE tasks SET status = ?, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND assigned_agent_id = ? AND status = 'running'"
    ).bind(outcome, task.id, agent.id).run();
    if ((completion.meta?.changes ?? 0) !== 1) return json({ error: "task_completion_conflict" }, 409);

    await env.DB.batch([
      env.DB.prepare(
        "UPDATE agents SET status = 'idle', last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'working'"
      ).bind(agent.id),
      env.DB.prepare(
        "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
      ).bind(makeId(), task.id, outcome, summary || ("Агент завершил задачу: " + outcome))
    ]);
    return json({ completed: true, task_id: task.id, status: outcome });
  }

  return json({ error: "not_found" }, 404);
}

async function dispatchQueuedTasks(env: Env): Promise<number> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) OR parent_task_id IN (SELECT id FROM tasks WHERE parent_task_id IN (SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'queued', assigned_agent_id = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts < max_attempts"
    ),
    env.DB.prepare(
      "UPDATE tasks SET status = 'failed', lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND attempts >= max_attempts"
    ),
    env.DB.prepare(
      "UPDATE agents SET status = 'idle' WHERE status = 'working' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.assigned_agent_id = agents.id AND tasks.status = 'running')"
    )
  ]);

  const queued = await env.DB.prepare(
    "SELECT id, organization_id, task_depth FROM tasks WHERE status = 'queued' AND assigned_agent_id IS NULL ORDER BY priority ASC, created_at ASC LIMIT 10"
  ).all<{ id: string; organization_id: string; task_depth: number }>();

  let assigned = 0;
  for (const task of queued.results ?? []) {
    const agent = await env.DB.prepare(
      "SELECT id FROM agents WHERE organization_id = ? AND status = 'idle' AND role = ? ORDER BY created_at ASC LIMIT 1"
    ).bind(task.organization_id, task.task_depth === 0 ? "coordinator" : "worker").first<{ id: string }>();
    if (!agent) continue;

    const claim = await env.DB.prepare(
      "UPDATE agents SET status = 'working' WHERE id = ? AND status = 'idle'"
    ).bind(agent.id).run();
    if ((claim.meta?.changes ?? 0) !== 1) continue;

    const update = await env.DB.prepare(
      "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL"
    ).bind(agent.id, task.id).run();
    if ((update.meta?.changes ?? 0) !== 1) {
      await env.DB.prepare(
        "UPDATE agents SET status = 'idle' WHERE id = ? AND status = 'working'"
      ).bind(agent.id).run();
      continue;
    }

    await env.DB.prepare(
      "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
    ).bind(makeId(), task.id, "assigned", "Планировщик назначил задачу агенту " + agent.id).run();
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
    const toolsets = Array.isArray(toolsetsPayload)
      ? toolsetsPayload
      : toolsetsPayload !== null && typeof toolsetsPayload === "object" && Array.isArray((toolsetsPayload as JsonRecord).toolsets)
        ? (toolsetsPayload as { toolsets: unknown[] }).toolsets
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

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (!isAuthorized(request, env)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/api/hermes/preflight") {
    return checkHermesSafety(env);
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
      "SELECT id, organization_id, title, description, status, priority, assigned_agent_id, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 100"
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
          "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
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

    const claim = await env.DB.prepare(
      "UPDATE agents SET status = 'working' WHERE id = ? AND organization_id = ? AND status = 'idle' AND role = ?"
    ).bind(agentId, task.organization_id, task.task_depth === 0 ? "coordinator" : "worker").run();
    if ((claim.meta?.changes ?? 0) !== 1) {
      return json({ error: "agent_not_available_for_organization" }, 409);
    }

    const update = await env.DB.prepare(
      "UPDATE tasks SET assigned_agent_id = ?, status = 'running', attempts = attempts + 1, lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'queued' AND assigned_agent_id IS NULL"
    ).bind(agentId, task.id).run();
    if ((update.meta?.changes ?? 0) !== 1) {
      await env.DB.prepare("UPDATE agents SET status = 'idle' WHERE id = ? AND status = 'working'").bind(agentId).run();
      return json({ error: "task_assignment_conflict" }, 409);
    }

    await env.DB.prepare(
      "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
    ).bind(makeId(), task.id, "assigned", "Задача назначена агенту " + agentId).run();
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
      "SELECT id, assigned_agent_id FROM tasks WHERE id = ? AND status = 'running'"
    ).bind(finishMatch[1]).first<{ id: string; assigned_agent_id: string | null }>();
    if (!task) return json({ error: "running_task_not_found" }, 404);

    const update = await env.DB.prepare(
      "UPDATE tasks SET status = ?, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'running'"
    ).bind(outcome, task.id).run();
    if ((update.meta?.changes ?? 0) !== 1) return json({ error: "task_finish_conflict" }, 409);

    if (task.assigned_agent_id) {
      await env.DB.prepare(
        "UPDATE agents SET status = 'idle' WHERE id = ? AND status = 'working'"
      ).bind(task.assigned_agent_id).run();
    }
    await env.DB.prepare(
      "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
    ).bind(makeId(), task.id, outcome, "Задача завершена: " + outcome).run();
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

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(dispatchQueuedTasks(env));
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
    return env.ASSETS.fetch(request);
  }
};