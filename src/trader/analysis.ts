export const MIN_XAU_MARKET_CANDLES = 50;

export interface Candle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume?: number;
}

export interface TechnicalSnapshot {
  candleCount: number;
  lastClose: number;
  ema20: number | null;
  ema50: number | null;
  rsi14: number | null;
  atr14: number | null;
  trend: "bullish" | "bearish" | "neutral" | "insufficient_data";
  momentum: "positive" | "negative" | "neutral" | "insufficient_data";
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const seed = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const multiplier = 2 / (period + 1);
  return values.slice(period).reduce((previous, value) => value * multiplier + previous * (1 - multiplier), seed);
}

function rsi(values: number[], period: number): number | null {
  if (values.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  const relativeStrength = averageGain / averageLoss;
  return 100 - 100 / (1 + relativeStrength);
}

function atr(candles: Candle[], period: number): number | null {
  if (candles.length <= period) return null;
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const current = candles[i];
    const previousClose = candles[i - 1].close;
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previousClose),
      Math.abs(current.low - previousClose)
    ));
  }
  let value = ranges.slice(0, period).reduce((sum, range) => sum + range, 0) / period;
  for (let i = period; i < ranges.length; i += 1) value = (value * (period - 1) + ranges[i]) / period;
  return value;
}

export function buildTechnicalSnapshot(candles: Candle[]): TechnicalSnapshot {
  const valid = candles.filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite) &&
    c.high >= c.low && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close));
  const closes = valid.map(c => c.close);
  const lastClose = closes.at(-1) ?? 0;
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = rsi(closes, 14);
  const atr14 = atr(valid, 14);

  const trend = ema20 === null || ema50 === null
    ? "insufficient_data"
    : ema20 > ema50 ? "bullish" : ema20 < ema50 ? "bearish" : "neutral";
  const momentum = rsi14 === null
    ? "insufficient_data"
    : rsi14 > 55 ? "positive" : rsi14 < 45 ? "negative" : "neutral";

  return { candleCount: valid.length, lastClose, ema20, ema50, rsi14, atr14, trend, momentum };
}
