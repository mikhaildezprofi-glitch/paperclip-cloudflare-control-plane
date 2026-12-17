import { describe, expect, it } from "vitest";
import worker from "../src/index";

const env = {
  HUB_ADMIN_TOKEN: "test-secret",
  APP_ENV: "test",
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  ASSETS: { fetch: async () => new Response("dashboard") } as unknown as Fetcher,
  AI: { run: async () => ({}) } as unknown as Ai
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

  it("accepts Hermes preflight only when all toolsets are disabled", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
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

  it("allows the isolated Exness read-only status route without the Paperclip admin token", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/exness/status"), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ connected: false, error: "exness_secrets_missing" });
  });

  it("does not call Exness when read-only credentials are missing", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/exness/status", {
      headers: { authorization: "Bearer test-secret" }
    }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ connected: false, error: "exness_secrets_missing" });
  });

  it("rejects non-GET Exness requests before any upstream call", async () => {
    const response = await worker.fetch(new Request("https://example.test/api/exness/status", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" }
    }), env);
    expect(response.status).toBe(405);
  });

  it("serves the static dashboard outside API routes", async () => {
    const response = await worker.fetch(new Request("https://example.test/"), env);
    expect(await response.text()).toBe("dashboard");
  });
});