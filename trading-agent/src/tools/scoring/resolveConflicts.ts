/**
 * K1. ResolveConflicts — Weighted signal resolution.
 * HARD RULES: Structure > Pattern, HTF > LTF, gap < 20% → NO TRADE.
 */

export interface Signal {
  source: string;
  direction: "bullish" | "bearish" | "neutral";
  weight: number; // 1-10
  confidence: number; // 0-100
  timeframe: string;
}

export interface ResolveConflictsInput {
  signals: Signal[];
}

export interface ResolveConflictsOutput {
  resolvedBias: "bullish" | "bearish" | "no_trade";
  bullishScore: number;
  bearishScore: number;
  gap: number;
  confidence: number;
  conflictingSignals: Signal[];
  resolution: string;
  unanimous: boolean;
}

export function resolveConflicts(input: ResolveConflictsInput): ResolveConflictsOutput {
  const { signals } = input;
  let bullishScore = 0;
  let bearishScore = 0;

  for (const s of signals) {
    const weighted = s.weight * (s.confidence / 100);
    if (s.direction === "bullish") bullishScore += weighted;
    else if (s.direction === "bearish") bearishScore += weighted;
  }

  const total = bullishScore + bearishScore;
  const gap = total > 0 ? (Math.abs(bullishScore - bearishScore) / total) * 100 : 0;

  // High-weight conflicts (weight >= 7)
  const highWeight = signals.filter(s => s.weight >= 7 && s.direction !== "neutral");
  const hwBullish = highWeight.filter(s => s.direction === "bullish").length;
  const hwBearish = highWeight.filter(s => s.direction === "bearish").length;
  const highWeightConflict = hwBullish > 0 && hwBearish > 0 && Math.min(hwBullish, hwBearish) >= 2;

  let resolvedBias: "bullish" | "bearish" | "no_trade";
  let resolution: string;

  if (gap < 20) {
    resolvedBias = "no_trade";
    resolution = `Score gap ${gap.toFixed(0)}% too narrow (bullish ${bullishScore.toFixed(1)} vs bearish ${bearishScore.toFixed(1)})`;
  } else if (highWeightConflict) {
    resolvedBias = "no_trade";
    resolution = `${Math.min(hwBullish, hwBearish)}+ high-weight signals conflict`;
  } else if (bullishScore > bearishScore) {
    resolvedBias = "bullish";
    resolution = `Bullish bias (${bullishScore.toFixed(1)} vs ${bearishScore.toFixed(1)}, gap ${gap.toFixed(0)}%)`;
  } else {
    resolvedBias = "bearish";
    resolution = `Bearish bias (${bearishScore.toFixed(1)} vs ${bullishScore.toFixed(1)}, gap ${gap.toFixed(0)}%)`;
  }

  const conflictingSignals = resolvedBias === "no_trade" ? [] :
    signals.filter(s => s.direction !== "neutral" && s.direction !== resolvedBias);

  const allDirectional = signals.filter(s => s.direction !== "neutral");
  const unanimous = conflictingSignals.length === 0 && allDirectional.length > 0;
  const confidence = resolvedBias === "no_trade" ? 0 : Math.min(100, gap * 1.2);

  return {
    resolvedBias,
    bullishScore: Math.round(bullishScore * 100) / 100,
    bearishScore: Math.round(bearishScore * 100) / 100,
    gap: Math.round(gap * 10) / 10,
    confidence: Math.round(confidence),
    conflictingSignals,
    resolution,
    unanimous,
  };
}
