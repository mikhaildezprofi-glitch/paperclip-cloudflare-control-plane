export interface ExnessPositionOutcome {
  netPnlUsd: number;
  outcomeR: number | null;
  dealCount: number;
  closeDealCount: number;
}

type JsonRecord = Record<string, unknown>;

function normalizeId(value: unknown): string | null {
  if (typeof value === "string" && /^[0-9]{1,30}$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

/**
 * Calculates a closed XAUUSD position result from Exness history items.
 * Returns null for missing close evidence, mismatched IDs, invalid money fields,
 * or non-USD profit currency. Open positions must be filtered by the caller.
 */
export function calculateExnessPositionOutcome(
  items: JsonRecord[],
  positionId: string,
  estimatedLossUsd: number | null
): ExnessPositionOutcome | null {
  if (!/^[0-9]{1,30}$/.test(positionId)) return null;
  const related = items.flatMap(item => {
    const deal = item.deal && typeof item.deal === "object" && !Array.isArray(item.deal)
      ? item.deal as JsonRecord
      : null;
    return deal && normalizeId(deal.position_id) === positionId ? [deal] : [];
  });
  if (related.length === 0) return null;

  let net = 0;
  let closeDealCount = 0;
  for (const deal of related) {
    const type = String(deal.type ?? "").toLowerCase();
    if (type === "close" || type === "close_by") closeDealCount += 1;
    const profit = deal.profit && typeof deal.profit === "object" && !Array.isArray(deal.profit)
      ? deal.profit as JsonRecord
      : null;
    if (!profit) {
      if (type === "open") continue;
      return null;
    }
    const amount = Number(profit.amount);
    const currency = typeof profit.currency === "string" ? profit.currency.toUpperCase() : "USD";
    const commission = Number(deal.commission ?? 0);
    if (!Number.isFinite(amount) || !Number.isFinite(commission) || currency !== "USD") return null;
    net += amount + commission;
  }
  if (closeDealCount === 0 || !Number.isFinite(net)) return null;
  const netPnlUsd = Number(net.toFixed(2));
  const outcomeR = Number.isFinite(estimatedLossUsd) && Number(estimatedLossUsd) > 0
    ? Number((netPnlUsd / Number(estimatedLossUsd)).toFixed(4))
    : null;
  return { netPnlUsd, outcomeR, dealCount: related.length, closeDealCount };
}
