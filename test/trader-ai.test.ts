import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeXauUsdWithAi } from "../src/trader/ai";
import type { Candle } from "../src/trader/analysis";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Gemini transient failure handling", () => {
  it("retries a 503 using Retry-After before continuing to the independent Groq review", async () => {
    const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 11, 16, 0, i)).toISOString(),
      open: 4000 + i * 0.1,
      high: 4001 + i * 0.1,
      low: 3999 + i * 0.1,
      close: 4000.5 + i * 0.1
    }));
    const idea = {
      side: "HOLD",
      confidence: 0.8,
      entry_price: null,
      stop_loss_price: null,
      take_profit_price: null,
      rationale: "No clear setup",
      invalidation: "Wait for confirmation"
    };
    const review = {
      approved: false,
      side: "HOLD",
      confidence: 0.9,
      rationale: "No trade"
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("temporarily unavailable", {
        status: 503,
        headers: { "retry-after": "0" }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify(idea) }] } }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(review) } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await analyzeXauUsdWithAi({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key"
    }, candles);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.idea.side).toBe("HOLD");
    expect(result.review.side).toBe("HOLD");
    expect(result.consensus).toBe(false);
  });
  it("does not retry a Gemini 429 that explicitly reports quota exhaustion", async () => {
    const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 11, 16, 0, i)).toISOString(),
      open: 4000 + i * 0.1,
      high: 4001 + i * 0.1,
      low: 3999 + i * 0.1,
      close: 4000.5 + i * 0.1
    }));
    const quotaError = {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [{
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{
            quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
            quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier"
          }]
        }]
      }
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(quotaError), {
      status: 429,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(analyzeXauUsdWithAi({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key"
    }, candles)).rejects.toThrow("gemini_quota_exhausted_GenerateRequestsPerDayPerProjectPerModel-FreeTier");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

});