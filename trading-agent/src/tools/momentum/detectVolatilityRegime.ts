/**
 * F6. DetectVolatilityRegime — Classify the current volatility state
 *
 * squeeze → breakout imminent (trade breakouts)
 * expansion → move in progress (trade pullbacks)
 * normal → standard strategy
 * extreme → news/crash (wait for settlement)
 */

import { OHLC } from "../../types.js";
import { sma, stdDev } from "../../utils.js";

export interface DetectVolatilityRegimeInput {
  candles: OHLC[];
  atr: number;
  bollingerPeriod?: number;
  bollingerStdDev?: number;
}

export interface DetectVolatilityRegimeOutput {
  regime: "squeeze" | "expansion" | "normal" | "extreme";
  bollingerWidth: number;
  bollingerWidthPercentile: number;
  squeezing: boolean;
  expanding: boolean;
  recommendation: "trade_breakouts" | "trade_pullbacks" | "trade_range" | "wait";
}

export function detectVolatilityRegime(input: DetectVolatilityRegimeInput): DetectVolatilityRegimeOutput {
  const {
    candles,
    atr,
    bollingerPeriod = 20,
    bollingerStdDev: bbStd = 2,
  } = input;

  if (candles.length < bollingerPeriod + 10) {
    return {
      regime: "normal", bollingerWidth: 0, bollingerWidthPercentile: 50,
      squeezing: false, expanding: false, recommendation: "trade_pullbacks",
    };
  }

  const closes = candles.map(c => c.close);

  // Calculate Bollinger Bandwidth over time
  const widths: number[] = [];
  for (let i = bollingerPeriod - 1; i < closes.length; i++) {
    const slice = closes.slice(i - bollingerPeriod + 1, i + 1);
    const mean = sma(slice, bollingerPeriod);
    const sd = stdDev(slice);
    const upper = mean + bbStd * sd;
    const lower = mean - bbStd * sd;
    const width = mean > 0 ? (upper - lower) / mean * 100 : 0;
    widths.push(width);
  }

  const currentWidth = widths[widths.length - 1];

  // Percentile rank of current width
  const sorted = [...widths].sort((a, b) => a - b);
  const rank = sorted.findIndex(w => w >= currentWidth);
  const bollingerWidthPercentile = Math.round((rank / sorted.length) * 100);

  // Squeeze/expansion: compare avg of first two vs last two of the recent window.
  // Requiring a meaningful (≥5%) change prevents flat sequences from triggering
  // BOTH flags and prevents slowly-drifting sequences from being mislabelled.
  const recentWidths = widths.slice(-5);
  let squeezing = false;
  let expanding = false;
  if (recentWidths.length >= 5) {
    const head = (recentWidths[0] + recentWidths[1]) / 2;
    const tail = (recentWidths[recentWidths.length - 2] + recentWidths[recentWidths.length - 1]) / 2;
    if (head > 0) {
      squeezing = tail < head * 0.95;
      expanding = tail > head * 1.05;
    }
  }

  // Classify regime
  let regime: DetectVolatilityRegimeOutput["regime"];
  let recommendation: DetectVolatilityRegimeOutput["recommendation"];

  if (bollingerWidthPercentile <= 15 || squeezing) {
    regime = "squeeze";
    recommendation = "trade_breakouts";
  } else if (bollingerWidthPercentile >= 90) {
    regime = "extreme";
    recommendation = "wait";
  } else if (expanding && bollingerWidthPercentile >= 60) {
    regime = "expansion";
    recommendation = "trade_pullbacks";
  } else {
    regime = "normal";
    recommendation = "trade_pullbacks";
  }

  return {
    regime,
    bollingerWidth: currentWidth,
    bollingerWidthPercentile,
    squeezing,
    expanding,
    recommendation,
  };
}
