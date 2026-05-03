/**
 * G3. DetectInsideBar — Consolidation before expansion
 *
 * Always supplementary — max grade B. Never a standalone trigger.
 * Breakout direction matters: aligns with bias = confirmation.
 */

import { OHLC, PatternGrade } from "../../types.js";

export interface DetectInsideBarInput {
  candles: OHLC[];
  lookback?: number;
  biasDirection?: "bullish" | "bearish" | "neutral";
}

export interface InsideBarPattern {
  motherIndex: number;
  motherTime: string;
  insideIndex: number;
  insideTime: string;
  motherRange: number;
  insideRange: number;
  compressionRatio: number;
  breakoutLevel: { bullish: number; bearish: number };
  grade: PatternGrade;
}

export interface DetectInsideBarOutput {
  patterns: InsideBarPattern[];
}

export function detectInsideBar(input: DetectInsideBarInput): DetectInsideBarOutput {
  const { candles, lookback = 20, biasDirection = "neutral" } = input;
  const data = candles.slice(-lookback);
  const patterns: InsideBarPattern[] = [];

  for (let i = 1; i < data.length; i++) {
    const mother = data[i - 1];
    const inside = data[i];

    if (inside.high <= mother.high && inside.low >= mother.low) {
      const motherRange = mother.high - mother.low;
      const insideRange = inside.high - inside.low;
      if (motherRange === 0) continue;

      const compressionRatio = insideRange / motherRange;

      // Tighter compression = better
      let grade: PatternGrade;
      if (compressionRatio < 0.4 && biasDirection !== "neutral") grade = "B";
      else if (compressionRatio < 0.6) grade = "B";
      else grade = "C";

      patterns.push({
        motherIndex: mother.index,
        motherTime: mother.timestamp,
        insideIndex: inside.index,
        insideTime: inside.timestamp,
        motherRange,
        insideRange,
        compressionRatio: Math.round(compressionRatio * 100) / 100,
        breakoutLevel: { bullish: mother.high, bearish: mother.low },
        grade,
      });
    }
  }

  return { patterns };
}
