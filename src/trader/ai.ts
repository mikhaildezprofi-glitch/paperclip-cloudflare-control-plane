import { buildTechnicalSnapshot, type Candle } from "./analysis";

export interface AiTraderEnv {
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
}

export interface AiTradeIdea {
  side: "BUY" | "SELL" | "HOLD";
  confidence: number;
  entryPrice: number | null;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  rationale: string;
  invalidation: string;
}

export interface AiReview {
  approved: boolean;
  side: "BUY" | "SELL" | "HOLD";
  confidence: number;
  rationale: string;
}

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/i, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model_json_missing");
  const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("model_json_invalid");
  return parsed as Record<string, unknown>;
}

function parseIdea(value: Record<string, unknown>): AiTradeIdea {
  const side = value.side;
  const confidence = Number(value.confidence);
  const entryPrice = value.entry_price == null ? null : Number(value.entry_price);
  const stopLossPrice = value.stop_loss_price == null ? null : Number(value.stop_loss_price);
  const takeProfitPrice = value.take_profit_price == null ? null : Number(value.take_profit_price);
  if (side !== "BUY" && side !== "SELL" && side !== "HOLD") throw new Error("model_side_invalid");
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("model_confidence_invalid");
  if (side !== "HOLD" && (![entryPrice, stopLossPrice, takeProfitPrice].every(v => v !== null && Number.isFinite(v) && v > 0))) {
    throw new Error("model_prices_invalid");
  }
  if (side === "BUY" && !(stopLossPrice! < entryPrice! && takeProfitPrice! > entryPrice!)) throw new Error("model_buy_levels_invalid");
  if (side === "SELL" && !(stopLossPrice! > entryPrice! && takeProfitPrice! < entryPrice!)) throw new Error("model_sell_levels_invalid");
  return {
    side,
    confidence,
    entryPrice,
    stopLossPrice,
    takeProfitPrice,
    rationale: String(value.rationale ?? "").slice(0, 1200),
    invalidation: String(value.invalidation ?? "").slice(0, 500)
  };
}

function parseReview(value: Record<string, unknown>): AiReview {
  const confidence = Number(value.confidence);
  if (typeof value.approved !== "boolean" ||
      !["BUY", "SELL", "HOLD"].includes(String(value.side)) ||
      !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error("review_schema_invalid");
  }
  return {
    approved: value.approved,
    side: value.side as AiReview["side"],
    confidence,
    rationale: String(value.rationale ?? "").slice(0, 1200)
  };
}

async function geminiGenerate(apiKey: string, prompt: string): Promise<string> {
  let response: Response | null = null;
  let networkFailed = false;
  let retryDelayMs: number | null = null;
  let quotaFailureId = "";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    networkFailed = false;
    retryDelayMs = null;
    quotaFailureId = "";
    try {
      response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: "application/json", maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: "low" } }
        }),
        signal: AbortSignal.timeout(45000)
      });
    } catch {
      networkFailed = true;
    }

    if (networkFailed) {
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 1000 : 3000));
        continue;
      }
      break;
    }
    if (!response) break;
    if (response.ok) break;

    if (response.status === 429) {
      const errorData: any = await response.clone().json().catch(() => null);
      const details = Array.isArray(errorData?.error?.details) ? errorData.error.details : [];
      const quotaFailure = details.find((item: any) =>
        typeof item?.["@type"] === "string" && item["@type"].includes("QuotaFailure")
      );
      if (quotaFailure) {
        const violation = Array.isArray(quotaFailure.violations) ? quotaFailure.violations[0] : null;
        const rawId = String(violation?.quotaId ?? violation?.quotaMetric ?? "resource_exhausted");
        quotaFailureId = rawId.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 100);
        break;
      }
      const retryInfo = details.find((item: any) =>
        typeof item?.["@type"] === "string" && item["@type"].includes("RetryInfo")
      );
      const retryDelay = String(retryInfo?.retryDelay ?? "");
      const match = retryDelay.match(/^(\d+(?:\.\d+)?)(s|ms)$/);
      if (match) {
        const amount = Number(match[1]);
        retryDelayMs = match[2] === "ms" ? amount : amount * 1000;
      }
      const header = response.headers.get("retry-after");
      if (retryDelayMs === null && header) {
        const seconds = Number(header);
        const date = Date.parse(header);
        const parsed = Number.isFinite(seconds) ? seconds * 1000 :
          Number.isFinite(date) ? date - Date.now() : NaN;
        if (Number.isFinite(parsed)) retryDelayMs = parsed;
      }
      // A 429 without explicit retry guidance is not blindly retried.
      if (retryDelayMs === null || attempt === 2) break;
      const boundedRetryDelayMs = Math.max(250, Math.min(60_000, retryDelayMs));
      await response.body?.cancel();
      response = null;
      await new Promise(resolve => setTimeout(resolve, boundedRetryDelayMs));
      continue;
    }

    const retryable = [500, 502, 503, 504].includes(response.status);
    if (!retryable || attempt === 2) break;
    await response.body?.cancel();
    response = null;
    await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 1000 : 3000));
  }

  if (networkFailed) throw new Error("gemini_network_error");
  if (quotaFailureId) throw new Error("gemini_quota_exhausted_" + quotaFailureId);
  if (!response) throw new Error("gemini_no_response");
  const data: any = await response.json().catch(() => null);
  if (!response.ok) throw new Error("gemini_http_" + response.status);
  const text = data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("");
  if (typeof text !== "string" || !text) throw new Error("gemini_empty_response");
  return text;
}
async function groqGenerate(apiKey: string, prompt: string): Promise<string> {
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-oss-20b",
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(25000)
  });
  const data: any = await response.json().catch(() => null);
  if (!response.ok) throw new Error("groq_http_" + response.status);
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text) throw new Error("groq_empty_response");
  return text;
}

export async function analyzeXauUsdWithAi(env: AiTraderEnv, candles: Candle[]): Promise<{
  idea: AiTradeIdea;
  review: AiReview;
  consensus: boolean;
  technical: ReturnType<typeof buildTechnicalSnapshot>;
  models: { primary: string; reviewer: string };
}> {
  if (!env.GEMINI_API_KEY || !env.GROQ_API_KEY) throw new Error("ai_secrets_missing");
  if (candles.length < 60) throw new Error("insufficient_candle_history");
  const technical = buildTechnicalSnapshot(candles);
  if (technical.candleCount < 60 || technical.atr14 === null) throw new Error("invalid_candle_history");

  const context = JSON.stringify({
    instrument: "XAUUSD",
    timeframe: "M5",
    candles: candles.slice(-100),
    technical,
    constraints: {
      account_currency: "USD",
      account_mode: "DEMO_ONLY",
      balance_usd: 5000,
      max_risk_per_trade_usd: 50,
      max_daily_loss_usd: 150,
      preferred_volume_lots: 0.01,
      no_trade_if_uncertain: true
    }
  });
  const primaryPrompt = `Ты аналитик XAUUSD. Используй только предоставленные OHLC данные и индикаторы, не выдумывай новости, котировки или стакан. Выдай JSON строго по схеме: {"side":"BUY|SELL|HOLD","confidence":0..1,"entry_price":number|null,"stop_loss_price":number|null,"take_profit_price":number|null,"rationale":"...","invalidation":"..."}. HOLD обязателен при неясной картине. BUY: SL ниже entry, TP выше. SELL: SL выше entry, TP ниже. Учитывай, что это только DEMO. Не обещай прибыль. Данные: ${context}`;
  const idea = parseIdea(extractJson(await geminiGenerate(env.GEMINI_API_KEY, primaryPrompt)));

  const reviewPrompt = `Ты независимый риск-рецензент торгового сигнала XAUUSD. Не повторяй решение первой модели автоматически. Самостоятельно оцени OHLC, индикаторы и предложенный сигнал. Верни JSON: {"approved":boolean,"side":"BUY|SELL|HOLD","confidence":0..1,"rationale":"..."}. Отклоняй при слабом подтверждении, неверных уровнях, противоречии тренду или недостатке данных. Предложение: ${JSON.stringify(idea)}. Контекст: ${context}`;
  const review = parseReview(extractJson(await groqGenerate(env.GROQ_API_KEY, reviewPrompt)));
  const consensus = idea.side !== "HOLD" &&
    review.approved &&
    review.side === idea.side &&
    idea.confidence >= 0.7 &&
    review.confidence >= 0.7;
  return { idea, review, consensus, technical, models: { primary: "gemini-3.8-flash", reviewer: "openai/gpt-oss-20b" } };
}
