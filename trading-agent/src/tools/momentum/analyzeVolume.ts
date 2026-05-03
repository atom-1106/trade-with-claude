/**
 * F1. AnalyzeVolume
 *
 * Volume is the TRUTH behind price. Price can lie (inducement, fake breakouts),
 * but volume doesn't. A pro trader always checks volume to confirm or deny
 * what price is showing.
 *
 * Key rules:
 * - BOS with low volume = TRAP (inducement)
 * - Breakout with high volume = REAL
 * - Volume climax (>3x avg) at a zone = reversal incoming (institutions filling)
 * - Volume dry-up (<0.5x avg) = nobody's interested, avoid
 */

import type { OHLC, VolumeData } from "../../types.js";
import { sma } from "../../utils.js";
import { MarketContext, volumeClimaxRatio, volumeDryUpRatio } from "../context/marketContext.js";

export interface AnalyzeVolumeInput {
  candles: OHLC[];
  timeframe: string;
  lookbackAvg: number; // default: 20
  /** Optional regime-adaptive parameter source. When provided, the climax
   *  ratio scales 2.5–4.0 and dryUp scales 0.4–0.6 with vol percentile. */
  ctx?: MarketContext;
}

export interface AnalyzeVolumeOutput extends VolumeData {
  volumeAtLastBreak: number;
  breakVolumeConfirmed: boolean;
  volumeMA: number[];
}

export function analyzeVolume(input: AnalyzeVolumeInput): AnalyzeVolumeOutput {
  const { candles, timeframe, ctx } = input;
  const lookback = Math.max(5, input.lookbackAvg ?? 20);
  const climaxThreshold = ctx ? volumeClimaxRatio(ctx) : 3.0;
  const dryUpThreshold  = ctx ? volumeDryUpRatio(ctx)  : 0.5;

  if (candles.length < 2) {
    return {
      currentVolume: 0,
      averageVolume: 0,
      ratio: 0,
      trend: "flat",
      climax: false,
      dryUp: false,
      volumeAtLastBreak: 0,
      breakVolumeConfirmed: false,
      volumeMA: [],
    };
  }

  const volumes = candles.map(c => c.volume);
  const currentVolume = volumes[volumes.length - 1];

  // Moving average of volume
  const avgPeriod = Math.min(lookback, volumes.length);
  const recentVolumes = volumes.slice(-avgPeriod);
  const averageVolume = recentVolumes.reduce((a, b) => a + b, 0) / avgPeriod;

  const ratio = averageVolume > 0 ? currentVolume / averageVolume : 0;

  // Volume trend: compare recent 5 candles average vs prior 5
  let trend: "increasing" | "decreasing" | "flat" = "flat";
  if (volumes.length >= 10) {
    const recent5 = volumes.slice(-5).reduce((a, b) => a + b, 0) / 5;
    const prior5 = volumes.slice(-10, -5).reduce((a, b) => a + b, 0) / 5;
    if (prior5 > 0) {
      const change = (recent5 - prior5) / prior5;
      if (change > 0.15) trend = "increasing";
      else if (change < -0.15) trend = "decreasing";
    }
  }

  // Climax: extreme spike (regime-adaptive)
  const climax = ratio > climaxThreshold;

  // Dry-up: very low volume (regime-adaptive)
  const dryUp = ratio < dryUpThreshold;

  // Volume at last significant break (largest single candle move in recent data)
  let volumeAtLastBreak = 0;
  let breakVolumeConfirmed = false;
  if (candles.length >= 3) {
    let maxMove = 0;
    let maxMoveIdx = -1;
    // Look at the last 20 candles for the largest body (most impulsive)
    const searchStart = Math.max(0, candles.length - 20);
    for (let i = searchStart; i < candles.length; i++) {
      const body = Math.abs(candles[i].close - candles[i].open);
      if (body > maxMove) {
        maxMove = body;
        maxMoveIdx = i;
      }
    }
    if (maxMoveIdx >= 0) {
      volumeAtLastBreak = candles[maxMoveIdx].volume;
      // Break is confirmed if its volume was above average
      breakVolumeConfirmed = volumeAtLastBreak > averageVolume;
    }
  }

  // Calculate rolling volume MA for charting/reference
  const volumeMA: number[] = [];
  for (let i = 0; i < volumes.length; i++) {
    const start = Math.max(0, i - avgPeriod + 1);
    const slice = volumes.slice(start, i + 1);
    volumeMA.push(slice.reduce((a, b) => a + b, 0) / slice.length);
  }

  return {
    currentVolume,
    averageVolume,
    ratio: Math.round(ratio * 100) / 100,
    trend,
    climax,
    dryUp,
    volumeAtLastBreak,
    breakVolumeConfirmed,
    volumeMA,
  };
}
