/**
 * F2. DetectVolumeDivergence — Price vs volume divergence
 *
 * Price making new high but volume declining = exhaustion.
 * This is one of the strongest reversal signals when combined with zone context.
 */

import { OHLC, SwingPoint } from "../../types.js";

export interface DetectVolumeDivergenceInput {
  candles: OHLC[];
  swingPoints: SwingPoint[];
  direction: "bullish" | "bearish";
}

export interface DetectVolumeDivergenceOutput {
  divergence: boolean;
  type: "bearish_divergence" | "bullish_divergence" | "none";
  swingComparison: {
    price1: number;
    volume1: number;
    price2: number;
    volume2: number;
  } | null;
  severity: "mild" | "significant" | "extreme";
}

export function detectVolumeDivergence(input: DetectVolumeDivergenceInput): DetectVolumeDivergenceOutput {
  const { candles, swingPoints, direction } = input;
  const none: DetectVolumeDivergenceOutput = {
    divergence: false, type: "none", swingComparison: null, severity: "mild",
  };

  // Need at least 2 same-type swings to compare
  const relevantSwings = direction === "bullish"
    ? swingPoints.filter(s => s.type === "swing_high").slice(-3)
    : swingPoints.filter(s => s.type === "swing_low").slice(-3);

  if (relevantSwings.length < 2) return none;

  const swing1 = relevantSwings[relevantSwings.length - 2];
  const swing2 = relevantSwings[relevantSwings.length - 1];

  // Get volume around each swing (±2 candles)
  const getSwingVolume = (swIdx: number): number => {
    const start = Math.max(0, swIdx - 2);
    const end = Math.min(candles.length - 1, swIdx + 2);
    let total = 0;
    let count = 0;
    for (let i = start; i <= end; i++) {
      // Find candle by index
      const c = candles.find(c2 => c2.index === i);
      if (c) { total += c.volume; count++; }
    }
    return count > 0 ? total / count : 0;
  };

  const vol1 = getSwingVolume(swing1.index);
  const vol2 = getSwingVolume(swing2.index);

  let divergence = false;
  let type: DetectVolumeDivergenceOutput["type"] = "none";

  if (direction === "bullish") {
    // Bearish divergence: price HH but volume declining
    if (swing2.price > swing1.price && vol2 < vol1) {
      divergence = true;
      type = "bearish_divergence";
    }
  } else {
    // Bullish divergence: price LL but volume declining
    if (swing2.price < swing1.price && vol2 < vol1) {
      divergence = true;
      type = "bullish_divergence";
    }
  }

  // Severity based on volume decline ratio
  let severity: DetectVolumeDivergenceOutput["severity"] = "mild";
  if (vol1 > 0 && divergence) {
    const ratio = vol2 / vol1;
    if (ratio < 0.4) severity = "extreme";
    else if (ratio < 0.65) severity = "significant";
  }

  return {
    divergence,
    type,
    swingComparison: {
      price1: swing1.price,
      volume1: vol1,
      price2: swing2.price,
      volume2: vol2,
    },
    severity,
  };
}
