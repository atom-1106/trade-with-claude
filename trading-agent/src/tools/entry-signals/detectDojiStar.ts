/**
 * G4. DetectDojiStar — Indecision at key levels
 *
 * Doji = body < 10% of range. Needs zone context to be meaningful.
 */

import { OHLC, Zone, PatternGrade } from "../../types.js";
import { bodySize, candleRange } from "../../utils.js";

export interface DetectDojiStarInput {
  candles: OHLC[];
  lookback?: number;
  maxBodyPercent?: number;
  contextZones?: Zone[];
}

export interface DojiPattern {
  index: number;
  time: string;
  bodyPercent: number;
  range: number;
  atZone: boolean;
  precedingTrend: "up" | "down" | "none";
  grade: PatternGrade;
}

export interface DetectDojiStarOutput {
  patterns: DojiPattern[];
}

export function detectDojiStar(input: DetectDojiStarInput): DetectDojiStarOutput {
  const { candles, lookback = 20, maxBodyPercent = 10, contextZones = [] } = input;
  const data = candles.slice(-lookback);
  const patterns: DojiPattern[] = [];

  for (let i = 3; i < data.length; i++) {
    const c = data[i];
    const body = bodySize(c);
    const range = candleRange(c);
    if (range === 0) continue;

    const bp = (body / range) * 100;
    if (bp > maxBodyPercent) continue;

    // Preceding trend (3 candles)
    let upCount = 0;
    let downCount = 0;
    for (let j = i - 3; j < i; j++) {
      if (data[j].close > data[j].open) upCount++;
      else downCount++;
    }
    const precedingTrend: "up" | "down" | "none" =
      upCount >= 2 ? "up" : downCount >= 2 ? "down" : "none";

    const atZone = contextZones.some(z => c.low <= z.high && c.high >= z.low);

    let grade: PatternGrade;
    if (atZone && precedingTrend !== "none") grade = "B";
    else if (atZone) grade = "B";
    else grade = "C";

    patterns.push({
      index: c.index,
      time: c.timestamp,
      bodyPercent: Math.round(bp * 100) / 100,
      range,
      atZone,
      precedingTrend,
      grade,
    });
  }

  return { patterns };
}
