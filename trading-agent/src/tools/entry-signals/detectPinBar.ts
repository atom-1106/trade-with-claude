/**
 * G2. DetectPinBar — Long-wick rejection candles (hammer/shooting star)
 *
 * Key rule: The wick must reject FROM a specific level.
 * A pin bar in empty space = noise. A grade of C = DO NOT TRADE.
 */

import { OHLC, Zone, PatternGrade } from "../../types.js";
import { bodySize, upperWick, lowerWick, candleRange, isBullish, closeLocation } from "../../utils.js";

export interface DetectPinBarInput {
  candles: OHLC[];
  timeframe: string;
  lookback?: number;
  minWickBodyRatio?: number;
  contextZones?: Zone[];
}

export interface PinBarPattern {
  type: "bullish_pinbar" | "bearish_pinbar";
  index: number;
  time: string;
  wickLength: number;
  bodySize: number;
  wickRatio: number;
  closeLocation: "strong" | "weak";
  rejectionLevel: number;
  atZone: boolean;
  grade: PatternGrade;
}

export interface DetectPinBarOutput {
  patterns: PinBarPattern[];
}

export function detectPinBar(input: DetectPinBarInput): DetectPinBarOutput {
  const {
    candles,
    timeframe,
    lookback = 20,
    minWickBodyRatio = 2,
    contextZones = [],
  } = input;

  const data = candles.slice(-lookback);
  const patterns: PinBarPattern[] = [];

  for (const c of data) {
    const body = bodySize(c);
    const range = candleRange(c);
    if (range === 0 || body === 0) continue;

    const uWick = upperWick(c);
    const lWick = lowerWick(c);

    let type: PinBarPattern["type"] | null = null;
    let wick = 0;
    let rejectionLevel = 0;

    // Bullish pin bar: long lower wick, small body near top
    if (lWick >= body * minWickBodyRatio && lWick > uWick * 1.5) {
      type = "bullish_pinbar";
      wick = lWick;
      rejectionLevel = c.low;
    }
    // Bearish pin bar: long upper wick, small body near bottom
    else if (uWick >= body * minWickBodyRatio && uWick > lWick * 1.5) {
      type = "bearish_pinbar";
      wick = uWick;
      rejectionLevel = c.high;
    }

    if (!type) continue;

    // Close location
    const cl = closeLocation(c);
    const closeQual: "strong" | "weak" = type === "bullish_pinbar"
      ? (cl > 0.5 ? "strong" : "weak")
      : (cl < 0.5 ? "strong" : "weak");

    // Zone context
    const atZone = contextZones.some(z => {
      if (type === "bullish_pinbar") {
        return (z.type === "demand" || z.type === "support" || z.type === "bullish_OB") &&
          c.low >= z.low && c.low <= z.high;
      }
      return (z.type === "supply" || z.type === "resistance" || z.type === "bearish_OB") &&
        c.high >= z.low && c.high <= z.high;
    });

    // Grading
    let grade: PatternGrade;
    const wickRatio = wick / body;
    if (atZone && closeQual === "strong" && wickRatio >= 3) grade = "A";
    else if (atZone && wickRatio >= 2) grade = "B";
    else if (atZone) grade = "B";
    else grade = "C";

    patterns.push({
      type,
      index: c.index,
      time: c.timestamp,
      wickLength: wick,
      bodySize: body,
      wickRatio: Math.round(wickRatio * 100) / 100,
      closeLocation: closeQual,
      rejectionLevel,
      atZone,
      grade,
    });
  }

  return { patterns };
}
