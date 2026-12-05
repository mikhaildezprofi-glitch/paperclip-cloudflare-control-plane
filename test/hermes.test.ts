import { describe, expect, it } from "vitest";
import {
  buildCoordinatorRunRequest,
  buildCoordinatorSummaryRequest,
  startHermesRun,
  makeHermesIdempotencyKey,
  parseCoordinatorPlan,
  parseCoordinatorSummary,
  parseHermesRunStart,
  parseHermesRunStatus
} from "../src/hermes";

describe("Hermes coordinator protocol", () => {
  it("builds a bounded JSON-only plan request with a stable task session", () => {
    const request = buildCoordinatorRunRequest({
      id: "task-123",
      title: "Разобрать задачу",
      description: "Недоверенное описание задачи",
      priority: 2,
      attempts: 1
    });
    expect(request.session_id).toBe("paperclip-task-123-attempt-1");
    expect(request.instructions).toContain("Не запрашивай и не используй инструменты");
    expect(request.input).toContain('"title":"Разобрать задачу"');
  });

  it("accepts only a well-formed Hermes run admission", () => {
    expect(parseHermesRunStart({ run_id: "run_abcdef", status: "started" }))
      .toEqual({ run_id: "run_abcdef", status: "started" });
    expect(parseHermesRunStart({ run_id: "run_1", status: "started" })).toBeNull();
    expect(parseHermesRunStart({ run_id: "run_abcdef", status: "completed" })).toBeNull();
  });

  it("validates terminal and nonterminal run status payloads", () => {
    expect(parseHermesRunStatus({ run_id: "run_abcdef", status: "running" }))
      .toMatchObject({ run_id: "run_abcdef", status: "running" });
    expect(parseHermesRunStatus({ run_id: "run_abcdef", status: "completed", output: "ok" }))
      .toMatchObject({ status: "completed", output: "ok" });
    expect(parseHermesRunStatus({ run_id: "run_abcdef", status: "interrupted" })).toMatchObject({ status: "interrupted" });
    expect(parseHermesRunStatus({ run_id: "run_abcdef", status: "unknown" })).toBeNull();
  });

  it("parses sanitized provider, model and non-negative token usage metadata", () => {
    expect(parseHermesRunStatus({
      run_id: "run_abcdef",
      status: "completed",
      output: "ok",
      provider: "groq",
      model: "openai/gpt-oss-20b",
      usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 }
    })).toMatchObject({
      provider: "groq",
      model: "openai/gpt-oss-20b",
      usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 }
    });
    expect(parseHermesRunStatus({
      run_id: "run_abcdef",
      status: "completed",
      provider: "groq\nBearer secret",
      model: "model",
      usage: { input_tokens: -1, output_tokens: 2.5, total_tokens: "unknown" }
    })).toMatchObject({ model: "model" });
    const invalid = parseHermesRunStatus({
      run_id: "run_abcdef",
      status: "completed",
      usage: { input_tokens: -1, output_tokens: 2.5, total_tokens: "unknown" }
    });
    expect(invalid?.usage).toBeUndefined();
  });

  it("accepts only strict JSON plans with at most ten valid subtasks", () => {
    expect(parseCoordinatorPlan(JSON.stringify({
      subtasks: [{ title: "Проверить API", description: "Составить отчёт", priority: 2 }],
      summary: "План готов"
    }))).toEqual({
      subtasks: [{ title: "Проверить API", description: "Составить отчёт", priority: 2 }],
      summary: "План готов"
    });
    expect(parseCoordinatorPlan("Here is JSON: {\"subtasks\":[]}")).toBeNull();
    expect(parseCoordinatorPlan(JSON.stringify({ subtasks: Array.from({ length: 11 }, () => ({
      title: "x", description: "", priority: 1
    })) }))).toBeNull();
    expect(parseCoordinatorPlan(JSON.stringify({ subtasks: [{ title: "", description: "", priority: 1 }] }))).toBeNull();
  });

  it("submits a run with bearer auth and a deterministic idempotency key", async () => {
    const originalFetch = globalThis.fetch;
    let captured: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init };
      return new Response(JSON.stringify({ run_id: "run_abcdef", status: "started" }), {
        status: 202,
        headers: { "idempotency-replayed": "true" }
      });
    };
    try {
      const result = await startHermesRun(
        { baseUrl: "https://hermes.example", apiKey: "secret" },
        { id: "task-1", title: "Test", description: "", priority: 2, attempts: 1 },
        "paperclip-key"
      );
      expect(result).toMatchObject({ kind: "accepted", replayed: true });
      expect(captured?.url).toBe("https://hermes.example/v1/runs");
      expect(new Headers(captured?.init?.headers).get("authorization")).toBe("Bearer secret");
      expect(new Headers(captured?.init?.headers).get("idempotency-key")).toBe("paperclip-key");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries Hermes admissions on rate limits and provider outages", async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const status of [429, 500, 503]) {
        globalThis.fetch = async () => new Response("temporarily unavailable", { status });
        const result = await startHermesRun(
          { baseUrl: "https://hermes.example", apiKey: "secret" },
          { id: "task-1", title: "Test", description: "", priority: 2, attempts: 1 },
          "stable-key"
        );
        expect(result).toEqual({ kind: "retry", httpStatus: status });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry permanent Hermes admission authorization errors", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
    try {
      const result = await startHermesRun(
        { baseUrl: "https://hermes.example", apiKey: "bad-secret" },
        { id: "task-1", title: "Test", description: "", priority: 2, attempts: 1 },
        "stable-key"
      );
      expect(result).toEqual({ kind: "rejected", httpStatus: 401, reason: "hermes_run_admission_rejected" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects malformed run identifiers without making a network request", async () => {
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return Response.json({ run_id: "run_abcdef", status: "running" });
    };
    try {
      const { getHermesRun } = await import("../src/hermes");
      const result = await getHermesRun({ baseUrl: "https://hermes.example", apiKey: "secret" }, "not-a-run-id");
      expect(result).toEqual({ kind: "rejected", httpStatus: 0 });
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries Hermes status polling on rate limits and server errors", async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const status of [429, 502, 503]) {
        globalThis.fetch = async () => new Response("temporary", { status });
        const { getHermesRun } = await import("../src/hermes");
        const result = await getHermesRun({ baseUrl: "https://hermes.example", apiKey: "secret" }, "run_abcdef");
        expect(result).toEqual({ kind: "retry", httpStatus: status });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries ambiguous Hermes admissions instead of issuing a new request identity", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("network timeout"); };
    try {
      const result = await startHermesRun(
        { baseUrl: "https://hermes.example", apiKey: "secret" },
        { id: "task-1", title: "Test", description: "", priority: 2, attempts: 1 },
        "same-key-on-retry"
      );
      expect(result).toMatchObject({ kind: "retry", httpStatus: 0 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("builds a summary request from bounded child results and parses its strict JSON", () => {
    const request = buildCoordinatorSummaryRequest(
      { id: "task-1", title: "Main", description: "Do work", priority: 2, attempts: 1 },
      [{ id: "child-1", title: "Part", status: "succeeded", summary: "Done" }]
    );
    expect(request.session_id).toBe("paperclip-task-1-attempt-1-summary");
    expect(request.input).toContain('"status":"succeeded"');
    expect(parseCoordinatorSummary('{"summary":"Итог готов"}')).toEqual({ summary: "Итог готов" });
    expect(parseCoordinatorSummary('{"summary":""}')).toBeNull();
    expect(parseCoordinatorSummary('Summary: done')).toBeNull();
  });

  it("derives deterministic, phase-specific idempotency keys", async () => {
    const plan = await makeHermesIdempotencyKey("task-1", 1, "plan");
    expect(plan).toBe(await makeHermesIdempotencyKey("task-1", 1, "plan"));
    expect(plan).not.toBe(await makeHermesIdempotencyKey("task-1", 1, "summary"));
    expect(plan).not.toBe(await makeHermesIdempotencyKey("task-1", 2, "plan"));
  });
});
