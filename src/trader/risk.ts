export interface InstrumentVolumeRules {
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  contractSize: number;
}

export interface RiskAssessmentInput {
  balanceUsd: number;
  dailyNetPnlUsd: number;
  openPositions: number;
  entryPrice: number;
  stopLossPrice: number;
  spreadPrice: number;
  maxSpreadPrice: number;
  instrument: InstrumentVolumeRules;
  preferredVolumeLots?: number;
}

export interface RiskAssessment {
  allowed: boolean;
  reason: string;
  riskBudgetUsd: number;
  dailyLossLimitUsd: number;
  estimatedLossUsd: number | null;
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

function reject(reason: string, riskBudgetUsd: number, dailyLossLimitUsd: number, stopDistancePrice: number): RiskAssessment {
  return {
    allowed: false,
    reason,
    riskBudgetUsd,
    dailyLossLimitUsd,
    estimatedLossUsd: null,
    volumeLots: null,
    stopDistancePrice
  };
}

/**
 * Deterministic pre-trade gate. This module never submits or modifies orders.
 * All monetary calculations assume a USD-denominated account and XAUUSD quoted in USD.
 */
export function assessXauUsdRisk(input: RiskAssessmentInput): RiskAssessment {
  const balance = input.balanceUsd;
  const riskBudgetUsd = finitePositive(balance) ? Number((balance * MAX_RISK_PER_TRADE).toFixed(2)) : 0;
  const dailyLossLimitUsd = finitePositive(balance) ? Number((balance * MAX_DAILY_LOSS).toFixed(2)) : 0;
  const stopDistancePrice = Math.abs(input.entryPrice - input.stopLossPrice);

  if (!finitePositive(balance)) return reject("invalid_account_balance", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  if (!finitePositive(input.entryPrice) || !finitePositive(input.stopLossPrice) || !finitePositive(stopDistancePrice)) {
    return reject("invalid_or_missing_stop_loss", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }
  if (!Number.isFinite(input.dailyNetPnlUsd)) return reject("invalid_daily_pnl", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  if (Math.max(0, -input.dailyNetPnlUsd) >= dailyLossLimitUsd) {
    return reject("daily_loss_limit_reached", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }
  if (!Number.isInteger(input.openPositions) || input.openPositions < 0 || input.openPositions >= MAX_OPEN_POSITIONS) {
    return reject("open_position_limit_reached", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }
  if (!Number.isFinite(input.spreadPrice) || input.spreadPrice < 0 ||
      !finitePositive(input.maxSpreadPrice) || input.spreadPrice > input.maxSpreadPrice) {
    return reject("spread_limit_exceeded_or_invalid", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }

  const rules = input.instrument;
  if (!finitePositive(rules.volumeMin) || !finitePositive(rules.volumeMax) ||
      !finitePositive(rules.volumeStep) || !finitePositive(rules.contractSize) ||
      rules.volumeMax < rules.volumeMin) {
    return reject("invalid_instrument_volume_rules", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }

  const lossPerLotUsd = stopDistancePrice * rules.contractSize;
  const minimumVolumeLossUsd = lossPerLotUsd * rules.volumeMin;
  if (!Number.isFinite(minimumVolumeLossUsd) || minimumVolumeLossUsd > riskBudgetUsd + 1e-8) {
    return reject("minimum_volume_exceeds_risk_budget", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }

  const riskLimitedLots = riskBudgetUsd / lossPerLotUsd;
  const preferred = input.preferredVolumeLots ?? rules.volumeMax;
  if (!finitePositive(preferred)) {
    return reject("invalid_preferred_volume", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }
  const cappedLots = Math.min(riskLimitedLots, preferred, rules.volumeMax);
  const volumeLots = roundDownToStep(cappedLots, rules.volumeStep);
  if (volumeLots + 1e-8 < rules.volumeMin) {
    return reject("calculated_volume_below_minimum", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }

  const estimatedLossUsd = Number((lossPerLotUsd * volumeLots).toFixed(2));
  if (lossPerLotUsd * volumeLots > riskBudgetUsd + 1e-8) {
    return reject("calculated_loss_exceeds_risk_budget", riskBudgetUsd, dailyLossLimitUsd, stopDistancePrice);
  }

  return {
    allowed: true,
    reason: "risk_checks_passed",
    riskBudgetUsd,
    dailyLossLimitUsd,
    estimatedLossUsd,
    volumeLots,
    stopDistancePrice
  };
}
