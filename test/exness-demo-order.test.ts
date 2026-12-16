import { describe, expect, it } from "vitest";
import { submitDemoXauPosition } from "../src/exness";

const cache = { get: async () => null, put: async () => undefined } as unknown as KVNamespace;

const input = {
  signalId: "signal-123456",
  side: "BUY" as const,
  volumeLots: 0.01,
  stopLossPrice: 2300,
  takeProfitPrice: 2310,
  pointDigits: 2,
  liveBid: 2305,
  liveAsk: 2305.2,
  liveTickTimestamp: new Date().toISOString(),
  dailyNetPnlUsd: 0
};

describe("XAUUSD DEMO execution kill switches", () => {
  it("never submits when the DEMO execution flag is absent", async () => {
    const result = await submitDemoXauPosition({ CACHE: cache }, input);
    expect(result.status).toBe("DISABLED");
  });

  it("rejects a stale quote before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: cache, XAU_DEMO_TRADING_ENABLED: "true" },
      { ...input, liveTickTimestamp: new Date(Date.now() - 10_000).toISOString() }
    );
    expect(result.status).toBe("BLOCKED_STALE_TICK");
  });

  it("rejects the daily loss limit before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: cache, XAU_DEMO_TRADING_ENABLED: "true" },
      { ...input, dailyNetPnlUsd: -150 }
    );
    expect(result.status).toBe("BLOCKED_DAILY_LOSS");
  });

  it("rejects an excessive spread before attempting any Exness request", async () => {
    const result = await submitDemoXauPosition(
      { CACHE: cache, XAU_DEMO_TRADING_ENABLED: "true" },
      { ...input, liveAsk: 2306 }
    );
    expect(result.status).toBe("BLOCKED_STALE_TICK");
  });
});
