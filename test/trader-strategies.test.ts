import { describe, expect, it } from "vitest";
import { evaluateXauStrategies, getXauStrategyIds, rotateXauStrategyIds, type StrategyCandidate } from "../src/trader/strategies";
import type { Candle } from "../src/trader/analysis";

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
  it("rotates strategy priority evenly without dropping or duplicating a module", () => {
    const ids = getXauStrategyIds();
    expect(rotateXauStrategyIds(0)).toEqual(ids);
    expect(rotateXauStrategyIds(1)).toEqual([...ids.slice(1), ...ids.slice(0, 1)]);
    const allOrders = [0, 1, 2, 3].map(offset => rotateXauStrategyIds(offset));
    expect(new Set(allOrders.flat()).size).toBe(4);
    expect(allOrders.every(order => order.length === 4)).toBe(true);
  });

});
