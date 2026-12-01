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
    expect(await response.json()).toMatchObject({ status: "ok" });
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

  it("serves the static dashboard outside API routes", async () => {
    const response = await worker.fetch(new Request("https://example.test/"), env);
    expect(await response.text()).toBe("dashboard");
  });
});