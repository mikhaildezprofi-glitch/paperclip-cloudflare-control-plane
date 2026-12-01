export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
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
  if (!token) return false;
  return (request.headers.get("authorization") ?? "") === `Bearer ${token}`;
}

function makeId(): string {
  return crypto.randomUUID();
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (!isAuthorized(request, env)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/api/organizations") {
    const result = await env.DB.prepare(
      "SELECT id, name, created_at FROM organizations ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ organizations: result.results ?? [] });
  }

  if (request.method === "GET" && url.pathname === "/api/agents") {
    const result = await env.DB.prepare(
      "SELECT id, organization_id, name, role, provider, status, created_at FROM agents ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ agents: result.results ?? [] });
  }

  if (request.method === "GET" && url.pathname === "/api/tasks") {
    const result = await env.DB.prepare(
      "SELECT id, organization_id, title, description, status, priority, assigned_agent_id, created_at, updated_at FROM tasks ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ tasks: result.results ?? [] });
  }

  if (request.method === "POST" && url.pathname === "/api/tasks") {
    let body: JsonRecord;
    try {
      body = await request.json() as JsonRecord;
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    const organizationId = typeof body.organization_id === "string" ? body.organization_id.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = typeof body.description === "string" ? body.description : "";
    const priority = Number.isInteger(body.priority) ? Number(body.priority) : 3;

    if (!organizationId || !title || title.length > 200 || description.length > 10000) {
      return json({ error: "invalid_task_input" }, 400);
    }
    if (priority < 1 || priority > 5) return json({ error: "invalid_priority" }, 400);

    const id = makeId();
    try {
      await env.DB.prepare(
        "INSERT INTO tasks (id, organization_id, title, description, priority) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, organizationId, title, description, priority).run();
      await env.DB.prepare(
        "INSERT INTO task_events (id, task_id, event_type, message) VALUES (?, ?, ?, ?)"
      ).bind(makeId(), id, "created", "Задача создана").run();
    } catch {
      return json({ error: "task_creation_failed" }, 400);
    }
    return json({ task: { id, organization_id: organizationId, title, description, priority, status: "queued" } }, 201);
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", service: "paperclip-cloudflare-control-plane", environment: env.APP_ENV ?? "unknown" });
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch {
        return json({ error: "internal_error" }, 500);
      }
    }
    return json({ error: "not_found" }, 404);
  }
};