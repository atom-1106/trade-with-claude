/**
 * C6. DetectTrendExhaustion
 *
 * Detects when a trend is DYING even though it's technically still intact
 * (HH/HL sequence still holds, but the legs are getting shorter, wicks
 * longer, volume fading).
 *
 * A pro trader watches for these signs because entering a trend on its
 * LAST LEG is the worst timing possible. You see "bullish" and enter long,
 * but the move reverses within 2 candles.
 *
 * Exhaustion signals (each has a weight, cumulative score > 50 = exhausting):
 *   - Decreasing candle bodies (momentum fading)
 *   - Increasing wicks in trend direction (sellers/buyers appearing)
 *   - Volume declining on each push
 *   - RSI divergence
 *   - Swing compression (each leg shorter than the last)
 *   - "Long in tooth" (9+ swings in same direction)
 */

import type { OHLC, SwingPoint, VolumeData } from "../../types.js";
import { bodySize, upperWick, lowerWick, candleRange, isBullish, isBearish } from "../../utils.js";

export interface DetectTrendExhaustionInput {
  candles: OHLC[];
  swingPoints: SwingPoint[];
  trend: "bullish" | "bearish";
  rsiValues?: number[];
  volumeData?: VolumeData;
}

export interface ExhaustionSign {
  type:
    | "decreasing_bodies"
    | "increasing_wicks"
    | "rsi_divergence"
    | "volume_fading"
    | "swing_compression"
    | "long_in_tooth";
  weight: number;
  details: string;
}

export interface DetectTrendExhaustionOutput {
  exhausting: boolean;
  confidence: number; // 0-100
  signs: ExhaustionSign[];
  recommendation: "trade_normally" | "reduce_size" | "avoid_trend_direction" | "look_for_reversal";
}

export function detectTrendExhaustion(input: DetectTrendExhaustionInput): DetectTrendExhaustionOutput {
  const { candles, swingPoints, trend, rsiValues, volumeData } = input;
  const signs: ExhaustionSign[] = [];
  let totalWeight = 0;

  if (candles.length < 10 || swingPoints.length < 4) {
    return { exhausting: false, confidence: 0, signs: [], recommendation: "trade_normally" };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 1: Decreasing candle bodies
  // Compare avg body size of last 5 trend candles vs prior 5
  // ──────────────────────────────────────────────────────────────────────
  const trendCandles = candles.filter(c =>
    trend === "bullish" ? isBullish(c) : isBearish(c),
  );
  if (trendCandles.length >= 10) {
    const recent5 = trendCandles.slice(-5).map(bodySize);
    const prior5 = trendCandles.slice(-10, -5).map(bodySize);
    const recentAvg = recent5.reduce((a, b) => a + b, 0) / 5;
    const priorAvg = prior5.reduce((a, b) => a + b, 0) / 5;
    if (priorAvg > 0 && recentAvg < priorAvg * 0.65) {
      const weight = 20;
      totalWeight += weight;
      signs.push({
        type: "decreasing_bodies",
        weight,
        details: `Recent trend candle bodies avg ${recentAvg.toFixed(5)} are ${Math.round((1 - recentAvg / priorAvg) * 100)}% smaller than prior (${priorAvg.toFixed(5)})`,
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 2: Increasing wicks in trend direction
  // Bullish: upper wicks getting longer (sellers pushing back)
  // Bearish: lower wicks getting longer (buyers pushing back)
  // ──────────────────────────────────────────────────────────────────────
  if (candles.length >= 10) {
    const recent5 = candles.slice(-5);
    const prior5 = candles.slice(-10, -5);

    const getRelevantWick = trend === "bullish" ? upperWick : lowerWick;
    const recentWicks = recent5.map(getRelevantWick);
    const priorWicks = prior5.map(getRelevantWick);
    const recentAvgWick = recentWicks.reduce((a, b) => a + b, 0) / 5;
    const priorAvgWick = priorWicks.reduce((a, b) => a + b, 0) / 5;

    if (priorAvgWick > 0 && recentAvgWick > priorAvgWick * 1.5) {
      const weight = 15;
      totalWeight += weight;
      signs.push({
        type: "increasing_wicks",
        weight,
        details: `${trend === "bullish" ? "Upper" : "Lower"} wicks increasing — ${trend === "bullish" ? "sellers" : "buyers"} appearing at extremes`,
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 3: Volume fading
  // ──────────────────────────────────────────────────────────────────────
  if (volumeData && volumeData.trend === "decreasing") {
    const weight = 20;
    totalWeight += weight;
    signs.push({
      type: "volume_fading",
      weight,
      details: `Volume declining: current ratio ${volumeData.ratio}x average, trend = decreasing`,
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 4: RSI divergence
  // Bullish exhaustion: price HH but RSI LH (bearish divergence)
  // Bearish exhaustion: price LL but RSI HL (bullish divergence)
  // ──────────────────────────────────────────────────────────────────────
  if (rsiValues && rsiValues.length > 0 && swingPoints.length >= 4) {
    const relevantSwings = swingPoints.filter(s =>
      trend === "bullish" ? s.type === "swing_high" : s.type === "swing_low",
    );

    if (relevantSwings.length >= 2) {
      const last = relevantSwings[relevantSwings.length - 1];
      const prev = relevantSwings[relevantSwings.length - 2];

      // Get RSI at these swing indices (within bounds)
      const lastRSI = last.index < rsiValues.length ? rsiValues[last.index] : NaN;
      const prevRSI = prev.index < rsiValues.length ? rsiValues[prev.index] : NaN;

      if (!isNaN(lastRSI) && !isNaN(prevRSI)) {
        const priceDivergence = trend === "bullish"
          ? last.price > prev.price && lastRSI < prevRSI
          : last.price < prev.price && lastRSI > prevRSI;

        if (priceDivergence) {
          const weight = 25;
          totalWeight += weight;
          signs.push({
            type: "rsi_divergence",
            weight,
            details: `${trend === "bullish" ? "Bearish" : "Bullish"} RSI divergence: price ${trend === "bullish" ? "HH" : "LL"} but RSI ${trend === "bullish" ? "LH" : "HL"}`,
          });
        }
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 5: Swing compression (each leg shorter than the last)
  // ──────────────────────────────────────────────────────────────────────
  if (swingPoints.length >= 6) {
    const legDistances: number[] = [];
    for (let i = 1; i < swingPoints.length; i++) {
      legDistances.push(Math.abs(swingPoints[i].price - swingPoints[i - 1].price));
    }

    // Check if last 3 legs are each shorter than the one before
    if (legDistances.length >= 3) {
      const recent = legDistances.slice(-3);
      if (recent[0] > recent[1] && recent[1] > recent[2]) {
        const weight = 15;
        totalWeight += weight;
        signs.push({
          type: "swing_compression",
          weight,
          details: `Last 3 legs compressing: ${recent.map(d => d.toFixed(5)).join(" > ")} — moves getting smaller`,
        });
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Sign 6: Long in tooth (too many swings in same direction)
  // ──────────────────────────────────────────────────────────────────────
  const trendSwingCount = swingPoints.filter(s => {
    if (trend === "bullish") return s.structureLabel === "HH" || s.structureLabel === "HL";
    return s.structureLabel === "LH" || s.structureLabel === "LL";
  }).length;

  if (trendSwingCount >= 9) {
    const weight = 20;
    totalWeight += weight;
    signs.push({
      type: "long_in_tooth",
      weight,
      details: `${trendSwingCount} swings in ${trend} direction — trend extended well beyond normal duration`,
    });
  } else if (trendSwingCount >= 7) {
    const weight = 10;
    totalWeight += weight;
    signs.push({
      type: "long_in_tooth",
      weight,
      details: `${trendSwingCount} swings in ${trend} direction — trend getting old`,
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Calculate confidence and recommendation
  // ──────────────────────────────────────────────────────────────────────
  const confidence = Math.min(100, totalWeight);
  const exhausting = confidence >= 50;

  let recommendation: DetectTrendExhaustionOutput["recommendation"];
  if (confidence >= 75) recommendation = "look_for_reversal";
  else if (confidence >= 50) recommendation = "avoid_trend_direction";
  else if (confidence >= 30) recommendation = "reduce_size";
  else recommendation = "trade_normally";

  return { exhausting, confidence, signs, recommendation };
}
