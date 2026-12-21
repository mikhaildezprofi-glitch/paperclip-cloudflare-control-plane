import { describe, expect, it } from "vitest";
import { evaluateXauStrategies, getXauStrategyIds, type StrategyCandidate } from "../src/trader/strategies";
import { MIN_XAU_MARKET_CANDLES, type Candle } from "../src/trader/analysis";

function candlesFromCloses(closes: number[], tickVolume = true): Candle[] {
  return closes.map((close, i) => ({
    time: new Date(Date.UTC(2026, 11, 1, 0, i * 5)).toISOString(),
    open: close - 0.05,
    high: close + 0.2,
    low: close - 0.2,
    close,
    ...(tickVolume ? { tickVolume: 100 + (i % 7) * 10 } : {})
  }));
}

describe("independent XAUUSD strategy modules", () => {
  it("uses one shared 50-candle minimum across market ingestion and strategies", () => {
    expect(MIN_XAU_MARKET_CANDLES).toBe(50);
  });
  it("registers all four strategies as separate modules", () => {
    expect(getXauStrategyIds()).toEqual([
      "keltner_squeeze", "donchian_breakout", "tick_vwap_breakout", "rsi_mean_reversion"
    ]);
  });

  it("evaluates all modules independently and returns one result per strategy", () => {
    const closes = Array.from({ length: 99 }, (_, i) => 2300 + Math.sin(i / 3) * 0.8);
    closes.push(2305);
    const results = evaluateXauStrategies(candlesFromCloses(closes));
    expect(results).toHaveLength(4);
    expect(new Set(results.map(x => x.strategyId)).size).toBe(4);
    expect(results.every(x => x.reason.length > 0)).toBe(true);
  });

  it("evaluates the 50-candle history returned by the Exness market-data endpoint", () => {
    const closes = Array.from({ length: 50 }, (_, i) => 2300 + Math.sin(i / 3) * 0.8);
    const results = evaluateXauStrategies(candlesFromCloses(closes));
    expect(results).toHaveLength(4);
    expect(results.every(x => x.reason !== "insufficient_data")).toBe(true);
  });

  it("does not fabricate tick VWAP when Exness candles lack tick volume", () => {
    const closes = Array.from({ length: 100 }, (_, i) => 2300 + Math.sin(i / 4));
    const result = evaluateXauStrategies(candlesFromCloses(closes, false))
      .find(x => x.strategyId === "tick_vwap_breakout");
    expect(result?.candidate).toBeNull();
    expect(result?.reason).toBe("tick_volume_unavailable");
  });

  it("enforces valid directional stops and at least 1.5 reward/risk", () => {
    const closes = Array.from({ length: 100 }, (_, i) => 2300 + Math.sin(i / 5) * 0.5);
    const results = evaluateXauStrategies(candlesFromCloses(closes));
    for (const result of results) {
      const candidate = result.candidate as StrategyCandidate | null;
      if (!candidate) continue;
      expect(candidate.rewardRisk).toBeGreaterThanOrEqual(1.5);
      if (candidate.side === "BUY") {
        expect(candidate.stopLossPrice).toBeLessThan(candidate.entryPrice);
        expect(candidate.takeProfitPrice).toBeGreaterThan(candidate.entryPrice);
      } else {
        expect(candidate.takeProfitPrice).toBeLessThan(candidate.entryPrice);
        expect(candidate.stopLossPrice).toBeGreaterThan(candidate.entryPrice);
      }
    }
  });

  it("fails closed on insufficient or malformed candle history", () => {
    const result = evaluateXauStrategies(candlesFromCloses([2300, 2301]));
    expect(result).toHaveLength(4);
    expect(result.every(x => x.candidate === null)).toBe(true);
  });
});
