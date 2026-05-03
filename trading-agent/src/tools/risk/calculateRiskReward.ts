/**
 * I3. CalculateRiskReward — RR with slippage + spread adjustment.
 * Hard rule: adjustedRR < 1:2 → BLOCK.
 */

export interface CalculateRiskRewardInput {
  entry: number;
  stopLoss: number;
  takeProfit: number;
  estimatedSlippage: number; // pips
  spread: number; // pips
}

export interface CalculateRiskRewardOutput {
  rawRR: number;
  adjustedRR: number;
  riskPips: number;
  rewardPips: number;
  effectiveEntry: number;
  valid: boolean;
  breakEvenWinRate: number;
}

export function calculateRiskReward(input: CalculateRiskRewardInput): CalculateRiskRewardOutput {
  const { entry, stopLoss, takeProfit, estimatedSlippage, spread } = input;

  const isLong = takeProfit > entry;
  const pipFactor = entry > 50 ? 1 : 10000; // rough: JPY/XAU vs forex

  const rawRisk = Math.abs(entry - stopLoss) * pipFactor;
  const rawReward = Math.abs(takeProfit - entry) * pipFactor;
  const rawRR = rawRisk > 0 ? rawReward / rawRisk : 0;

  // Cost model:
  //  • Slippage is paid ONCE at entry — adds to risk only (entry slipped against you).
  //  • Spread is the round-trip transaction cost: half is implicitly paid at entry
  //    (you cross the bid-ask) and half at exit. Both legs reduce realised reward
  //    and inflate realised risk by the same amount, so the *full* spread is
  //    deducted from reward and added to risk exactly once each (NOT twice).
  // Previous implementation double-counted spread by adding `slippage + spread`
  // to BOTH sides, halving effective RR.
  const adjustedRisk = rawRisk + estimatedSlippage + spread;
  const adjustedReward = Math.max(0, rawReward - spread);
  const adjustedRR = adjustedRisk > 0 ? adjustedReward / adjustedRisk : 0;

  // Effective fill price after entry slippage + half-spread.
  const entryCostPips = estimatedSlippage + spread / 2;
  const effectiveEntry = isLong ? entry + (entryCostPips / pipFactor) : entry - (entryCostPips / pipFactor);

  // breakEvenWinRate = 1 / (1 + RR)
  const breakEvenWinRate = adjustedRR > 0 ? (1 / (1 + adjustedRR)) * 100 : 100;

  return {
    rawRR: Math.round(rawRR * 100) / 100,
    adjustedRR: Math.round(adjustedRR * 100) / 100,
    riskPips: Math.round(rawRisk * 10) / 10,
    rewardPips: Math.round(rawReward * 10) / 10,
    effectiveEntry,
    valid: adjustedRR >= 2.0,
    breakEvenWinRate: Math.round(breakEvenWinRate * 10) / 10,
  };
}
