/**
 * F5. CalculateATR (Average True Range)
 *
 * Measures volatility — the average price movement per candle.
 * Used by virtually every other tool: SL placement, overextension detection,
 * abnormal volatility checks, position sizing validation.
 *
 * A pro trader uses ATR to:
 * - Size stops (SL = zone edge + ATR buffer)
 * - Detect squeezes (ATR contracting → breakout imminent)
 * - Validate breakouts (move > 1.5× ATR = impulsive)
 * - Filter noise (move < 0.5× ATR = insignificant)
 */

import type { OHLC, ATRResult } from "../../types.js";
import { trueRange, percentileRank, priceToPips } from "../../utils.js";

export interface CalculateATRInput {
  candles: OHLC[];
  period: number;    // default: 14
  symbol?: string;   // for pip conversion
}

export function calculateATR(input: CalculateATRInput): ATRResult {
  const { candles, symbol = "EUR/USD" } = input;
  const period = Math.max(2, input.period ?? 14);

  if (candles.length < period + 1) {
    return {
      atr: 0,
      atrPips: 0,
      percentile: 50,
      expanding: false,
      contracting: false,
    };
  }

  // Calculate True Range for each candle
  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    trueRanges.push(trueRange(candles[i], candles[i - 1].close));
  }

  // Calculate ATR using Wilder's smoothing method (not SMA)
  // First ATR = SMA of first `period` true ranges
  let atr = 0;
  for (let i = 0; i < period; i++) {
    atr += trueRanges[i];
  }
  atr /= period;

  // Subsequent ATR values using Wilder's smoothing
  const atrHistory: number[] = [atr];
  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
    atrHistory.push(atr);
  }

  // Current ATR is the last value
  const currentATR = atr;
  const atrPips = priceToPips(currentATR, symbol);

  // Percentile: where does current ATR sit relative to its own history?
  const percentile = atrHistory.length > 10
    ? percentileRank(currentATR, atrHistory)
    : 50;

  // Expanding or contracting: compare last 5 ATR values trend
  let expanding = false;
  let contracting = false;
  if (atrHistory.length >= 5) {
    const recent = atrHistory.slice(-5);
    let risingCount = 0;
    let fallingCount = 0;
    for (let i = 1; i < recent.length; i++) {
      if (recent[i] > recent[i - 1]) risingCount++;
      else if (recent[i] < recent[i - 1]) fallingCount++;
    }
    expanding = risingCount >= 3;
    contracting = fallingCount >= 3;
  }

  return {
    atr: currentATR,
    atrPips,
    percentile: Math.round(percentile),
    expanding,
    contracting,
  };
}
