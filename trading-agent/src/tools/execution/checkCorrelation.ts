/**
 * J2. CheckCorrelation — Detect correlated exposure across positions.
 * If totalCorrelatedExposure > 2.5x → BLOCK.
 */

const CORRELATION_MAP: Record<string, Record<string, number>> = {
  "EURUSD": { "GBPUSD": 0.85, "USDCHF": -0.90, "USDJPY": -0.60, "AUDUSD": 0.70 },
  "GBPUSD": { "EURUSD": 0.85, "USDCHF": -0.80, "USDJPY": -0.55, "AUDUSD": 0.65 },
  "USDCHF": { "EURUSD": -0.90, "GBPUSD": -0.80, "USDJPY": 0.60 },
  "USDJPY": { "EURUSD": -0.60, "GBPUSD": -0.55, "USDCHF": 0.60 },
  "AUDUSD": { "EURUSD": 0.70, "GBPUSD": 0.65, "NZDUSD": 0.90 },
  "NZDUSD": { "AUDUSD": 0.90 },
  "XAUUSD": { "EURUSD": 0.50, "USDCHF": -0.50 },
};

export interface CheckCorrelationInput {
  openPositions: { symbol: string; direction: "long" | "short" }[];
  proposedTrade: { symbol: string; direction: "long" | "short" };
}

export interface CorrelatedPosition {
  existingSymbol: string;
  correlation: number;
  effectiveExposure: "doubling" | "hedging" | "independent";
  sameDirection: boolean;
}

export interface CheckCorrelationOutput {
  canTrade: boolean;
  correlatedPositions: CorrelatedPosition[];
  totalCorrelatedExposure: number;
  reason?: string;
}

export function checkCorrelation(input: CheckCorrelationInput): CheckCorrelationOutput {
  const { openPositions, proposedTrade } = input;
  const correlatedPositions: CorrelatedPosition[] = [];
  let totalExposure = 1.0; // start with the proposed trade itself

  for (const pos of openPositions) {
    const corr = CORRELATION_MAP[proposedTrade.symbol]?.[pos.symbol] ??
      CORRELATION_MAP[pos.symbol]?.[proposedTrade.symbol] ?? 0;

    if (Math.abs(corr) < 0.3) continue;

    const sameDirection = pos.direction === proposedTrade.direction;
    const effectiveCorr = sameDirection ? corr : -corr;

    let effectiveExposure: "doubling" | "hedging" | "independent";
    if (effectiveCorr > 0.5) {
      effectiveExposure = "doubling";
      totalExposure += effectiveCorr;
    } else if (effectiveCorr < -0.5) {
      effectiveExposure = "hedging";
      totalExposure += Math.abs(effectiveCorr) * 0.3; // hedging still counts somewhat
    } else {
      effectiveExposure = "independent";
    }

    correlatedPositions.push({
      existingSymbol: pos.symbol,
      correlation: corr,
      effectiveExposure,
      sameDirection,
    });
  }

  const canTrade = totalExposure <= 2.5;
  return {
    canTrade,
    correlatedPositions,
    totalCorrelatedExposure: Math.round(totalExposure * 100) / 100,
    reason: !canTrade ? `Correlated exposure ${totalExposure.toFixed(1)}x exceeds 2.5x limit` : undefined,
  };
}
