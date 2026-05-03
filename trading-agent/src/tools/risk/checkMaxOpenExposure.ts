/**
 * I5. CheckMaxOpenExposure — Total risk across all open positions.
 */

export interface OpenPosition {
  symbol: string;
  direction: "long" | "short";
  riskAmount: number;
  riskPercent: number;
}

export interface CheckMaxOpenExposureInput {
  openPositions: OpenPosition[];
  proposedTrade: { symbol: string; direction: "long" | "short"; riskPercent: number };
  maxTotalRiskPercent?: number;
  maxPerSymbol?: number;
}

export interface CheckMaxOpenExposureOutput {
  canTrade: boolean;
  currentTotalRisk: number;
  riskAfterTrade: number;
  sameSymbolConflict: boolean;
  reasons: string[];
}

export function checkMaxOpenExposure(input: CheckMaxOpenExposureInput): CheckMaxOpenExposureOutput {
  const { openPositions, proposedTrade, maxTotalRiskPercent = 5, maxPerSymbol = 1 } = input;
  const reasons: string[] = [];

  const currentTotalRisk = openPositions.reduce((s, p) => s + p.riskPercent, 0);
  const riskAfterTrade = currentTotalRisk + proposedTrade.riskPercent;

  const sameSymbolPositions = openPositions.filter(p => p.symbol === proposedTrade.symbol);
  const sameSymbolConflict = sameSymbolPositions.length >= maxPerSymbol;

  if (riskAfterTrade > maxTotalRiskPercent) {
    reasons.push(`Total risk ${riskAfterTrade.toFixed(1)}% exceeds max ${maxTotalRiskPercent}%`);
  }
  if (sameSymbolConflict) {
    reasons.push(`Already ${sameSymbolPositions.length} position(s) on ${proposedTrade.symbol}`);
  }

  return {
    canTrade: reasons.length === 0,
    currentTotalRisk,
    riskAfterTrade,
    sameSymbolConflict,
    reasons,
  };
}
