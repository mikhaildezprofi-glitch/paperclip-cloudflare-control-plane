import { describe, expect, it } from "vitest";
import worker from "../src/index";

const env = {
  HUB_ADMIN_TOKEN: "test-secret",
  APP_ENV: "test",
  DB: {} as D1Database,
  CACHE: {} as KVNamespace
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

  it("rejects unknown routes", async () => {
    const response = await worker.fetch(new Request("https://example.test/missing"), env);
    expect(response.status).toBe(404);
  });
});