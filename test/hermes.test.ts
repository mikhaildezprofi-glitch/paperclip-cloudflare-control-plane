import { describe, expect, it } from "vitest";
import {
  buildCoordinatorRunRequest,
  makeHermesIdempotencyKey,
  parseCoordinatorPlan,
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
    expect(parseHermesRunStatus({ run_id: "run_abcdef", status: "unknown" })).toBeNull();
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

  it("derives deterministic, phase-specific idempotency keys", async () => {
    const plan = await makeHermesIdempotencyKey("task-1", 1, "plan");
    expect(plan).toBe(await makeHermesIdempotencyKey("task-1", 1, "plan"));
    expect(plan).not.toBe(await makeHermesIdempotencyKey("task-1", 1, "summary"));
    expect(plan).not.toBe(await makeHermesIdempotencyKey("task-1", 2, "plan"));
  });
});
