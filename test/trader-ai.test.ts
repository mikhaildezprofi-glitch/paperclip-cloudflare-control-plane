import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeXauUsdWithAi } from "../src/trader/ai";
import type { Candle } from "../src/trader/analysis";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
  time: new Date(Date.UTC(2026, 11, 16, 0, i)).toISOString(),
  open: 4000 + i * 0.1,
  high: 4001 + i * 0.1,
  low: 3999 + i * 0.1,
  close: 4000.5 + i * 0.1
}));
const higherTimeframes = { M15: candles, H1: candles };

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

function makeDb(reservation: { reserved_neurons: number } | null = { reserved_neurons: 65 }) {
  const first = vi.fn().mockResolvedValue(reservation);
  const bind = vi.fn().mockReturnValue({ first });
  const prepare = vi.fn().mockReturnValue({ bind });
  return {
    db: { prepare } as unknown as D1Database,
    prepare,
    bind,
    first
  };
}

function makeAi(response: unknown = {
  choices: [{ message: { content: JSON.stringify(idea) } }],
  usage: { prompt_tokens: 1200, completion_tokens: 40 }
}) {
  return { run: vi.fn().mockResolvedValue(response) } as unknown as Ai & { run: ReturnType<typeof vi.fn> };
}

function stubGroq(response = new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify(review) } }]
}), { status: 200, headers: { "content-type": "application/json" } })) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Cloudflare Workers AI primary model", () => {

  it("accepts the shared 50-candle minimum across M5, M15 and H1", async () => {
    const fiftyCandles = candles.slice(0, 50);
    const AI = makeAi();
    const { db } = makeDb();
    const fetchMock = stubGroq();
    const candidate = {
      strategyId: "donchian_breakout" as const,
      side: "SELL" as const,
      entryPrice: 4005,
      stopLossPrice: 4010,
      takeProfitPrice: 3997,
      confidence: 0.72,
      rationale: "Donchian breakdown",
      candleTime: fiftyCandles[49].time,
      rewardRisk: 1.6
    };

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, fiftyCandles, { M15: fiftyCandles, H1: fiftyCandles }, candidate);

    expect(AI.run).toHaveBeenCalledTimes(1);
    expect(result.idea.side).toBe("HOLD");
    expect(result.consensus).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });


  it("runs primary analysis without a Groq key but rejects actionable trades without independent review", async () => {
    const actionableIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "Confirmed bullish setup", invalidation: "Close below support"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(actionableIdea) } }] });
    const { db } = makeDb();
    const candidate = {
      strategyId: "donchian_breakout" as const,
      side: "BUY" as const,
      entryPrice: 4008,
      stopLossPrice: 4004,
      takeProfitPrice: 4016,
      confidence: 0.72,
      rationale: "Donchian breakout",
      candleTime: candles[candles.length - 1].time,
      rewardRisk: 2
    };

    const result = await analyzeXauUsdWithAi({
      AI, DB: db
    }, candles, higherTimeframes, candidate);

    expect(AI.run).toHaveBeenCalledTimes(1);
    expect(result.idea.side).toBe("BUY");
    expect(result.review).toMatchObject({
      approved: false,
      side: "HOLD",
      confidence: 0,
      rationale: expect.stringContaining("GROQ_API_KEY")
    });
    expect(result.consensus).toBe(false);
    expect(result.models.reviewer).toBe("groq_unavailable_missing_api_key");
  });

  it("skips Groq when GLM-4.7-Flash returns HOLD", async () => {
    const AI = makeAi();
    const { db, bind } = makeDb();
    const fetchMock = stubGroq();

    const result = await analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(AI.run).toHaveBeenCalledTimes(1);
    const primaryRequest = AI.run.mock.calls[0][1] as { messages: Array<{ content: string }> };
    expect(primaryRequest.messages[1].content).toContain("H1 — направление");
    expect(primaryRequest.messages[1].content).toContain("BUY разрешён только при bullish H1 и M15");
    expect(primaryRequest.messages[1].content).toContain("M5 — точка входа");
    expect(primaryRequest.messages[1].content).toContain("не ниже 1.5");
    expect(AI.run).toHaveBeenCalledWith("@cf/zai-org/glm-4.7-flash", expect.objectContaining({
      response_format: { type: "json_object" },
      chat_template_kwargs: { enable_thinking: false, clear_thinking: true },
      temperature: 0.1,
      max_completion_tokens: 192
    }));
    expect(bind).toHaveBeenCalledWith(expect.any(String), expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number), 8000);
    const reservedNeurons = bind.mock.calls[0][1] as number;
    expect(reservedNeurons).toBeLessThanOrEqual(25);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.idea.side).toBe("HOLD");
    expect(result.review.side).toBe("HOLD");
    expect(result.consensus).toBe(false);
    expect(result.timeframeAlignment).toMatchObject({ aligned: false, h1: "bullish", m15: "bullish", required: "neutral" });
    expect(result.models.primary).toBe("@cf/zai-org/glm-4.7-flash");
    expect(result.models.reviewer).toBe("skipped_non_actionable_candidate");
  });

  it("reviews an RSI range-reversion candidate independently of H1/M15 EMA direction", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4007, take_profit_price: 4010.5,
      rationale: "RSI recovery", invalidation: "Close below range low"
    };
    const approvedReview = {
      approved: true, side: "BUY", confidence: 0.82, rationale: "Range reversal confirmed"
    };
    const bearish: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 11, 15, i)).toISOString(),
      open: 4100 - i * 0.1, high: 4101 - i * 0.1,
      low: 4099 - i * 0.1, close: 4100.5 - i * 0.1
    }));
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(approvedReview) } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const candidate = {
      strategyId: "rsi_mean_reversion" as const,
      side: "BUY" as const,
      entryPrice: 4008.1,
      stopLossPrice: 4007.1,
      takeProfitPrice: 4010.6,
      confidence: 0.72,
      rationale: "RSI recross with ADX below 25",
      candleTime: candles[candles.length - 1].time,
      rewardRisk: 2.5
    };

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, { M15: bearish, H1: bearish }, candidate);

    expect(result.idea).toMatchObject({
      side: "BUY", entryPrice: 4008.1, stopLossPrice: 4007.1, takeProfitPrice: 4010.6
    });
    expect(result.timeframeAlignment).toMatchObject({
      aligned: true, h1: "bearish", m15: "bearish", required: "range_regime_adx_below_25"
    });
    expect(result.consensus).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const prompt = AI.run.mock.calls[0][1].messages[1].content as string;
    expect(prompt).toContain("ADX(14)<25");
    expect(prompt).toContain("Не требуй совпадения EMA H1/M15");
  });

  it("blocks a BUY signal when H1 and M15 do not both confirm bullish direction", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "M5 pullback entry", invalidation: "Close below support"
    };
    const bearishH1: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 11, 15, i)).toISOString(),
      open: 4100 - i * 0.1, high: 4101 - i * 0.1,
      low: 4099 - i * 0.1, close: 4100.5 - i * 0.1
    }));
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, { M15: candles, H1: bearishH1 });

    expect(result.idea.side).toBe("BUY");
    expect(result.timeframeAlignment).toMatchObject({
      aligned: false, h1: "bearish", m15: "bullish", required: "bullish"
    });
    expect(result.consensus).toBe(false);
    expect(result.review.side).toBe("HOLD");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("converts malformed SELL levels into a safe HOLD instead of failing the scheduler cycle", async () => {
    const malformedSell = {
      side: "SELL", confidence: 0.82, entry_price: 4000,
      stop_loss_price: 3998, take_profit_price: 4002,
      rationale: "Invalid short setup", invalidation: "None"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(malformedSell) } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(result.idea).toMatchObject({
      side: "HOLD", confidence: 0, entryPrice: null,
      stopLossPrice: null, takeProfitPrice: null,
      invalidation: "invalid_model_directional_levels"
    });
    expect(result.consensus).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("converts malformed BUY levels into a safe HOLD without changing model prices", async () => {
    const malformedBuy = {
      side: "BUY", confidence: 0.82, entry_price: 4000,
      stop_loss_price: 4002, take_profit_price: 3998,
      rationale: "Invalid long setup", invalidation: "None"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(malformedBuy) } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(result.idea.side).toBe("HOLD");
    expect(result.idea.entryPrice).toBeNull();
    expect(result.idea.stopLossPrice).toBeNull();
    expect(result.idea.takeProfitPrice).toBeNull();
    expect(result.consensus).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks inference before calling Workers AI when the daily reservation budget is exhausted", async () => {
    const AI = makeAi();
    const { db } = makeDb(null);
    const fetchMock = stubGroq();

    await expect(analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("workers_ai_daily_budget_exhausted");

    expect(AI.run).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when the AI binding is missing", async () => {
    const { db } = makeDb();
    const fetchMock = stubGroq();

    await expect(analyzeXauUsdWithAi({
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("workers_ai_binding_missing");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an empty or malformed Workers AI response before asking Groq to review it", async () => {
    const AI = makeAi({ choices: [{ message: { content: "" } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq();

    await expect(analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("workers_ai_empty_response");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries once when Workers AI returns non-JSON text, then continues only with valid JSON", async () => {
    const AI = makeAi();
    AI.run
      .mockResolvedValueOnce({ choices: [{ message: { content: "Here is the analysis, but not JSON." } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(idea) } }] });
    const { db, bind } = makeDb();
    const fetchMock = stubGroq();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(AI.run).toHaveBeenCalledTimes(2);
    expect(AI.run.mock.calls[1][1].messages[1].content).toContain("ПРЕДЫДУЩИЙ ОТВЕТ НЕ ПРОШЁЛ ПРОВЕРКУ JSON");
    expect(bind).toHaveBeenCalledTimes(2);
    expect(bind.mock.calls[0]).toHaveLength(6);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.idea.side).toBe("HOLD");
    expect(result.consensus).toBe(false);
  });

  it("uses a separately budgeted Workers AI model when Groq is rate-limited for a trade candidate", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "M5 pullback entry", invalidation: "Close below support"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    AI.run.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(review) } }] });
    const { db, bind } = makeDb();
    const fetchMock = stubGroq(new Response("rate limited", { status: 429 }));

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(AI.run).toHaveBeenCalledTimes(2);
    expect(AI.run.mock.calls[1][0]).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(bind).toHaveBeenCalledTimes(5);
    expect(bind.mock.calls[1][1]).toBeGreaterThan(192);
    expect(bind.mock.calls[2]).toHaveLength(1);
    expect(bind.mock.calls[3]).toHaveLength(8);
    expect(bind.mock.calls[4]).toHaveLength(6);
    expect(result.review.side).toBe("HOLD");
    expect(result.models.reviewer).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(result.consensus).toBe(false);
  });

  it("includes only sanitized Groq error metadata for provider-side 400 diagnostics", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "M5 pullback entry", invalidation: "Close below support"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    const { db } = makeDb();
    const fetchMock = stubGroq(new Response(JSON.stringify({
      error: {
        message: "Invalid JSON mode configuration",
        type: "invalid_request_error",
        code: "json_validate_failed",
        param: "response_format"
      }
    }), { status: 400, headers: { "content-type": "application/json" } }));

    await expect(analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("groq_http_400_json_validate_failed_invalid_request_error_response_format");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the D1 budget reservation cannot be written", async () => {
    const AI = makeAi();
    const prepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({
        first: vi.fn().mockRejectedValue(new Error("D1 unavailable"))
      })
    });
    const db = { prepare } as unknown as D1Database;
    const fetchMock = stubGroq();

    await expect(analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("workers_ai_budget_unavailable");

    expect(AI.run).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("reports Cloudflare's exhausted free allocation distinctly and does not fall back to a paid provider", async () => {
    const AI = makeAi();
    AI.run.mockRejectedValue(new Error("3036: account limited; daily free allocation exhausted"));
    const { db } = makeDb();
    const fetchMock = stubGroq();

    await expect(analyzeXauUsdWithAi({
      AI,
      DB: db,
      GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes)).rejects.toThrow("workers_ai_account_free_quota_exhausted");

    expect(AI.run).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });


  it("retries one transient Groq 503 and uses the Groq result when the retry succeeds", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "Confirmed bullish setup", invalidation: "Close below support"
    };
    const approvedReview = {
      approved: true, side: "BUY", confidence: 0.84, rationale: "Independent review passed"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(approvedReview) } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { db } = makeDb();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(AI.run).toHaveBeenCalledTimes(1);
    expect(result.review).toMatchObject({ approved: true, side: "BUY", confidence: 0.84 });
    expect(result.models.reviewer).toBe("openai/gpt-oss-20b");
    expect(result.consensus).toBe(true);
  });

  it("uses the budgeted Cloudflare reviewer after two transient Groq 503 responses", async () => {
    const bullishIdea = {
      side: "BUY", confidence: 0.9, entry_price: 4008,
      stop_loss_price: 4004, take_profit_price: 4016,
      rationale: "Confirmed bullish setup", invalidation: "Close below support"
    };
    const approvedReview = {
      approved: true, side: "BUY", confidence: 0.84, rationale: "Independent fallback review passed"
    };
    const AI = makeAi({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] });
    AI.run.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(bullishIdea) } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(approvedReview) } }] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("still unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const { db } = makeDb();

    const result = await analyzeXauUsdWithAi({
      AI, DB: db, GROQ_API_KEY: "test-groq-key"
    }, candles, higherTimeframes);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(AI.run).toHaveBeenCalledTimes(2);
    expect(AI.run.mock.calls[1][0]).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(result.review).toMatchObject({ approved: true, side: "BUY", confidence: 0.84 });
    expect(result.models.reviewer).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(result.consensus).toBe(true);
  });


});
