/**
 * C8. DetectOverextension
 *
 * Detects when price has moved too far without a pullback.
 * Even in a perfectly valid trend, entering AFTER a big move
 * = getting hit by the natural retracement.
 *
 * Hard rules:
 *   - Distance since last pullback > 3× ATR → overextended
 *   - Candles since pullback > 2× average pullback frequency → overextended
 */

import type { OHLC, SwingPoint } from "../../types.js";
import { priceToPips } from "../../utils.js";
import { MarketContext, overextendedAtrMultiple, chasingAtrMultiple } from "../context/marketContext.js";

export interface DetectOverextensionInput {
  candles: OHLC[];
  swingPoints: SwingPoint[];
  trend: "bullish" | "bearish";
  atr: number;
  symbol?: string;
  /** Optional regime-adaptive parameter source. When provided, the
   *  overextension/chasing ATR multiples scale with volatility percentile
   *  (squeeze → 2.5/3.5, normal → 3.0/4.0, expansion → 3.5/4.5). */
  ctx?: MarketContext;
}

export interface DetectOverextensionOutput {
  overextended: boolean;
  distanceSinceLastPullback: number; // pips
  averagePullbackFrequency: number;  // candles between pullbacks
  candlesSinceLastPullback: number;
  atrMultiple: number;
  recommendation: "enter_now" | "wait_for_pullback" | "price_is_chasing";
}

export function detectOverextension(input: DetectOverextensionInput): DetectOverextensionOutput {
  const { candles, swingPoints, trend, atr, symbol = "EUR/USD", ctx } = input;
  const overextendThreshold = ctx ? overextendedAtrMultiple(ctx) : 3;
  const chasingThreshold    = ctx ? chasingAtrMultiple(ctx)    : 4;

  if (candles.length < 5 || swingPoints.length < 3 || atr <= 0) {
    return {
      overextended: false,
      distanceSinceLastPullback: 0,
      averagePullbackFrequency: 0,
      candlesSinceLastPullback: 0,
      atrMultiple: 0,
      recommendation: "enter_now",
    };
  }

  // Find pullback points (counter-trend swings)
  // Bullish: pullback = swing low (price retraced before continuing up)
  // Bearish: pullback = swing high
  const pullbackSwings = swingPoints.filter(s =>
    trend === "bullish" ? s.type === "swing_low" : s.type === "swing_high",
  );

  // Calculate average pullback frequency (candles between pullbacks)
  let avgPullbackFreq = 0;
  if (pullbackSwings.length >= 2) {
    const gaps: number[] = [];
    for (let i = 1; i < pullbackSwings.length; i++) {
      gaps.push(pullbackSwings[i].index - pullbackSwings[i - 1].index);
    }
    avgPullbackFreq = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  }

  // Candles since last pullback
  const lastPullback = pullbackSwings[pullbackSwings.length - 1];
  const lastCandle = candles[candles.length - 1];
  const candlesSinceLastPullback = lastPullback
    ? candles.length - 1 - lastPullback.index
    : candles.length;

  // Price distance since last pullback
  let distanceSinceLastPullback = 0;
  if (lastPullback) {
    if (trend === "bullish") {
      distanceSinceLastPullback = lastCandle.close - lastPullback.price;
    } else {
      distanceSinceLastPullback = lastPullback.price - lastCandle.close;
    }
  }
  const distancePips = priceToPips(Math.max(0, distanceSinceLastPullback), symbol);

  // ATR multiple of the distance
  const atrMultiple = atr > 0 ? distanceSinceLastPullback / atr : 0;

  // Overextension detection
  const overextendedByDistance = atrMultiple > overextendThreshold;
  const overextendedByTime = avgPullbackFreq > 0 && candlesSinceLastPullback > avgPullbackFreq * 2;
  const overextended = overextendedByDistance || overextendedByTime;

  let recommendation: DetectOverextensionOutput["recommendation"];
  if (atrMultiple > chasingThreshold || (overextendedByDistance && overextendedByTime)) {
    recommendation = "price_is_chasing";
  } else if (overextended) {
    recommendation = "wait_for_pullback";
  } else {
    recommendation = "enter_now";
  }

  return {
    overextended,
    distanceSinceLastPullback: distancePips,
    averagePullbackFrequency: Math.round(avgPullbackFreq),
    candlesSinceLastPullback,
    atrMultiple: Math.round(atrMultiple * 100) / 100,
    recommendation,
  };
}
