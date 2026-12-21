import { buildTechnicalSnapshot, MIN_XAU_MARKET_CANDLES, type Candle } from "./analysis";
import type { StrategyCandidate } from "./strategies";

export interface AiTraderEnv {
  AI?: Ai;
  DB?: D1Database;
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

const PRIMARY_MODEL = "@cf/zai-org/glm-4.7-flash";
const REVIEW_FALLBACK_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const DAILY_NEURON_BUDGET = 8_000;
const INPUT_NEURONS_PER_MILLION = 5_500;
const OUTPUT_NEURONS_PER_MILLION = 36_400;
const MAX_COMPLETION_TOKENS = 192;
const MAX_PROMPT_CHARS = 20_000;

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
  const rationale = String(value.rationale ?? "").slice(0, 1200);
  const invalidation = String(value.invalidation ?? "").slice(0, 500);
  const directionalLevelsValid = side === "BUY"
    ? stopLossPrice! < entryPrice! && takeProfitPrice! > entryPrice!
    : side === "SELL"
      ? stopLossPrice! > entryPrice! && takeProfitPrice! < entryPrice!
      : true;
  if (side !== "HOLD" && !directionalLevelsValid) {
    // A malformed directional setup is a no-trade outcome, not a failed
    // scheduler cycle. Never repair or reverse model-provided price levels.
    return {
      side: "HOLD",
      confidence: 0,
      entryPrice: null,
      stopLossPrice: null,
      takeProfitPrice: null,
      rationale: ("Сигнал отклонён: модель указала SL/TP на неверной стороне цены. " + rationale).slice(0, 1200),
      invalidation: "invalid_model_directional_levels"
    };
  }
  return {
    side,
    confidence,
    entryPrice,
    stopLossPrice,
    takeProfitPrice,
    rationale,
    invalidation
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

function estimateNeuronReservation(prompt: string): number {
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error("workers_ai_prompt_too_large");
  // Reserve one token per character because the prompt mixes Russian prose, JSON keys, and numeric OHLC data.
  const estimatedInputTokens = prompt.length + 160; // Include the fixed system instruction conservatively.
  return Math.ceil(
    (estimatedInputTokens * INPUT_NEURONS_PER_MILLION +
      MAX_COMPLETION_TOKENS * OUTPUT_NEURONS_PER_MILLION) / 1_000_000
  );
}

async function reserveDailyNeuronBudget(db: D1Database, prompt: string): Promise<void> {
  const reservation = estimateNeuronReservation(prompt);
  const dayUtc = new Date().toISOString().slice(0, 10);
  try {
    const row = await db.prepare(
      `INSERT INTO xau_ai_usage_daily
         (day_utc, reserved_neurons, tracked_reserved_neurons, request_count, total_prompt_chars, max_prompt_chars, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(day_utc) DO UPDATE SET
         reserved_neurons = xau_ai_usage_daily.reserved_neurons + excluded.reserved_neurons,
         tracked_reserved_neurons = xau_ai_usage_daily.tracked_reserved_neurons + excluded.tracked_reserved_neurons,
         request_count = xau_ai_usage_daily.request_count + 1,
         total_prompt_chars = xau_ai_usage_daily.total_prompt_chars + excluded.total_prompt_chars,
         max_prompt_chars = MAX(xau_ai_usage_daily.max_prompt_chars, excluded.max_prompt_chars),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE xau_ai_usage_daily.reserved_neurons + excluded.reserved_neurons <= ?
       RETURNING reserved_neurons`
    ).bind(dayUtc, reservation, reservation, prompt.length, prompt.length, DAILY_NEURON_BUDGET)
      .first<{ reserved_neurons: number }>();
    if (!row) throw new Error("workers_ai_daily_budget_exhausted");
  } catch (error) {
    if (error instanceof Error && error.message === "workers_ai_daily_budget_exhausted") throw error;
    throw new Error("workers_ai_budget_unavailable");
  }
}

interface WorkersAiChatResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: unknown; refusal?: string | null };
  }>;
}

async function workersAiGenerate(ai: Ai, db: D1Database, prompt: string, model = PRIMARY_MODEL): Promise<string> {
  const run = async (userPrompt: string): Promise<string> => {
    let response: unknown;
    try {
      response = await ai.run(model, {
        messages: [
          {
            role: "system",
            content: "Ты аналитик XAUUSD. Отвечай только одним валидным JSON-объектом по запрошенной схеме. Не добавляй Markdown, рассуждения или пояснения вне JSON."
          },
          { role: "user", content: userPrompt }
        ],
        response_format: { type: "json_object" },
        chat_template_kwargs: { enable_thinking: false, clear_thinking: true },
        temperature: 0.1,
        max_completion_tokens: MAX_COMPLETION_TOKENS
      } as never);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/\b3036\b|account limited|daily free allocation/i.test(message)) {
        throw new Error("workers_ai_account_free_quota_exhausted");
      }
      if (/\b3040\b|out of capacity/i.test(message)) {
        throw new Error("workers_ai_capacity_unavailable");
      }
      throw new Error("workers_ai_inference_failed");
    }

    const choice = (response as WorkersAiChatResponse | null)?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      if (choice?.finish_reason === "length") throw new Error("workers_ai_output_truncated");
      if (choice?.message?.refusal) throw new Error("workers_ai_refused");
      throw new Error("workers_ai_empty_response");
    }
    return content;
  };

  const first = await run(prompt);
  try {
    extractJson(first);
    return first;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "model_json_invalid";
    if (reason !== "model_json_missing" && reason !== "model_json_invalid") throw error;
    const retryPrompt = prompt +
      "\n\nПРЕДЫДУЩИЙ ОТВЕТ НЕ ПРОШЁЛ ПРОВЕРКУ JSON. Повтори анализ по тем же данным. Верни только один компактный JSON-объект строго по указанной схеме. Если качественного входа нет, верни side=HOLD и null для всех цен. Не добавляй текст до или после JSON.";
    await reserveDailyNeuronBudget(db, retryPrompt);
    const second = await run(retryPrompt);
    try {
      extractJson(second);
      return second;
    } catch {
      throw new Error("workers_ai_json_retry_failed");
    }
  }
}
async function reserveDailyGroqBudget(db: D1Database, prompt: string): Promise<void> {
  // One character per token is deliberately conservative for mixed Russian/JSON prompts.
  // Keep 20% request headroom and 25% token headroom below the published free-tier ceiling.
  const estimatedTokens = prompt.length + 100 + 192; // Include the JSON-only suffix and bounded completion.
  const dayUtc = new Date().toISOString().slice(0, 10);
  const daily = await db.prepare(
    `INSERT INTO xau_groq_usage_daily (day_utc, reserved_requests, reserved_tokens, updated_at)
     VALUES (?, 1, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT(day_utc) DO UPDATE SET
       reserved_requests = xau_groq_usage_daily.reserved_requests + 1,
       reserved_tokens = xau_groq_usage_daily.reserved_tokens + excluded.reserved_tokens,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE xau_groq_usage_daily.reserved_requests + 1 <= 80
       AND xau_groq_usage_daily.reserved_tokens + excluded.reserved_tokens <= 150000
     RETURNING reserved_requests`
  ).bind(dayUtc, estimatedTokens).first<{ reserved_requests: number }>();
  if (!daily) throw new Error("groq_daily_budget_exhausted");
  const minuteUtc = new Date().toISOString().slice(0, 16);
  const minute = await db.prepare(
    `INSERT INTO xau_groq_usage_minute (minute_utc, reserved_requests, updated_at)
     VALUES (?, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT(minute_utc) DO UPDATE SET
       reserved_requests = xau_groq_usage_minute.reserved_requests + 1,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE xau_groq_usage_minute.reserved_requests + 1 <= 8
     RETURNING reserved_requests`
  ).bind(minuteUtc).first<{ reserved_requests: number }>();
  if (!minute) throw new Error("groq_minute_budget_exhausted");
}

async function groqGenerate(apiKey: string, prompt: string, db: D1Database): Promise<string> {
  await reserveDailyGroqBudget(db, prompt);
  let response: Response;
  try {
    response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        temperature: 0.1,
        include_reasoning: false,
        max_completion_tokens: 192,
        messages: [{ role: "user", content: prompt + "\\n\\nВерни только один валидный JSON-объект без Markdown и текста вне JSON." }]
      }),
      // Keep the attempt bounded so a transient provider stall cannot consume the
      // whole Worker invocation. A second attempt is separately quota-reserved.
      signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(/timeout|timed out|abort/i.test(message) ? "groq_timeout" : "groq_network_error");
  }
  const rateLimitHeaders = {
    limitRequests: response.headers.get("x-ratelimit-limit-requests"),
    remainingRequests: response.headers.get("x-ratelimit-remaining-requests"),
    limitTokens: response.headers.get("x-ratelimit-limit-tokens"),
    remainingTokens: response.headers.get("x-ratelimit-remaining-tokens"),
    resetRequests: response.headers.get("x-ratelimit-reset-requests"),
    resetTokens: response.headers.get("x-ratelimit-reset-tokens")
  };
  const asHeaderNumber = (value: string | null): number | null => {
    if (value === null) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  try {
    await db.prepare(
      `UPDATE xau_groq_usage_daily SET
        provider_limit_requests = ?, provider_remaining_requests = ?,
        provider_limit_tokens = ?, provider_remaining_tokens = ?,
        provider_reset_requests = ?, provider_reset_tokens = ?,
        provider_rate_limit_observed_at = ?
       WHERE day_utc = ?`
    ).bind(
      asHeaderNumber(rateLimitHeaders.limitRequests),
      asHeaderNumber(rateLimitHeaders.remainingRequests),
      asHeaderNumber(rateLimitHeaders.limitTokens),
      asHeaderNumber(rateLimitHeaders.remainingTokens),
      rateLimitHeaders.resetRequests,
      rateLimitHeaders.resetTokens,
      new Date().toISOString(),
      new Date().toISOString().slice(0, 10)
    ).run();
  } catch {
    // Provider quota telemetry must never change the model decision.
  }
  const data: any = await response.json().catch(() => null);
  if (!response.ok) {
    const providerError = data?.error;
    const detail = [providerError?.code, providerError?.type, providerError?.param]
      .filter((value): value is string => typeof value === "string")
      .map(value => value.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 48))
      .filter(Boolean)
      .join("_");
    throw new Error("groq_http_" + response.status + (detail ? "_" + detail : ""));
  }
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text) throw new Error("groq_empty_response");
  return text;
}

async function independentReviewGenerate(ai: Ai, db: D1Database, apiKey: string | undefined, prompt: string): Promise<{ content: string; model: string }> {
  // A missing reviewer credential must not suppress the primary analysis.
  // It still fails closed: an actionable idea receives an explicit rejection.
  if (!apiKey?.trim()) {
    return {
      content: JSON.stringify({
        approved: false,
        side: "HOLD",
        confidence: 0,
        rationale: "Независимая проверка недоступна: GROQ_API_KEY не настроен. Сделка заблокирована."
      }),
      model: "groq_unavailable_missing_api_key"
    };
  }
  try {
    return { content: await groqGenerate(apiKey, prompt, db), model: "openai/gpt-oss-20b" };
  } catch (firstError) {
    const reason = firstError instanceof Error ? firstError.message : String(firstError);
    const rateLimited = /^groq_http_429(?:_|$)/.test(reason) ||
      reason === "groq_daily_budget_exhausted" || reason === "groq_minute_budget_exhausted";
    const transient = /^(?:groq_timeout|groq_network_error|groq_http_(?:408|425|5\\d\\d)(?:_|$))/.test(reason);

    // Retry only transient provider/network failures. Each attempt reserves its
    // own request and token budget before it is sent. 401/403/404/400 are not
    // retried because another identical request cannot repair credentials or schema.
    if (transient) {
      try {
        return { content: await groqGenerate(apiKey, prompt, db), model: "openai/gpt-oss-20b" };
      } catch (retryError) {
        const retryReason = retryError instanceof Error ? retryError.message : String(retryError);
        const retryTransient = /^(?:groq_timeout|groq_network_error|groq_http_(?:408|425|5\\d\\d)(?:_|$))/.test(retryReason);
        const retryRateLimited = /^groq_http_429(?:_|$)/.test(retryReason) ||
          retryReason === "groq_daily_budget_exhausted" || retryReason === "groq_minute_budget_exhausted";
        if (!retryTransient && !retryRateLimited) throw retryError;
        console.warn("groq_reviewer_fallback", JSON.stringify({
          category: retryRateLimited ? "rate_limited" : "transient_provider_failure",
          first_error: reason.slice(0, 120),
          retry_error: retryReason.slice(0, 120),
          fallback_model: REVIEW_FALLBACK_MODEL
        }));
      }
    } else if (rateLimited) {
      console.warn("groq_reviewer_fallback", JSON.stringify({
        category: "rate_limited",
        error: reason.slice(0, 120),
        fallback_model: REVIEW_FALLBACK_MODEL
      }));
    } else {
      console.error("groq_reviewer_unavailable", JSON.stringify({
        category: /^groq_http_(?:401|403)/.test(reason) ? "authentication_or_permission" :
          /^groq_http_404/.test(reason) ? "model_or_endpoint_not_found" :
          /^groq_http_4/.test(reason) ? "request_rejected" : "unexpected_failure",
        error: reason.slice(0, 120)
      }));
      throw firstError;
    }

    // The independent Cloudflare reviewer is used only for rate limits or
    // temporary transport/provider outages, and consumes the shared free AI budget.
    await reserveDailyNeuronBudget(db, prompt);
    const content = await workersAiGenerate(ai, db, prompt, REVIEW_FALLBACK_MODEL);
    return { content, model: REVIEW_FALLBACK_MODEL };
  }
}

export interface MultiTimeframeCandles {
  M15: Candle[];
  H1: Candle[];
}

export async function analyzeXauUsdWithAi(env: AiTraderEnv, candles: Candle[], higherTimeframes: MultiTimeframeCandles, strategyCandidate?: StrategyCandidate): Promise<{
  idea: AiTradeIdea;
  review: AiReview;
  consensus: boolean;
  technical: ReturnType<typeof buildTechnicalSnapshot>;
  technicalByTimeframe: {
    M5: ReturnType<typeof buildTechnicalSnapshot>;
    M15: ReturnType<typeof buildTechnicalSnapshot>;
    H1: ReturnType<typeof buildTechnicalSnapshot>;
  };
  timeframeAlignment: { aligned: boolean; h1: string; m15: string; required: string };
  models: { primary: string; reviewer: string };
}> {
  if (!env.AI) throw new Error("workers_ai_binding_missing");
  if (!env.DB) throw new Error("ai_database_binding_missing");
  if (candles.length < MIN_XAU_MARKET_CANDLES || higherTimeframes.M15.length < MIN_XAU_MARKET_CANDLES || higherTimeframes.H1.length < MIN_XAU_MARKET_CANDLES) {
    throw new Error("insufficient_multi_timeframe_history");
  }
  const technical = buildTechnicalSnapshot(candles);
  const technicalM15 = buildTechnicalSnapshot(higherTimeframes.M15);
  const technicalH1 = buildTechnicalSnapshot(higherTimeframes.H1);
  if ([technical, technicalM15, technicalH1].some(snapshot => snapshot.candleCount < MIN_XAU_MARKET_CANDLES || snapshot.atr14 === null)) {
    throw new Error("invalid_multi_timeframe_history");
  }

  const technicalByTimeframe = { M5: technical, M15: technicalM15, H1: technicalH1 };
  const context = JSON.stringify({
    instrument: "XAUUSD",
    timeframe_roles: { H1: "direction_filter", M15: "setup_confirmation", M5: "entry_timing" },
    technical_by_timeframe: technicalByTimeframe,
    // Keep OHLC context minimal; 100-bar indicators carry the longer trend history.
    ohlc_m5: candles.slice(-8).map(c => [
      Math.floor(Date.parse(c.time) / 60_000),
      c.open,
      c.high,
      c.low,
      c.close
    ]),
    ohlc_m15: higherTimeframes.M15.slice(-2).map(c => [
      Math.floor(Date.parse(c.time) / 60_000), c.open, c.high, c.low, c.close
    ]),
    ohlc_h1: higherTimeframes.H1.slice(-2).map(c => [
      Math.floor(Date.parse(c.time) / 60_000), c.open, c.high, c.low, c.close
    ]),
    strategy_candidate: strategyCandidate ?? null,
    constraints: {
      account_currency: "USD",
      account_mode: "DEMO_ONLY",
      balance_source: "latest_verified_exness_preflight",
      max_risk_per_trade_percent: 1,
      daily_loss_limit: "disabled_during_demo_testing",
      volume_sizing: "risk_manager_calculates_from_current_balance_stop_distance_and_instrument_rules",
      no_trade_if_uncertain: true
    }
  });
  const strategyPromptRule = strategyCandidate
    ? strategyCandidate.strategyId === "rsi_mean_reversion"
      ? "Проверь RSI mean-reversion кандидат. Контртренд допустим только потому, что модуль подтвердил ADX(14)<25 и возврат RSI через 30/70. Не требуй совпадения EMA H1/M15; проверь, не направленный ли рынок вопреки ADX. Не меняй сторону и уровни кандидата."
      : "Проверь независимый кандидат стратегии " + strategyCandidate.strategyId + ". Не меняй сторону и уровни кандидата. Не требуй сигналов других модулей."
    : "BUY разрешён только при bullish H1 и M15; SELL — только при bearish H1 и M15.";
  const primaryPrompt = `Анализируй XAUUSD по трём ТФ: H1 — направление, M15 — подтверждение сетапа, M5 — точка входа. ${strategyPromptRule} При слабом подтверждении верни HOLD. Используй только OHLC и индикаторы. RSI сам по себе не доказывает разворот. RR не ниже 1.5. BUY: SL < entry < TP; SELL: TP < entry < SL. Только DEMO. Верни только JSON: {"side":"BUY|SELL|HOLD","confidence":0..1,"entry_price":number|null,"stop_loss_price":number|null,"take_profit_price":number|null,"rationale":"кратко","invalidation":"кратко"}. Данные: ${context}`;

  await reserveDailyNeuronBudget(env.DB, primaryPrompt);
  let idea = parseIdea(extractJson(await workersAiGenerate(env.AI, env.DB, primaryPrompt)));
  if (strategyCandidate) {
    if (idea.side !== strategyCandidate.side || idea.confidence < 0.7) {
      idea = {
        side: "HOLD", confidence: 0, entryPrice: null, stopLossPrice: null, takeProfitPrice: null,
        rationale: "AI не подтвердил сторону/качество независимого кандидата стратегии.",
        invalidation: "strategy_candidate_not_confirmed"
      };
    } else {
      idea = {
        ...idea,
        side: strategyCandidate.side,
        entryPrice: strategyCandidate.entryPrice,
        stopLossPrice: strategyCandidate.stopLossPrice,
        takeProfitPrice: strategyCandidate.takeProfitPrice,
        confidence: Math.min(idea.confidence, strategyCandidate.confidence)
      };
    }
  }

  const reviewPrompt = `Ты независимый риск-рецензент XAUUSD. ${strategyPromptRule} Не повторяй решение первой модели автоматически. Самостоятельно проверь данные, сторону, уровни и reward/risk. Для BUY корректно SL < entry < TP; для SELL корректно TP < entry < SL. RR от 1.5 допустим. Верни JSON: {"approved":boolean,"side":"BUY|SELL|HOLD","confidence":0..1,"rationale":"..."}. Отклоняй при слабом подтверждении, неверных уровнях или недостатке данных. Предложение: ${JSON.stringify(idea)}. Контекст: ${context}`;

  const requiredTrend = idea.side === "BUY" ? "bullish" : idea.side === "SELL" ? "bearish" : "neutral";
  const timeframeAligned = idea.side !== "HOLD" && (strategyCandidate?.strategyId === "rsi_mean_reversion" ||
    (technicalH1.trend === requiredTrend && technicalM15.trend === requiredTrend));
  // HOLD, low-confidence and timeframe-conflicted ideas cannot reach consensus.
  // Skip the scarce independent request for these non-actionable outcomes.
  const reviewEligible = idea.side !== "HOLD" && timeframeAligned && idea.confidence >= 0.7;
  const reviewResult = reviewEligible
    ? await independentReviewGenerate(env.AI, env.DB, env.GROQ_API_KEY, reviewPrompt)
    : { content: JSON.stringify({ approved: false, side: "HOLD", confidence: 0, rationale: "Сигнал не прошёл предварительные фильтры; независимая проверка не требуется." }), model: "skipped_non_actionable_candidate" };
  const review = parseReview(extractJson(reviewResult.content));
  const timeframeAlignment = {
    aligned: timeframeAligned,
    h1: technicalH1.trend,
    m15: technicalM15.trend,
    required: strategyCandidate?.strategyId === "rsi_mean_reversion" ? "range_regime_adx_below_25" : requiredTrend
  };
  const consensus = idea.side !== "HOLD" &&
    timeframeAlignment.aligned &&
    review.approved &&
    review.side === idea.side &&
    idea.confidence >= 0.7 &&
    review.confidence >= 0.7;
  return {
    idea, review, consensus, technical, technicalByTimeframe, timeframeAlignment,
    models: { primary: PRIMARY_MODEL, reviewer: reviewResult.model }
  };
}
