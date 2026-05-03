/**
 * I4. CalculatePositionSize — Lot size from balance, risk %, SL distance.
 * Key: total portfolio risk must be capped.
 */

export interface CalculatePositionSizeInput {
  accountBalance: number;
  riskPercent: number; // default 1
  stopLossPips: number;
  symbol: string;
  pipValue: number; // value per pip per lot
  existingExposurePercent: number;
  maxTotalRiskPercent?: number;
}

export interface CalculatePositionSizeOutput {
  lotSize: number;
  riskAmount: number;
  percentOfBalance: number;
  totalExposureAfter: number;
  reducedSize: boolean;
  reason?: string;
}

export function calculatePositionSize(input: CalculatePositionSizeInput): CalculatePositionSizeOutput {
  const {
    accountBalance,
    riskPercent = 1,
    stopLossPips,
    pipValue,
    existingExposurePercent,
    maxTotalRiskPercent = 5,
  } = input;

  // Available risk budget
  const availableRisk = Math.max(0, maxTotalRiskPercent - existingExposurePercent);
  const effectiveRiskPct = Math.min(riskPercent, availableRisk);
  const reduced = effectiveRiskPct < riskPercent;

  const riskAmount = accountBalance * (effectiveRiskPct / 100);
  const lotSize = stopLossPips > 0 && pipValue > 0
    ? Math.floor((riskAmount / (stopLossPips * pipValue)) * 100) / 100
    : 0;

  return {
    lotSize,
    riskAmount: Math.round(riskAmount * 100) / 100,
    percentOfBalance: effectiveRiskPct,
    totalExposureAfter: existingExposurePercent + effectiveRiskPct,
    reducedSize: reduced,
    reason: reduced ? `Reduced from ${riskPercent}% to ${effectiveRiskPct}% due to existing exposure` : undefined,
  };
}
