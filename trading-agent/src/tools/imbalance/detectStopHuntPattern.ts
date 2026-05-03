/**
 * E5. DetectStopHuntPattern — Institutional stop hunting behavior
 *
 * Key patterns:
 *   - Judas swing: session opens in one direction (hunt), then reverses (real move)
 *   - False break + reverse: breaks above/below, holds 1-2 candles, slams back
 *   - Equal highs/lows swept + rejection
 *   - Session open fake: price moves opposite to session trend for stop hunt
 */

import { OHLC, LiquidityPool } from "../../types.js";
import { isBullish, isBearish, bodySize, priceToPips, pipToPrice } from "../../utils.js";
import { MarketContext, failedBreakoutMaxPenetrationPips } from "../context/marketContext.js";

export interface DetectStopHuntPatternInput {
  candles: OHLC[];
  timeframe: string;
  symbol: string;
  sessionOpenPrice?: number;
  liquidityPools: LiquidityPool[];
  /** Optional regime-adaptive parameter source. When provided, the
   *  "false break + reverse" max-penetration cutoff scales with ATR
   *  (~30% of ATR, 5-pip floor) instead of the legacy hardcoded 15 pips. */
  ctx?: MarketContext;
}

export interface StopHuntPattern {
  type: "judas_swing" | "false_break_reverse" | "equal_highs_swept" | "equal_lows_swept" | "trendline_stop_hunt" | "session_open_fake";
  direction: "bullish_after" | "bearish_after";
  level: number;
  confidence: number;
  entryZone: { high: number; low: number };
}

export interface DetectStopHuntPatternOutput {
  patterns: StopHuntPattern[];
}

export function detectStopHuntPattern(input: DetectStopHuntPatternInput): DetectStopHuntPatternOutput {
  const { candles, timeframe, symbol, sessionOpenPrice, liquidityPools, ctx } = input;
  const patterns: StopHuntPattern[] = [];

  if (candles.length < 5) return { patterns };

  // Regime-adaptive false-break cutoff: ~30% of ATR (5-pip floor) when ctx
  // available, else legacy 15 pips. Scales the confidence bonus too.
  const falseBreakMaxPips = ctx ? failedBreakoutMaxPenetrationPips(ctx, 15) : 15;

  const avgBody = candles.slice(-20).reduce((s, c) => s + bodySize(c), 0) / Math.min(20, candles.length);
  const last = candles[candles.length - 1];

  // Pattern 1: Judas Swing (session open fake)
  if (sessionOpenPrice !== undefined) {
    const sessionCandles = candles.slice(-10); // first candles of session
    if (sessionCandles.length >= 5) {
      // Check if first 2-3 candles went one way, then reversed
      const firstMoves = sessionCandles.slice(0, 3);
      const laterMoves = sessionCandles.slice(3);

      const firstBullish = firstMoves.filter(isBullish).length >= 2;
      const firstBearish = firstMoves.filter(isBearish).length >= 2;
      const laterBullish = laterMoves.filter(isBullish).length >= laterMoves.length * 0.6;
      const laterBearish = laterMoves.filter(isBearish).length >= laterMoves.length * 0.6;

      if (firstBullish && laterBearish) {
        const highPoint = Math.max(...firstMoves.map(c => c.high));
        patterns.push({
          type: "judas_swing",
          direction: "bearish_after",
          level: highPoint,
          confidence: 65,
          entryZone: {
            high: sessionOpenPrice,
            low: sessionOpenPrice - (highPoint - sessionOpenPrice) * 0.5,
          },
        });
      }

      if (firstBearish && laterBullish) {
        const lowPoint = Math.min(...firstMoves.map(c => c.low));
        patterns.push({
          type: "judas_swing",
          direction: "bullish_after",
          level: lowPoint,
          confidence: 65,
          entryZone: {
            high: sessionOpenPrice + (sessionOpenPrice - lowPoint) * 0.5,
            low: sessionOpenPrice,
          },
        });
      }
    }
  }

  // Pattern 2: False break + reverse
  for (let i = candles.length - 5; i < candles.length - 1; i++) {
    if (i < 0) continue;
    const c = candles[i];
    const next = candles[i + 1];

    // Find a recent high to break above
    const recentHigh = Math.max(...candles.slice(Math.max(0, i - 20), i).map(c => c.high));
    const recentLow = Math.min(...candles.slice(Math.max(0, i - 20), i).map(c => c.low));

    // False break above
    if (c.high > recentHigh && next.close < recentHigh) {
      const penetration = priceToPips(c.high - recentHigh, symbol);
      if (penetration < falseBreakMaxPips) { // marginal break (regime-adaptive)
        patterns.push({
          type: "false_break_reverse",
          direction: "bearish_after",
          level: recentHigh,
          confidence: 60 + Math.min(20, falseBreakMaxPips - penetration),
          entryZone: {
            high: recentHigh,
            low: recentHigh - pipToPrice(10, symbol),
          },
        });
      }
    }

    // False break below
    if (c.low < recentLow && next.close > recentLow) {
      const penetration = priceToPips(recentLow - c.low, symbol);
      if (penetration < falseBreakMaxPips) {
        patterns.push({
          type: "false_break_reverse",
          direction: "bullish_after",
          level: recentLow,
          confidence: 60 + Math.min(20, falseBreakMaxPips - penetration),
          entryZone: {
            high: recentLow + pipToPrice(10, symbol),
            low: recentLow,
          },
        });
      }
    }
  }

  // Pattern 3: Equal highs/lows swept by pools
  for (const pool of liquidityPools) {
    if (pool.equalPoints < 2 || pool.swept) continue;

    // Check if recently swept in the last few candles
    const recentCandles = candles.slice(-5);
    for (const c of recentCandles) {
      if (pool.type === "buyside" && c.high > pool.level && c.close < pool.level) {
        patterns.push({
          type: "equal_highs_swept",
          direction: "bearish_after",
          level: pool.level,
          confidence: 55 + pool.equalPoints * 5,
          entryZone: {
            high: pool.level,
            low: pool.level - getPipSize(symbol) * 15,
          },
        });
        break;
      }
      if (pool.type === "sellside" && c.low < pool.level && c.close > pool.level) {
        patterns.push({
          type: "equal_lows_swept",
          direction: "bullish_after",
          level: pool.level,
          confidence: 55 + pool.equalPoints * 5,
          entryZone: {
            high: pool.level + getPipSize(symbol) * 15,
            low: pool.level,
          },
        });
        break;
      }
    }
  }

  return { patterns };
}

function getPipSize(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  if (s.includes("XAU")) return 0.1;
  return 0.0001;
}
