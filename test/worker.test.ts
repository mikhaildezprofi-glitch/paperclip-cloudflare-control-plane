import { describe, expect, it } from "vitest";
import worker from "../src/index";

const env = {
  HUB_ADMIN_TOKEN: "test-secret",
  APP_ENV: "test",
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  ASSETS: { fetch: async () => new Response("dashboard") } as unknown as Fetcher
};

describe("Worker routes", () => {
  it("returns health without authentication", async () => {
    const response = await worker.fetch(new Request("https://example.test/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", environment: "test" });
  });

  it("protects API routes", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/tasks"), env);
    expect(response.status).toBe(401);
  });

  it("rejects unknown API routes even with a token", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/missing", {
      headers: { authorization: "Bearer test-secret" }
    }), env);
    expect(response.status).toBe(404);
  });

  it("does not expose unknown API routes to unauthenticated callers", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/tasks/not-a-uuid/finish", {
      method: "POST",
      body: JSON.stringify({ status: "succeeded" })
    }), env);
    expect(response.status).toBe(401);
  });

  it("protects the agent protocol with a separate agent credential", async () => {
    const response = await worker.fetch(new Request("https://example.test/agent/task"), env);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "agent_unauthorized" });
  });

  it("does not accept the administrator token as an agent credential", async () => {
    const response = await worker.fetch(new Request("https://example.test/agent/task", {
      headers: { authorization: "Bearer test-secret" }
    }), env);
    expect(response.status).toBe(401);
  });

  it("rejects malformed agent credentials without touching the database", async () => {
    const response = await worker.fetch(new Request("https://example.test/agent/heartbeat", {
      method: "POST",
      headers: { authorization: "Bearer not-a-valid-agent-token" }
    }), env);
    expect(response.status).toBe(401);
  });


  it("fails closed when Hermes API credentials are not configured", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
      headers: { authorization: "Bearer test-secret" }
    }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, configured: false });
  });

  it("rejects a non-HTTPS Hermes endpoint before making a request", async () => {
    const configuredEnv = { ...env, HERMES_API_URL: "http://hermes.example", HERMES_API_KEY: "hermes-secret" };
    const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
      headers: { authorization: "Bearer test-secret" }
    }), configuredEnv);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "hermes_api_url_must_be_https_without_credentials_or_query" });
  });

  it("blocks Hermes preflight when any toolset remains enabled", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/capabilities")) return Response.json({ platform: "hermes-agent", model: "hermes-agent", auth: { required: true }, features: { responses_api: true } });
      return Response.json([{ name: "terminal", enabled: true }, { name: "memory", enabled: false }]);
    };
    try {
      const configuredEnv = { ...env, HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-secret" };
      const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
        headers: { authorization: "Bearer test-secret" }
      }), configuredEnv);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ready: false, reason: "hermes_toolsets_must_be_disabled_for_coordinator", forbidden_toolsets: ["terminal"] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed when Hermes reports an unknown enabled toolset", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/capabilities")) {
        return Response.json({ platform: "hermes-agent", model: "hermes-agent", auth: { required: true }, features: { responses_api: true } });
      }
      return Response.json([{ name: "future_powerful_tool", enabled: true }, { name: "memory", enabled: false }]);
    };
    try {
      const configuredEnv = { ...env, HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-secret" };
      const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
        headers: { authorization: "Bearer test-secret" }
      }), configuredEnv);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ready: false,
        reason: "hermes_toolsets_must_be_disabled_for_coordinator",
        forbidden_toolsets: ["future_powerful_tool"]
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts Hermes preflight only when all toolsets are disabled and sends bearer auth to read-only endpoints", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string; authorization: string | null }> = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization")
      });
      if (url.endsWith("/v1/capabilities")) return Response.json({ platform: "hermes-agent", model: "hermes-agent", auth: { required: true }, features: { responses_api: true } });
      return Response.json([{ name: "terminal", enabled: false }, { name: "memory", enabled: true }]);
    };
    try {
      const configuredEnv = { ...env, HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-secret" };
      const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
        headers: { authorization: "Bearer test-secret" }
      }), configuredEnv);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ready: true, enabled_toolsets: ["memory"] });
      expect(requests).toEqual([
        { url: "https://hermes.example/v1/capabilities", method: "GET", authorization: "Bearer hermes-secret" },
        { url: "https://hermes.example/v1/toolsets", method: "GET", authorization: "Bearer hermes-secret" }
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts the Hermes API Server list envelope with memory as the only enabled toolset", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/capabilities")) {
        return Response.json({
          platform: "hermes-agent",
          model: "hermes-agent",
          auth: { required: true },
          features: { responses_api: true }
        });
      }
      return Response.json({
        object: "list",
        platform: "api_server",
        data: [
          { name: "web", enabled: false, configured: true, tools: ["web_search"] },
          { name: "terminal", enabled: false, configured: true, tools: ["terminal"] },
          { name: "memory", enabled: true, configured: true, tools: ["memory"] }
        ]
      });
    };
    try {
      const configuredEnv = { ...env, HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-secret" };
      const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
        headers: { authorization: "Bearer test-secret" }
      }), configuredEnv);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ready: true,
        platform: "hermes-agent",
        enabled_toolsets: ["memory"]
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed for an unknown enabled toolset in the Hermes API Server list envelope", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/v1/capabilities")) {
        return Response.json({
          platform: "hermes-agent",
          model: "hermes-agent",
          auth: { required: true },
          features: { responses_api: true }
        });
      }
      return Response.json({
        object: "list",
        platform: "api_server",
        data: [
          { name: "memory", enabled: true },
          { name: "future_powerful_tool", enabled: true }
        ]
      });
    };
    try {
      const configuredEnv = { ...env, HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-secret" };
      const response = await worker.fetch(new Request("https://example.test/api/hermes/preflight", {
        headers: { authorization: "Bearer test-secret" }
      }), configuredEnv);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ready: false,
        reason: "hermes_toolsets_must_be_disabled_for_coordinator",
        forbidden_toolsets: ["future_powerful_tool"]
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("requires the dedicated assistant token for MCP requests", async () => {
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    }), { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "mcp_unauthorized" });
  });

  it("fails closed with service unavailable when the MCP token is not configured", async () => {
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "mcp_unauthorized" });
  });

  it("completes the MCP initialize and ping handshake", async () => {
    const configuredEnv = { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" };
    const initialize = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer mcp-test-secret",
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "paperclip-contract-test", version: "1.0.0" }
        }
      })
    }), configuredEnv);
    expect(initialize.status).toBe(200);
    expect(await initialize.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 10,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "paperclip-control-plane", version: "1.0.0" }
      }
    });

    const ping = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })
    }), configuredEnv);
    expect(ping.status).toBe(200);
    expect(await ping.json()).toMatchObject({ jsonrpc: "2.0", id: 11, result: {} });
  });

  it("acknowledges the initialized notification without a JSON-RPC body", async () => {
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    }), { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("advertises the task creation tool through MCP discovery", async () => {
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    }), { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });
    const payload = await response.json() as { result: { tools: Array<{ name: string; inputSchema: { required?: string[] } }> } };
    expect(response.status).toBe(200);
    expect(payload.result.tools.map(tool => tool.name)).toEqual([
      "paperclip_list_organizations",
      "paperclip_list_tasks",
      "paperclip_create_task",
      "paperclip_create_chat_thread",
      "paperclip_send_chat_message",
      "paperclip_get_task_result",
      "paperclip_cancel_task",
      "paperclip_pause_organization",
      "paperclip_resume_organization",
      "paperclip_get_model_usage",
      "paperclip_check_hermes_preflight"
    ]);
    expect(payload.result.tools.find(tool => tool.name === "paperclip_create_task")?.inputSchema.required).toEqual(["organization_id", "title", "idempotency_key"]);
  });

  it("runs a sanitized Hermes preflight through the authenticated MCP tool", async () => {
    const originalFetch = globalThis.fetch;
    const seen: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/v1/capabilities")) {
        return Response.json({ platform: "hermes-agent", model: "hermes-test-model", auth: { required: true }, features: { responses_api: true } });
      }
      return Response.json([{ name: "memory", enabled: true }]);
    };
    try {
      const response = await worker.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: { authorization: "Bearer mcp-test-secret", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "paperclip_check_hermes_preflight", arguments: {} } })
      }), { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret", HERMES_API_URL: "https://hermes.example", HERMES_API_KEY: "hermes-private-secret" });
      const payload = await response.json() as { result: { content: Array<{ text: string }> } };
      const textResult = payload.result.content[0].text;
      expect(response.status).toBe(200);
      expect(JSON.parse(textResult)).toMatchObject({ hermes_preflight: { ready: true, configured: true, platform: "hermes-agent", model: "hermes-test-model", enabled_toolsets: ["memory"] } });
      expect(textResult).not.toContain("hermes-private-secret");
      expect(seen).toHaveLength(2);
      expect(seen.map(item => item.url)).toEqual(["https://hermes.example/v1/capabilities", "https://hermes.example/v1/toolsets"]);
      expect(seen.every(item => item.authorization === "Bearer hermes-private-secret")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("creates an MCP task once and replays the same result for duplicate idempotency keys", async () => {
    const records = new Map<string, { request_hash: string; claim_id: string; response_json: string | null }>();
    let taskInserts = 0;
    const db = {
      prepare: (sql: string) => ({
        sql, values: [] as unknown[],
        bind(...values: unknown[]) {
          const statement = this;
          statement.values = values;
          return {
            ...statement,
            first: async () => {
              if (sql.includes("FROM organizations WHERE id = ?")) return { id: "org-test" };
              if (sql.includes("FROM mcp_idempotency")) return records.get(String(values[0]) + ":" + String(values[1])) ?? null;
              return null;
            },
            run: async () => ({ meta: { changes: 1 } })
          };
        }
      }),
      batch: async (statements: Array<{ sql: string; values: unknown[] }>) => {
        const reserve = statements[0];
        const recordKey = String(reserve.values[0]) + ":" + String(reserve.values[1]);
        if (!records.has(recordKey)) records.set(recordKey, {
          request_hash: String(reserve.values[2]), claim_id: String(reserve.values[3]), response_json: null
        });
        const record = records.get(recordKey)!;
        const taskInsert = statements.find(statement => statement.sql.includes("INSERT INTO tasks"));
        if (taskInsert && record.claim_id === String(taskInsert.values[8])) taskInserts += 1;
        const finalize = statements[statements.length - 1];
        if (record.claim_id === String(finalize.values[3]) && taskInserts > 0) record.response_json = String(finalize.values[0]);
        return statements.map(() => ({ meta: { changes: 1 } }));
      }
    } as unknown as D1Database;

    const invoke = (requestId: number, title: string) => worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: requestId, method: "tools/call",
        params: { name: "paperclip_create_task", arguments: { organization_id: "org-test", title, description: "One controlled test task", priority: 2, idempotency_key: "task-create-001" } }
      })
    }), { ...env, DB: db, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });

    const first = await invoke(3, "MCP E2E smoke test");
    const firstPayload = await first.json() as { id: number; result: { content: Array<{ text: string }> } };
    const firstData = JSON.parse(firstPayload.result.content[0].text) as { task: { id: string; title: string } };
    expect(first.status).toBe(200);
    expect(firstPayload.id).toBe(3);

    const replay = await invoke(4, "MCP E2E smoke test");
    const replayPayload = await replay.json() as { id: number; result: { content: Array<{ text: string }> } };
    const replayData = JSON.parse(replayPayload.result.content[0].text) as { task: { id: string; title: string } };
    expect(replay.status).toBe(200);
    expect(replayPayload.id).toBe(4);
    expect(replayData.task.id).toBe(firstData.task.id);
    expect(taskInserts).toBe(1);

    const conflict = await invoke(5, "Different payload");
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { message: "idempotency_key_reused_with_different_payload" } });
    expect(taskInserts).toBe(1);
  });

  it("requires idempotency keys for MCP write tools", async () => {
    const configuredEnv = { ...env, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" };
    for (const [name, argumentsValue] of [
      ["paperclip_create_task", { organization_id: "org-test", title: "Task" }],
      ["paperclip_create_chat_thread", { organization_id: "org-test" }],
      ["paperclip_send_chat_message", { thread_id: "00000000-0000-4000-8000-000000000001", content: "Hello" }]
    ] as const) {
      const response = await worker.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: { authorization: "Bearer mcp-test-secret", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: argumentsValue } })
      }), configuredEnv);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { message: "valid_idempotency_key_required" } });
    }
  });

  it("rejects invalid MCP task input before touching D1", async () => {
    let batchCalls = 0;
    const db = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => { batchCalls += 1; return []; }
    } as unknown as D1Database;
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 4, method: "tools/call",
        params: { name: "paperclip_create_task", arguments: { organization_id: "org-test", title: "   ", priority: 9 } }
      })
    }), { ...env, DB: db, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: "invalid_task_input" } });
    expect(batchCalls).toBe(0);
  });

  it("does not create an MCP task when the organization does not exist", async () => {
    const db = {
      prepare: (sql: string) => ({ bind: (..._values: unknown[]) => ({
        first: async () => sql.includes("FROM organizations WHERE id = ?") ? null : null
      }) }),
      batch: async () => []
    } as unknown as D1Database;
    const response = await worker.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-secret", "idempotency-key": "missing-org-001" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 5, method: "tools/call",
        params: { name: "paperclip_create_task", arguments: { organization_id: "missing-org", title: "Should not exist" } }
      })
    }), { ...env, DB: db, PAPERCLIP_ASSISTANT_TOKEN: "mcp-test-secret" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { message: "organization_not_found" } });
  });

  it("serves the static dashboard outside API routes", async () => {
    const response = await worker.fetch(new Request("https://example.test/"), env);
    expect(await response.text()).toBe("dashboard");
  });
});