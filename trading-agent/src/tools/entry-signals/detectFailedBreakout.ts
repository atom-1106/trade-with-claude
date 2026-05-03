/**
 * G6. DetectFailedBreakout — Break that fails and reverses
 *
 * High-probability contra trade. Trapped traders fuel the reversal.
 * Must see: (1) break beyond level, (2) failure to hold, (3) reversal back.
 */

import { OHLC, PatternGrade } from "../../types.js";
import { isBullish, isBearish, bodySize, candleRange, priceToPips } from "../../utils.js";
import { MarketContext, failedBreakoutMaxPenetrationPips } from "../context/marketContext.js";

export interface DetectFailedBreakoutInput {
  candles: OHLC[];
  levels: { price: number; type: "support" | "resistance" }[];
  lookback?: number;
  maxBreakCandles?: number;
  /** Optional symbol for correct pip conversion (XAU, JPY, crypto). Defaults
   *  to EUR/USD which makes the legacy `lvl.price > 50 ? 1 : 10000` heuristic
   *  produce equivalent pip counts. */
  symbol?: string;
  /** Optional regime-adaptive parameter source. When provided, the max
   *  penetration for an "A" grade scales ~30% of ATR (floor 5 pips). */
  ctx?: MarketContext;
}

export interface FailedBreakoutPattern {
  type: "failed_break_high" | "failed_break_low";
  breakIndex: number;
  failIndex: number;
  level: number;
  penetrationPips: number;
  reversalStrength: "strong" | "moderate" | "weak";
  trappedDirection: "longs" | "shorts";
  grade: PatternGrade;
}

export interface DetectFailedBreakoutOutput {
  patterns: FailedBreakoutPattern[];
}

export function detectFailedBreakout(input: DetectFailedBreakoutInput): DetectFailedBreakoutOutput {
  const { candles, levels, lookback = 30, maxBreakCandles = 3, symbol = "EUR/USD", ctx } = input;
  const data = candles.slice(-lookback);
  const patterns: FailedBreakoutPattern[] = [];
  const aGradeMaxPenPips = ctx ? failedBreakoutMaxPenetrationPips(ctx) : 10;

  for (const lvl of levels) {
    for (let i = 0; i < data.length - 2; i++) {
      const c = data[i];

      // Failed break high: price breaks above resistance, then closes back below
      if (lvl.type === "resistance" && c.high > lvl.price && c.open < lvl.price) {
        // Look for failure (close back below) within next candles
        for (let j = i; j < Math.min(i + maxBreakCandles, data.length); j++) {
          const fail = data[j];
          if (fail.close < lvl.price) {
            // Use canonical symbol-aware pip converter — the previous
            // `lvl.price > 50 ? 1 : 10000` heuristic was wrong for XAU
            // (~2000 → 1) and JPY (~150 → 1) and skewed grading.
            const penPips = priceToPips(c.high - lvl.price, symbol);

            const revStrength: "strong" | "moderate" | "weak" =
              isBearish(fail) && bodySize(fail) > candleRange(fail) * 0.6 ? "strong" :
              isBearish(fail) ? "moderate" : "weak";

            let grade: PatternGrade;
            if (revStrength === "strong" && penPips < aGradeMaxPenPips) grade = "A";
            else if (revStrength !== "weak") grade = "B";
            else grade = "C";

            patterns.push({
              type: "failed_break_high",
              breakIndex: c.index,
              failIndex: fail.index,
              level: lvl.price,
              penetrationPips: Math.round(penPips * 10) / 10,
              reversalStrength: revStrength,
              trappedDirection: "longs",
              grade,
            });
            break;
          }
        }
      }

      // Failed break low: price breaks below support, then closes back above
      if (lvl.type === "support" && c.low < lvl.price && c.open > lvl.price) {
        for (let j = i; j < Math.min(i + maxBreakCandles, data.length); j++) {
          const fail = data[j];
          if (fail.close > lvl.price) {
            const penPips = priceToPips(lvl.price - c.low, symbol);

            const revStrength: "strong" | "moderate" | "weak" =
              isBullish(fail) && bodySize(fail) > candleRange(fail) * 0.6 ? "strong" :
              isBullish(fail) ? "moderate" : "weak";

            let grade: PatternGrade;
            if (revStrength === "strong" && penPips < aGradeMaxPenPips) grade = "A";
            else if (revStrength !== "weak") grade = "B";
            else grade = "C";

            patterns.push({
              type: "failed_break_low",
              breakIndex: c.index,
              failIndex: fail.index,
              level: lvl.price,
              penetrationPips: Math.round(penPips * 10) / 10,
              reversalStrength: revStrength,
              trappedDirection: "shorts",
              grade,
            });
            break;
          }
        }
      }
    }
  }

  return { patterns };
}
