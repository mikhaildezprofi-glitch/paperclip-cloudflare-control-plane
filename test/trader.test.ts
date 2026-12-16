import { describe, expect, it } from "vitest";
import { buildTechnicalSnapshot, type Candle } from "../src/trader/analysis";
import { assessXauUsdRisk } from "../src/trader/risk";

describe("XAUUSD technical snapshot", () => {
  it("calculates trend and momentum from a valid candle series", () => {
    const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      open: 2000 + i,
      high: 2001 + i,
      low: 1999 + i,
      close: 2000.5 + i
    }));
    const snapshot = buildTechnicalSnapshot(candles);
    expect(snapshot.candleCount).toBe(80);
    expect(snapshot.ema20).not.toBeNull();
    expect(snapshot.ema50).not.toBeNull();
    expect(snapshot.trend).toBe("bullish");
    expect(snapshot.momentum).toBe("positive");
    expect(snapshot.atr14).toBeGreaterThan(0);
  });

  it("does not manufacture indicators from insufficient history", () => {
    const snapshot = buildTechnicalSnapshot([{
      time: "2026-12-16T10:00:00Z", open: 2000, high: 2001, low: 1999, close: 2000.5
    }]);
    expect(snapshot.ema20).toBeNull();
    expect(snapshot.rsi14).toBeNull();
    expect(snapshot.trend).toBe("insufficient_data");
  });
});

describe("XAUUSD deterministic risk manager", () => {
  const instrument = { volumeMin: 0.01, volumeMax: 200, volumeStep: 0.01, contractSize: 100 };

  it("caps risk to 1% ($0.50 on $50) and respects the preferred 0.01 lot size", () => {
    const result = assessXauUsdRisk({
      balanceUsd: 50,
      dailyNetPnlUsd: 0,
      openPositions: 0,
      entryPrice: 4000,
      stopLossPrice: 3999.49,
      spreadPrice: 0.1,
      maxSpreadPrice: 0.3,
      instrument,
      preferredVolumeLots: 0.01
    });
    expect(result.allowed).toBe(true);
    expect(result.riskBudgetUsd).toBe(0.5);
    expect(result.dailyLossLimitUsd).toBe(1.5);
    expect(result.volumeLots).toBe(0.01);
    expect(result.estimatedLossUsd).toBe(0.5);
  });

  it("rejects a minimum lot when market-based stop risk exceeds the $0.50 budget", () => {
    const result = assessXauUsdRisk({
      balanceUsd: 50,
      dailyNetPnlUsd: 0,
      openPositions: 0,
      entryPrice: 4000,
      stopLossPrice: 3999.5,
      spreadPrice: 0.1,
      maxSpreadPrice: 0.3,
      instrument,
      preferredVolumeLots: 0.01
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("minimum_volume_exceeds_risk_budget");
  });

  it("blocks entries at the 3% ($1.50 on $50) daily loss limit", () => {
    const result = assessXauUsdRisk({
      balanceUsd: 50,
      dailyNetPnlUsd: -1.5,
      openPositions: 0,
      entryPrice: 4000,
      stopLossPrice: 3999.5,
      spreadPrice: 0.1,
      maxSpreadPrice: 0.3,
      instrument,
      preferredVolumeLots: 0.01
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("daily_loss_limit_reached");
  });

  it("fails closed when the stop loss is missing or the spread is too wide", () => {
    const base = {
      balanceUsd: 50,
      dailyNetPnlUsd: 0,
      openPositions: 0,
      entryPrice: 4000,
      stopLossPrice: 0,
      spreadPrice: 0.5,
      maxSpreadPrice: 0.3,
      instrument,
      preferredVolumeLots: 0.01
    };
    expect(assessXauUsdRisk(base).reason).toBe("invalid_or_missing_stop_loss");
    expect(assessXauUsdRisk({ ...base, stopLossPrice: 3999.8 }).reason).toBe("spread_limit_exceeded_or_invalid");
  });
});
