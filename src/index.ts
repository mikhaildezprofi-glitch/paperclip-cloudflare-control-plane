export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  ASSETS: Fetcher;
  HUB_ADMIN_TOKEN: string;
  APP_ENV?: string;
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

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (!isAuthorized(request, env)) return json({ error: "unauthorized" }, 401);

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
    const role = typeof body?.role === "string" ? body.role.trim().slice(0, 60) : "worker";
    const provider = typeof body?.provider === "string" ? body.provider.trim().slice(0, 40) : "external";
    if (!organizationId || !name || name.length > 120) return json({ error: "invalid_agent_input" }, 400);
    const id = makeId();
    try {
      await env.DB.prepare(
        "INSERT INTO agents (id, organization_id, name, role, provider) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, organizationId, name, role || "worker", provider || "external").run();
    } catch {
      return json({ error: "agent_creation_failed" }, 400);
    }
    return json({ agent: { id, organization_id: organizationId, name, role, provider, status: "idle" } }, 201);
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

  if (request.method === "GET" && url.pathname === "/api/events") {
    const result = await env.DB.prepare(
      "SELECT e.id, e.task_id, e.event_type, e.message, e.created_at, t.title AS task_title FROM task_events e JOIN tasks t ON t.id = e.task_id ORDER BY e.created_at DESC LIMIT 100"
    ).all();
    return json({ events: result.results ?? [] });
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok", service: "paperclip-cloudflare-control-plane", environment: env.APP_ENV ?? "unknown" });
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