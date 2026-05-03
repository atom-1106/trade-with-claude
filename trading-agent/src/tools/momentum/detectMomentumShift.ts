/**
 * F9. DetectMomentumShift — Rate of price change detection
 *
 * Measures fading/accelerating momentum via body sizes, wick ratios,
 * and compares recent vs prior periods.
 */

import { OHLC } from "../../types.js";
import { bodySize, candleRange, upperWick, lowerWick, isBullish } from "../../utils.js";

export interface DetectMomentumShiftInput {
  candles: OHLC[];
  lookback?: number;
}

export interface DetectMomentumShiftOutput {
  momentumScore: number; // -100 to +100
  fading: boolean;
  accelerating: boolean;
  wickExpansion: boolean;
  bodyCompression: boolean;
  avgBodySize: number;
  avgWickRatio: number;
  recentVsPrior: number;
}

export function detectMomentumShift(input: DetectMomentumShiftInput): DetectMomentumShiftOutput {
  const { candles, lookback = 10 } = input;
  const data = candles.slice(-lookback);

  if (data.length < 6) {
    return {
      momentumScore: 0, fading: false, accelerating: false,
      wickExpansion: false, bodyCompression: false,
      avgBodySize: 0, avgWickRatio: 0, recentVsPrior: 1,
    };
  }

  const half = Math.floor(data.length / 2);
  const prior = data.slice(0, half);
  const recent = data.slice(half);

  // Body sizes
  const priorBodies = prior.map(bodySize);
  const recentBodies = recent.map(bodySize);
  const priorAvgBody = priorBodies.reduce((a, b) => a + b, 0) / priorBodies.length;
  const recentAvgBody = recentBodies.reduce((a, b) => a + b, 0) / recentBodies.length;

  // Wick ratios
  const wickRatio = (c: OHLC) => {
    const range = candleRange(c);
    if (range === 0) return 0;
    const totalWick = upperWick(c) + lowerWick(c);
    return totalWick / range;
  };
  const priorWickRatios = prior.map(wickRatio);
  const recentWickRatios = recent.map(wickRatio);
  const priorAvgWick = priorWickRatios.reduce((a, b) => a + b, 0) / priorWickRatios.length;
  const recentAvgWick = recentWickRatios.reduce((a, b) => a + b, 0) / recentWickRatios.length;

  // Directional momentum score
  let bullishCount = 0;
  let bearishCount = 0;
  let weightedMove = 0;
  for (let i = 0; i < recent.length; i++) {
    const c = recent[i];
    const weight = (i + 1) / recent.length; // recency weight
    const move = c.close - c.open;
    weightedMove += move * weight;
    if (isBullish(c)) bullishCount++;
    else bearishCount++;
  }

  // Normalize to -100 to +100
  const avgRange = data.reduce((s, c) => s + candleRange(c), 0) / data.length;
  const normalizer = avgRange * recent.length || 1;
  const momentumScore = Math.max(-100, Math.min(100, Math.round((weightedMove / normalizer) * 100)));

  // Conditions
  const recentVsPrior = priorAvgBody > 0 ? recentAvgBody / priorAvgBody : 1;
  const bodyCompression = recentAvgBody < priorAvgBody * 0.7;
  const wickExpansion = recentAvgWick > priorAvgWick * 1.3;

  // Fading: bodies shrinking OR wicks expanding OR mixed candles
  const fading = bodyCompression || wickExpansion || (bullishCount > 0 && bearishCount > 0 && Math.abs(momentumScore) < 30);

  // Accelerating: bodies growing AND direction consistent
  const accelerating = recentAvgBody > priorAvgBody * 1.3 && (bullishCount >= recent.length * 0.7 || bearishCount >= recent.length * 0.7);

  return {
    momentumScore,
    fading,
    accelerating,
    wickExpansion,
    bodyCompression,
    avgBodySize: recentAvgBody,
    avgWickRatio: recentAvgWick,
    recentVsPrior: Math.round(recentVsPrior * 100) / 100,
  };
}
