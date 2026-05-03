/**
 * C3. DetectBOS (Break of Structure)
 *
 * BOS = trend continuation confirmation. Price breaks the last swing high (bullish)
 * or swing low (bearish), confirming the trend is still alive.
 *
 * CRITICAL: A BOS without volume is the #1 trap in trading.
 * Smart money pushes price past the last high, triggers breakout buyers' stops,
 * then reverses. This is called "inducement."
 *
 * Break types (in order of reliability):
 *   impulsive: large body, small wicks, high volume → very reliable
 *   strong: good body, moderate volume → reliable
 *   weak: small body, average volume → questionable
 *   marginal: barely broke by 1-2 pips → likely inducement, DO NOT TRUST
 *
 * Close-based breaks > wick-based breaks (body closed beyond = committed)
 */

import type { OHLC, SwingPoint, BOSResult, BreakType, BreakStrength, VolumeData } from "../../types.js";
import { bodySize, candleRange, priceToPips } from "../../utils.js";
import { MarketContext, marginalBreakPips } from "../context/marketContext.js";

export interface DetectBOSInput {
  swingPoints: SwingPoint[];
  candles: OHLC[];
  currentTrend: "bullish" | "bearish";
  volumeData?: VolumeData;
  symbol?: string;
  /** Optional regime-adaptive parameter source. When provided, the
   *  "marginal break" threshold (default 3 pips) becomes ~15% of ATR. */
  ctx?: MarketContext;
}

export function detectBOS(input: DetectBOSInput): BOSResult {
  const { swingPoints, candles, currentTrend, volumeData, symbol = "EUR/USD", ctx } = input;
  const marginalThreshold = ctx ? marginalBreakPips(ctx) : 3;

  const noDetection: BOSResult = {
    detected: false,
    direction: currentTrend,
    breakLevel: 0,
    breakCandle: { index: -1, time: "", close: 0 },
    breakType: "close_above",
    volumeConfirmed: false,
    breakStrength: "marginal",
    potentialInducement: false,
  };

  if (swingPoints.length < 2 || candles.length < 3) return noDetection;

  // Get the relevant swing to break
  // Bullish BOS: price closes above the last swing HIGH
  // Bearish BOS: price closes below the last swing LOW
  let targetSwing: SwingPoint | null = null;

  if (currentTrend === "bullish") {
    // Find the most recent major swing high
    const highSwings = swingPoints
      .filter(s => s.type === "swing_high")
      .sort((a, b) => b.index - a.index);
    targetSwing = highSwings[0] ?? null;
  } else {
    // Find the most recent major swing low
    const lowSwings = swingPoints
      .filter(s => s.type === "swing_low")
      .sort((a, b) => b.index - a.index);
    targetSwing = lowSwings[0] ?? null;
  }

  if (!targetSwing) return noDetection;

  // Search candles AFTER the target swing for a break
  const breakLevel = targetSwing.price;
  const searchStart = targetSwing.index + 1;

  for (let i = Math.max(searchStart, 0); i < candles.length; i++) {
    const candle = candles[i];
    let breakType: BreakType | null = null;

    if (currentTrend === "bullish") {
      if (candle.close > breakLevel) {
        breakType = "close_above";
      } else if (candle.high > breakLevel && candle.close <= breakLevel) {
        breakType = "wick_above";
      }
    } else {
      if (candle.close < breakLevel) {
        breakType = "close_below";
      } else if (candle.low < breakLevel && candle.close >= breakLevel) {
        breakType = "wick_below";
      }
    }

    if (breakType) {
      const isWickOnly = breakType === "wick_above" || breakType === "wick_below";

      // ──────────────────────────────────────────────────────────────
      // Wick-only break = liquidity sweep, NOT a confirmed BOS.
      // Smart money runs stops above/below the swing then reverses.
      // We surface this as `liquiditySweep` and return detected:false so
      // continuation consumers don't treat it as trend confirmation.
      // ──────────────────────────────────────────────────────────────
      if (isWickOnly) {
        return {
          detected: false,
          direction: currentTrend,
          breakLevel,
          breakCandle: { index: i, time: candle.timestamp, close: candle.close },
          breakType,
          volumeConfirmed: volumeData ? !volumeData.dryUp && volumeData.ratio >= 1.0 : false,
          breakStrength: "marginal",
          potentialInducement: true,
          liquiditySweep: true,
        };
      }

      // ──────────────────────────────────────────────────────────────
      // Assess break strength (close-based breaks only past this point)
      // ──────────────────────────────────────────────────────────────
      const breakCandleBody = bodySize(candle);
      const breakCandleRange = candleRange(candle);
      const bodyRatio = breakCandleRange > 0 ? breakCandleBody / breakCandleRange : 0;

      // Calculate average body size for context
      const recentBodies: number[] = [];
      const start = Math.max(0, i - 20);
      for (let j = start; j < i; j++) {
        recentBodies.push(bodySize(candles[j]));
      }
      const avgBody = recentBodies.length > 0
        ? recentBodies.reduce((a, b) => a + b, 0) / recentBodies.length
        : breakCandleBody;

      const bodyMultiple = avgBody > 0 ? breakCandleBody / avgBody : 1;

      // How far past the level?
      const penetration = currentTrend === "bullish"
        ? candle.close - breakLevel
        : breakLevel - candle.close;
      const penetrationPips = priceToPips(penetration, symbol);

      // Volume check
      const volumeConfirmed = volumeData
        ? !volumeData.dryUp && volumeData.ratio >= 1.0
        : false;

      // Break strength classification (close-based only here)
      let breakStrength: BreakStrength;
      if (
        bodyRatio >= 0.7 &&          // strong body (>70% of range)
        bodyMultiple >= 2.0 &&       // 2x average body
        volumeConfirmed              // volume above average
      ) {
        breakStrength = "impulsive";
      } else if (
        bodyRatio >= 0.5 &&
        bodyMultiple >= 1.2
      ) {
        breakStrength = "strong";
      } else if (penetrationPips <= marginalThreshold) {
        breakStrength = "marginal";  // barely broke → very suspicious
      } else {
        breakStrength = "weak";
      }

      // Inducement detection — marginal close breaks are still suspicious.
      const potentialInducement =
        breakStrength === "marginal" ||
        (breakStrength === "weak" && !volumeConfirmed);

      return {
        detected: true,
        direction: currentTrend,
        breakLevel,
        breakCandle: {
          index: i,
          time: candle.timestamp,
          close: candle.close,
        },
        breakType,
        volumeConfirmed,
        breakStrength,
        potentialInducement,
      };
    }
  }

  return noDetection;
}
