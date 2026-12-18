import type { Candle } from "./analysis";

export type XauStrategyId =
  | "keltner_squeeze"
  | "donchian_breakout"
  | "tick_vwap_breakout"
  | "rsi_mean_reversion";

export interface StrategyCandidate {
  strategyId: XauStrategyId;
  side: "BUY" | "SELL";
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  confidence: number;
  rationale: string;
  candleTime: string;
  rewardRisk: number;
}

export interface StrategyEvaluation {
  strategyId: XauStrategyId;
  candidate: StrategyCandidate | null;
  reason: string;
}

const STRATEGIES: XauStrategyId[] = [
  "keltner_squeeze",
  "donchian_breakout",
  "tick_vwap_breakout",
  "rsi_mean_reversion"
];

function validCandles(candles: Candle[]): Candle[] {
  return candles.filter(c =>
    Number.isFinite(Date.parse(c.time)) &&
    [c.open, c.high, c.low, c.close].every(Number.isFinite) &&
    c.high >= Math.max(c.open, c.close) &&
    c.low <= Math.min(c.open, c.close) &&
    c.high >= c.low
  );
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const alpha = 2 / (period + 1);
  for (const next of values.slice(period)) value = next * alpha + value * (1 - alpha);
  return value;
}

function atr(candles: Candle[], period = 20): number | null {
  if (candles.length <= period) return null;
  const ranges = candles.slice(1).map((c, i) => Math.max(
    c.high - c.low,
    Math.abs(c.high - candles[i].close),
    Math.abs(c.low - candles[i].close)
  ));
  let value = ranges.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (const range of ranges.slice(period)) value = (value * (period - 1) + range) / period;
  return value > 0 ? value : null;
}

function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const delta = values[i] - values[i - 1];
    gain += Math.max(delta, 0);
    loss += Math.max(-delta, 0);
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < values.length; i++) {
    const delta = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(delta, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-delta, 0)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function adxApprox(candles: Candle[], period = 14): number | null {
  if (candles.length < period * 2 + 1) return null;
  const plus: number[] = [];
  const minus: number[] = [];
  const tr: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    const up = c.high - p.high;
    const down = p.low - c.low;
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const dx: number[] = [];
  for (let i = period - 1; i < tr.length; i++) {
    const start = i - period + 1;
    const sumTr = tr.slice(start, i + 1).reduce((a, b) => a + b, 0);
    if (sumTr <= 0) continue;
    const pdi = 100 * plus.slice(start, i + 1).reduce((a, b) => a + b, 0) / sumTr;
    const mdi = 100 * minus.slice(start, i + 1).reduce((a, b) => a + b, 0) / sumTr;
    dx.push(100 * Math.abs(pdi - mdi) / Math.max(pdi + mdi, 1e-9));
  }
  return dx.length >= period ? dx.slice(-period).reduce((a, b) => a + b, 0) / period : null;
}

function bollingerWidth(values: number[], period = 20): number | null {
  if (values.length < period) return null;
  const sample = values.slice(-period);
  const mean = sample.reduce((a, b) => a + b, 0) / period;
  const variance = sample.reduce((sum, value) => sum + (value - mean) ** 2, 0) / period;
  return 4 * Math.sqrt(variance);
}

function makeCandidate(
  strategyId: XauStrategyId,
  side: "BUY" | "SELL",
  candles: Candle[],
  atrValue: number,
  stopAtr: number,
  targetAtr: number,
  confidence: number,
  rationale: string
): StrategyCandidate | null {
  const last = candles.at(-1);
  if (!last || !Number.isFinite(atrValue) || atrValue <= 0) return null;
  const entryPrice = last.close;
  const stopDistance = atrValue * stopAtr;
  const targetDistance = Math.max(atrValue * targetAtr, stopDistance * 1.5);
  const stopLossPrice = side === "BUY" ? entryPrice - stopDistance : entryPrice + stopDistance;
  const takeProfitPrice = side === "BUY" ? entryPrice + targetDistance : entryPrice - targetDistance;
  const rewardRisk = targetDistance / stopDistance;
  if (!(side === "BUY"
    ? stopLossPrice < entryPrice && takeProfitPrice > entryPrice
    : takeProfitPrice < entryPrice && stopLossPrice > entryPrice) || rewardRisk < 1.5) return null;
  return {
    strategyId, side, entryPrice, stopLossPrice, takeProfitPrice,
    confidence: Math.min(0.95, Math.max(0.5, confidence)),
    rationale, candleTime: last.time, rewardRisk
  };
}

function evaluateKeltner(c: Candle[]): StrategyCandidate | null {
  if (c.length < 60) return null;
  const closes = c.map(x => x.close);
  const last = c.at(-1)!;
  const previous = c.slice(-2, -1)[0];
  const atrNow = atr(c);
  const mid = ema(closes, 20);
  const width = bollingerWidth(closes.slice(0, -1));
  if (atrNow === null || mid === null || width === null) return null;
  // A squeeze is a Bollinger envelope narrower than the Keltner envelope.
  const compressed = width < 3 * atrNow;
  if (!compressed) return null;
  const upper = mid + 1.5 * atrNow;
  const lower = mid - 1.5 * atrNow;
  if (last.close > upper && previous.close <= upper) {
    return makeCandidate("keltner_squeeze", "BUY", c, atrNow, 1.5, 2.4, 0.72, "Keltner squeeze followed by a confirmed close above the upper channel.");
  }
  if (last.close < lower && previous.close >= lower) {
    return makeCandidate("keltner_squeeze", "SELL", c, atrNow, 1.5, 2.4, 0.72, "Keltner squeeze followed by a confirmed close below the lower channel.");
  }
  return null;
}

function evaluateDonchian(c: Candle[]): StrategyCandidate | null {
  if (c.length < 60) return null;
  const atrNow = atr(c);
  if (atrNow === null) return null;
  const prior = c.slice(-21, -1);
  const upper = Math.max(...prior.map(x => x.high));
  const lower = Math.min(...prior.map(x => x.low));
  const last = c.at(-1)!;
  if (last.close > upper && c.at(-2)!.close <= upper) return makeCandidate("donchian_breakout", "BUY", c, atrNow, 1.5, 2.5, 0.7, "Closed candle broke above the prior 20-candle Donchian high.");
  if (last.close < lower && c.at(-2)!.close >= lower) return makeCandidate("donchian_breakout", "SELL", c, atrNow, 1.5, 2.5, 0.7, "Closed candle broke below the prior 20-candle Donchian low.");
  return null;
}

function evaluateVwap(c: Candle[]): StrategyCandidate | null {
  if (c.length < 60) return null;
  const sample = c.slice(-48);
  if (sample.some(x => !Number.isFinite(x.tickVolume) || (x.tickVolume ?? 0) <= 0)) return null;
  const weighted = sample.reduce((sum, x) => sum + ((x.high + x.low + x.close) / 3) * x.tickVolume!, 0);
  const volume = sample.reduce((sum, x) => sum + x.tickVolume!, 0);
  if (volume <= 0) return null;
  const vwap = weighted / volume;
  const atrNow = atr(c);
  if (atrNow === null) return null;
  const last = c.at(-1)!;
  const previous = c.at(-2)!;
  const ema20 = ema(c.map(x => x.close), 20);
  if (ema20 === null) return null;
  if (last.close > vwap + 0.25 * atrNow && previous.close <= vwap && last.close > ema20) {
    return makeCandidate("tick_vwap_breakout", "BUY", c, atrNow, 1.2, 1.9, 0.72, "Tick-volume-weighted VWAP reclaim with positive EMA20 momentum.");
  }
  if (last.close < vwap - 0.25 * atrNow && previous.close >= vwap && last.close < ema20) {
    return makeCandidate("tick_vwap_breakout", "SELL", c, atrNow, 1.2, 1.9, 0.68, "Tick-volume-weighted VWAP loss with negative EMA20 momentum.");
  }
  return null;
}

function evaluateRsi(c: Candle[]): StrategyCandidate | null {
  if (c.length < 60) return null;
  const closes = c.map(x => x.close);
  const currentRsi = rsi(closes);
  const previousRsi = rsi(closes.slice(0, -1));
  const atrNow = atr(c);
  const adx = adxApprox(c);
  if (currentRsi === null || previousRsi === null || atrNow === null || adx === null) return null;
  // Mean reversion is disabled in strongly directional conditions.
  if (adx >= 25) return null;
  if (previousRsi < 30 && currentRsi >= 30) {
    return makeCandidate("rsi_mean_reversion", "BUY", c, atrNow, 1.5, 2.25, 0.72, "RSI crossed back above 30; ADX confirms a non-trending regime.");
  }
  if (previousRsi > 70 && currentRsi <= 70) {
    return makeCandidate("rsi_mean_reversion", "SELL", c, atrNow, 1.5, 2.25, 0.66, "RSI crossed back below 70; ADX confirms a non-trending regime.");
  }
  return null;
}

export function evaluateXauStrategies(input: Candle[]): StrategyEvaluation[] {
  const candles = validCandles(input);
  const evaluators: Record<XauStrategyId, (series: Candle[]) => StrategyCandidate | null> = {
    keltner_squeeze: evaluateKeltner,
    donchian_breakout: evaluateDonchian,
    tick_vwap_breakout: evaluateVwap,
    rsi_mean_reversion: evaluateRsi
  };
  return STRATEGIES.map(strategyId => {
    try {
      const candidate = evaluators[strategyId](candles);
      return { strategyId, candidate, reason: candidate ? "candidate_ready" :
        strategyId === "tick_vwap_breakout" && candles.slice(-48).some(x => !Number.isFinite(x.tickVolume) || (x.tickVolume ?? 0) <= 0)
          ? "tick_volume_unavailable" : "no_setup" };
    } catch {
      return { strategyId, candidate: null, reason: "strategy_evaluation_error" };
    }
  });
}

export function getXauStrategyIds(): XauStrategyId[] {
  return [...STRATEGIES];
}


/** Rotate the first strategy evaluated so a scarce daily AI budget cannot systematically favor one module. */
export function rotateXauStrategyIds(offset: number): XauStrategyId[] {
  const ids = [...STRATEGIES];
  if (ids.length === 0) return ids;
  const shift = ((Math.trunc(offset) % ids.length) + ids.length) % ids.length;
  return [...ids.slice(shift), ...ids.slice(0, shift)];
}
