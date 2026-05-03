/**
 * G5. DetectBreakAndRetest — Break above/below level → pullback retest → entry
 *
 * One of the highest-probability patterns in ICT/SMC. The retest must hold
 * (wick rejection or small body candle at the level) for confirmation.
 */

import { OHLC, Zone, PatternGrade } from "../../types.js";
import { isBullish, isBearish, bodySize, candleRange, lowerWick, upperWick, getPipSize } from "../../utils.js";
import { MarketContext, retestTolerancePips as ctxRetestTolerancePips } from "../context/marketContext.js";

export interface DetectBreakAndRetestInput {
  candles: OHLC[];
  levels: { price: number; type: "support" | "resistance" }[];
  lookback?: number;
  /** Explicit retest tolerance pips. If omitted and `ctx` supplied → ~20% of ATR. */
  retestTolerancePips?: number;
  contextZones?: Zone[];
  /** Optional symbol for correct pip size when `ctx` not provided. Defaults to
   *  EUR/USD (0.0001). Required for non-forex symbols (JPY, XAU, crypto). */
  symbol?: string;
  /** Optional regime-adaptive parameter source. Also drives correct pip size. */
  ctx?: MarketContext;
}

export interface BreakAndRetestPattern {
  type: "bullish_BnR" | "bearish_BnR";
  breakIndex: number;
  retestIndex: number;
  level: number;
  retestRejection: "wick" | "small_body" | "weak";
  holdingAbove: boolean;
  grade: PatternGrade;
}

export interface DetectBreakAndRetestOutput {
  patterns: BreakAndRetestPattern[];
}

export function detectBreakAndRetest(input: DetectBreakAndRetestInput): DetectBreakAndRetestOutput {
  const { candles, levels, lookback = 40, contextZones = [], symbol = "EUR/USD", ctx } = input;
  const retestTolerancePips = input.retestTolerancePips ?? (ctx ? ctxRetestTolerancePips(ctx) : 5);
  // Prefer ctx.pipSize, then symbol-derived pip size; default forex 0.0001 only as last resort.
  const pipSize = ctx?.pipSize ?? getPipSize(symbol);
  const data = candles.slice(-lookback);
  const tol = retestTolerancePips * pipSize;
  const patterns: BreakAndRetestPattern[] = [];

  for (const lvl of levels) {
    // Find break candle
    for (let i = 1; i < data.length - 2; i++) {
      const prev = data[i - 1];
      const brk = data[i];

      // Bullish break: prev close below, break close above
      if (lvl.type === "resistance" && prev.close < lvl.price && brk.close > lvl.price + tol) {
        // Look for retest within next candles
        for (let j = i + 1; j < Math.min(i + 10, data.length); j++) {
          const rt = data[j];
          // Pullback back toward level
          if (rt.low <= lvl.price + tol && rt.low >= lvl.price - tol) {
            const lwk = lowerWick(rt);
            const body = bodySize(rt);
            const range = candleRange(rt);
            const rejection: "wick" | "small_body" | "weak" =
              lwk > body * 1.5 ? "wick" : range > 0 && body / range < 0.3 ? "small_body" : "weak";
            const holdingAbove = rt.close > lvl.price;

            let grade: PatternGrade;
            if (holdingAbove && rejection === "wick" && isBullish(rt)) grade = "A";
            else if (holdingAbove && rejection !== "weak") grade = "B";
            else if (holdingAbove) grade = "B";
            else grade = "C";

            patterns.push({
              type: "bullish_BnR",
              breakIndex: brk.index,
              retestIndex: rt.index,
              level: lvl.price,
              retestRejection: rejection,
              holdingAbove,
              grade,
            });
            break; // take first retest
          }
        }
      }

      // Bearish break: prev close above, break close below
      if (lvl.type === "support" && prev.close > lvl.price && brk.close < lvl.price - tol) {
        for (let j = i + 1; j < Math.min(i + 10, data.length); j++) {
          const rt = data[j];
          if (rt.high >= lvl.price - tol && rt.high <= lvl.price + tol) {
            const uwk = upperWick(rt);
            const body = bodySize(rt);
            const range = candleRange(rt);
            const rejection: "wick" | "small_body" | "weak" =
              uwk > body * 1.5 ? "wick" : range > 0 && body / range < 0.3 ? "small_body" : "weak";
            const holdingBelow = rt.close < lvl.price;

            let grade: PatternGrade;
            if (holdingBelow && rejection === "wick" && isBearish(rt)) grade = "A";
            else if (holdingBelow && rejection !== "weak") grade = "B";
            else if (holdingBelow) grade = "B";
            else grade = "C";

            patterns.push({
              type: "bearish_BnR",
              breakIndex: brk.index,
              retestIndex: rt.index,
              level: lvl.price,
              retestRejection: rejection,
              holdingAbove: !holdingBelow,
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
