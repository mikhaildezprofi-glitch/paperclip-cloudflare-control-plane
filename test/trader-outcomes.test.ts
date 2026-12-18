import { describe, expect, it } from "vitest";
import { calculateExnessPositionOutcome } from "../src/trader/outcomes";

describe("Exness closed-position outcome attribution", () => {
  it("sums open, partial-close, final-close, swap and commission rows for one position", () => {
    const result = calculateExnessPositionOutcome([
      { deal: { position_id: 12345, type: "open", profit: { amount: 0, currency: "USD" }, commission: -0.15 } },
      { deal: { position_id: "12345", type: "close", profit: { amount: 0.8, currency: "USD" }, commission: -0.15 } },
      { deal: { position_id: "12345", type: "swap_fee", profit: { amount: -0.1, currency: "USD" }, commission: 0 } },
      { deal: { position_id: 12345, type: "close", profit: { amount: 1.2, currency: "USD" }, commission: -0.15 } },
      { deal: { position_id: "99999", type: "close", profit: { amount: 900, currency: "USD" }, commission: 0 } }
    ], "12345", 2);
    expect(result).toEqual({
      netPnlUsd: 1.45,
      outcomeR: 0.725,
      dealCount: 4,
      closeDealCount: 2
    });
  });

  it("does not label a position closed without a close deal", () => {
    expect(calculateExnessPositionOutcome([
      { deal: { position_id: "12345", type: "open", profit: { amount: 0, currency: "USD" } } }
    ], "12345", 2)).toBeNull();
  });

  it("rejects non-USD or incomplete money history instead of inventing P&L", () => {
    expect(calculateExnessPositionOutcome([
      { deal: { position_id: "12345", type: "close", profit: { amount: 2, currency: "EUR" }, commission: -0.1 } }
    ], "12345", 2)).toBeNull();
    expect(calculateExnessPositionOutcome([
      { deal: { position_id: "12345", type: "close", commission: -0.1 } }
    ], "12345", 2)).toBeNull();
  });

  it("records net P&L without manufacturing R when the original risk is unavailable", () => {
    expect(calculateExnessPositionOutcome([
      { deal: { position_id: "12345", type: "close", profit: { amount: -1.25, currency: "USD" }, commission: -0.1 } }
    ], "12345", null)).toMatchObject({ netPnlUsd: -1.35, outcomeR: null });
  });
});
