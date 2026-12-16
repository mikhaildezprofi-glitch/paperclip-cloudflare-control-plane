export type AccountCurrency = "USD" | "USC";
export type TradeSide = "BUY" | "SELL";

export interface InstrumentVolumeRules {
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  contractSize: number;
}

export interface RiskAssessmentInput {
  accountBalanceUnits: number;
  accountCurrency: AccountCurrency;
  dailyNetPnlUsd: number;
  openPositions: number;
  side: TradeSide;
  entryPrice: number;
  stopLossPrice: number;
  spreadPrice: number;
  maxSpreadPrice: number;
  slippagePrice: number;
  commissionPerLotUsd: number;
  instrument: InstrumentVolumeRules;
  preferredVolumeLots?: number;
}

export interface RiskAssessment {
  allowed: boolean;
  reason: string;
  accountCurrency: AccountCurrency;
  accountUnitsPerUsd: number;
  balanceUsd: number;
  riskBudgetUsd: number;
  riskBudgetAccountUnits: number;
  dailyLossLimitUsd: number;
  dailyLossLimitAccountUnits: number;
  estimatedLossUsd: number | null;
  estimatedLossAccountUnits: number | null;
  volumeLots: number | null;
  stopDistancePrice: number;
}

const MAX_RISK_PER_TRADE = 0.01;
const MAX_DAILY_LOSS = 0.03;
const MAX_OPEN_POSITIONS = 1;

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function roundDownToStep(value: number, step: number): number {
  const units = Math.floor((value + step * 1e-9) / step);
  return Number((units * step).toFixed(8));
}

function unitsPerUsd(currency: AccountCurrency): number {
  return currency === "USC" ? 100 : 1;
}

function reject(
  reason: string,
  currency: AccountCurrency,
  balanceUsd: number,
  riskBudgetUsd: number,
  dailyLossLimitUsd: number,
  stopDistancePrice: number
): RiskAssessment {
  const factor = unitsPerUsd(currency);
  return {
    allowed: false,
    reason,
    accountCurrency: currency,
    accountUnitsPerUsd: factor,
    balanceUsd,
    riskBudgetUsd,
    riskBudgetAccountUnits: Number((riskBudgetUsd * factor).toFixed(2)),
    dailyLossLimitUsd,
    dailyLossLimitAccountUnits: Number((dailyLossLimitUsd * factor).toFixed(2)),
    estimatedLossUsd: null,
    estimatedLossAccountUnits: null,
    volumeLots: null,
    stopDistancePrice
  };
}

/**
 * Deterministic pre-trade gate. It never submits or modifies orders.
 * XAUUSD PnL is normalized to USD, then displayed in account currency units.
 * USC is treated as 100 account units per USD; instrument contract rules must
 * always come from the broker's current instrument specification.
 */
export function assessXauUsdRisk(input: RiskAssessmentInput): RiskAssessment {
  const currency = input.accountCurrency;
  const factor = unitsPerUsd(currency);
  const balanceUsd = Number.isFinite(input.accountBalanceUnits) ? input.accountBalanceUnits / factor : 0;
  const riskBudgetUsd = finitePositive(balanceUsd) ? Number((balanceUsd * MAX_RISK_PER_TRADE).toFixed(4)) : 0;
  const dailyLossLimitUsd = finitePositive(balanceUsd) ? Number((balanceUsd * MAX_DAILY_LOSS).toFixed(4)) : 0;
  const stopDistancePrice = Math.abs(input.entryPrice - input.stopLossPrice);
  const fail = (reason: string) => reject(reason, currency, balanceUsd, riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);

  if (currency !== "USD" && currency !== "USC") return fail("unsupported_account_currency");
  if (!finitePositive(balanceUsd)) return fail("invalid_account_balance");
  if (!finitePositive(input.entryPrice) || !finitePositive(input.stopLossPrice) || !finitePositive(stopDistancePrice)) {
    return fail("invalid_or_missing_stop_loss");
  }
  if ((input.side === "BUY" && input.stopLossPrice >= input.entryPrice) ||
      (input.side === "SELL" && input.stopLossPrice <= input.entryPrice)) {
    return fail("stop_loss_on_wrong_side");
  }
  if (!Number.isFinite(input.dailyNetPnlUsd)) return fail("invalid_daily_pnl");
  if (Math.max(0, -input.dailyNetPnlUsd) >= dailyLossLimitUsd) return fail("daily_loss_limit_reached");
  if (!Number.isInteger(input.openPositions) || input.openPositions < 0 || input.openPositions >= MAX_OPEN_POSITIONS) {
    return fail("open_position_limit_reached");
  }
  if (!Number.isFinite(input.spreadPrice) || input.spreadPrice < 0 ||
      !finitePositive(input.maxSpreadPrice) || input.spreadPrice > input.maxSpreadPrice) {
    return fail("spread_limit_exceeded_or_invalid");
  }
  if (!Number.isFinite(input.slippagePrice) || input.slippagePrice < 0 ||
      !Number.isFinite(input.commissionPerLotUsd) || input.commissionPerLotUsd < 0) {
    return fail("invalid_execution_costs");
  }

  const rules = input.instrument;
  if (!finitePositive(rules.volumeMin) || !finitePositive(rules.volumeMax) ||
      !finitePositive(rules.volumeStep) || !finitePositive(rules.contractSize) ||
      rules.volumeMax < rules.volumeMin) {
    return fail("invalid_instrument_volume_rules");
  }

  const lossPerLotUsd =
    (stopDistancePrice + input.spreadPrice + input.slippagePrice) * rules.contractSize +
    input.commissionPerLotUsd;
  const minimumVolumeLossUsd = lossPerLotUsd * rules.volumeMin;
  if (!Number.isFinite(minimumVolumeLossUsd) || minimumVolumeLossUsd > riskBudgetUsd + 1e-8) {
    return fail("minimum_volume_exceeds_risk_budget");
  }

  const riskLimitedLots = riskBudgetUsd / lossPerLotUsd;
  const preferred = input.preferredVolumeLots ?? rules.volumeMax;
  if (!finitePositive(preferred)) return fail("invalid_preferred_volume");
  const cappedLots = Math.min(riskLimitedLots, preferred, rules.volumeMax);
  const volumeLots = roundDownToStep(cappedLots, rules.volumeStep);
  if (volumeLots + 1e-8 < rules.volumeMin) return fail("calculated_volume_below_minimum");

  const estimatedLossUsd = Number((lossPerLotUsd * volumeLots).toFixed(4));
  if (lossPerLotUsd * volumeLots > riskBudgetUsd + 1e-8) return fail("calculated_loss_exceeds_risk_budget");

  return {
    allowed: true,
    reason: "risk_checks_passed",
    accountCurrency: currency,
    accountUnitsPerUsd: factor,
    balanceUsd,
    riskBudgetUsd,
    riskBudgetAccountUnits: Number((riskBudgetUsd * factor).toFixed(2)),
    dailyLossLimitUsd,
    dailyLossLimitAccountUnits: Number((dailyLossLimitUsd * factor).toFixed(2)),
    estimatedLossUsd,
    estimatedLossAccountUnits: Number((estimatedLossUsd * factor).toFixed(2)),
    volumeLots,
    stopDistancePrice
  };
}
