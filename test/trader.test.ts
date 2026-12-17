import { describe, expect, it } from "vitest";
import { buildTechnicalSnapshot, type Candle } from "../src/trader/analysis";
import { assessXauUsdRisk, canStartDemoOrderBatch, isDemoPreflightReady } from "../src/trader/risk";

describe("XAUUSD technical snapshot", () => {
  it("calculates trend and momentum from a valid candle series", () => {
    const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
      time: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      open: 2000 + i, high: 2001 + i, low: 1999 + i, close: 2000.5 + i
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
    const snapshot = buildTechnicalSnapshot([{ time: "2026-12-16T10:00:00Z", open: 2000, high: 2001, low: 1999, close: 2000.5 }]);
    expect(snapshot.ema20).toBeNull();
    expect(snapshot.rsi14).toBeNull();
    expect(snapshot.trend).toBe("insufficient_data");
  });
});

describe("XAUUSD risk manager for USD DEMO balance", () => {
  const instrument = { volumeMin: 0.01, volumeMax: 200, volumeStep: 0.01, contractSize: 100 };
  const base = {
    balanceUsd: 5000, dailyNetPnlUsd: 0, openPositions: 0, side: "BUY" as const,
    entryPrice: 4000, stopLossPrice: 3999.5, spreadPrice: 0, maxSpreadPrice: 0.3,
    slippagePrice: 0, commissionPerLotUsd: 0, instrument
  };

  it("calculates 1% trade risk from current balance and disables daily cap in DEMO", () => {
    const result = assessXauUsdRisk({ ...base, balanceUsd: 4200 });
    expect(result.allowed).toBe(true);
    expect(result.riskBudgetUsd).toBe(42);
    expect(result.dailyLossLimitUsd).toBe(0);
    expect(result.volumeLots).toBe(0.84);
    expect(result.estimatedLossUsd).toBe(42);
  });


  it("scales lot size with balance and stop distance while keeping risk at or below 1%", () => {
    const smallerBalance = assessXauUsdRisk({ ...base, balanceUsd: 2500 });
    const widerStop = assessXauUsdRisk({ ...base, balanceUsd: 4200, stopLossPrice: 3999 });
    expect(smallerBalance.volumeLots).toBe(0.5);
    expect(smallerBalance.estimatedLossUsd).toBe(25);
    expect(widerStop.volumeLots).toBe(0.42);
    expect(widerStop.estimatedLossUsd).toBe(42);
  });

  it("rejects a minimum lot when market-based stop risk exceeds the $50 budget", () => {
    const result = assessXauUsdRisk({ ...base, stopLossPrice: 3949.99 });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("minimum_volume_exceeds_risk_budget");
  });

  it("rejects a stop placed on the wrong side for the trade direction", () => {
    const result = assessXauUsdRisk({ ...base, stopLossPrice: 4000.5 });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("stop_loss_on_wrong_side");
  });

  it("includes spread, slippage and commission in the risk estimate", () => {
    const result = assessXauUsdRisk({ ...base, spreadPrice: 0.1, slippagePrice: 0.05, commissionPerLotUsd: 0.1 });
    expect(result.allowed).toBe(true);
    expect(result.volumeLots).toBe(0.76);
    expect(result.estimatedLossUsd).toBe(49.48);
  });

  it("fails closed on missing stop, excessive spread or invalid costs", () => {
    expect(assessXauUsdRisk({ ...base, stopLossPrice: 0 }).reason).toBe("invalid_or_missing_stop_loss");
    expect(assessXauUsdRisk({ ...base, spreadPrice: 0.5 }).reason).toBe("spread_limit_exceeded_or_invalid");
    expect(assessXauUsdRisk({ ...base, slippagePrice: -0.01 }).reason).toBe("invalid_execution_costs");
  });
});

describe("XAUUSD DEMO execution gates", () => {
  it("requires an explicit ready=true preflight and an empty blocker list", () => {
    expect(isDemoPreflightReady(true, [])).toBe(true);
    expect(isDemoPreflightReady(false, [])).toBe(false);
    expect(isDemoPreflightReady(undefined, [])).toBe(false);
    expect(isDemoPreflightReady(true, ["live_tick_not_verified"])).toBe(false);
    expect(isDemoPreflightReady("true", [])).toBe(false);
  });

  it("allows at most ten controlled DEMO order attempts and fails closed on invalid counts", () => {
    expect(canStartDemoOrderBatch(0)).toBe(true);
    expect(canStartDemoOrderBatch(9)).toBe(true);
    expect(canStartDemoOrderBatch(10)).toBe(false);
    expect(canStartDemoOrderBatch(11)).toBe(false);
    expect(canStartDemoOrderBatch(null)).toBe(false);
    expect(canStartDemoOrderBatch(-1)).toBe(false);
    expect(canStartDemoOrderBatch(0, 0)).toBe(false);
  });
});
