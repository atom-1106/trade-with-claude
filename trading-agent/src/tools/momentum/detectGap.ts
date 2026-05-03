/**
 * F7. DetectGap — Session, weekend, news, and intraday gaps
 *
 * Gaps are statistically likely to fill (70-80%).
 * A weekend gap through your zone destroys it. Monday open in a zone that
 * no longer exists = instant loss.
 */

import { OHLC } from "../../types.js";
import { priceToPips, candleRange } from "../../utils.js";

export interface DetectGapInput {
  candles: OHLC[];
  symbol: string;
  timeframe: string;
}

export interface Gap {
  type: "session_gap" | "weekend_gap" | "news_gap" | "intraday_gap";
  direction: "gap_up" | "gap_down";
  gapHigh: number;
  gapLow: number;
  gapSize: number;
  filled: boolean;
  fillPercent: number;
  fillProbability: number;
}

export interface DetectGapOutput {
  gaps: Gap[];
}

export function detectGap(input: DetectGapInput): DetectGapOutput {
  const { candles, symbol, timeframe } = input;
  const gaps: Gap[] = [];

  if (candles.length < 2) return { gaps };

  const avgRange = candles.slice(-20).reduce((s, c) => s + candleRange(c), 0) /
    Math.min(20, candles.length);

  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];

    // Gap up: current open > previous high
    if (curr.open > prev.high) {
      const gapLow = prev.high;
      const gapHigh = curr.open;
      const gapSizePrice = gapHigh - gapLow;
      const gapSize = priceToPips(gapSizePrice, symbol);

      // Only count significant gaps
      if (gapSizePrice < avgRange * 0.5) continue;

      const gapType = classifyGapType(prev, curr, gapSizePrice, avgRange, timeframe);
      const { filled, fillPercent } = checkGapFill(candles, i, gapHigh, gapLow, "gap_up");

      gaps.push({
        type: gapType,
        direction: "gap_up",
        gapHigh,
        gapLow,
        gapSize,
        filled,
        fillPercent,
        fillProbability: getGapFillProbability(gapType),
      });
    }

    // Gap down: current open < previous low
    if (curr.open < prev.low) {
      const gapHigh = prev.low;
      const gapLow = curr.open;
      const gapSizePrice = gapHigh - gapLow;
      const gapSize = priceToPips(gapSizePrice, symbol);

      if (gapSizePrice < avgRange * 0.5) continue;

      const gapType = classifyGapType(prev, curr, gapSizePrice, avgRange, timeframe);
      const { filled, fillPercent } = checkGapFill(candles, i, gapHigh, gapLow, "gap_down");

      gaps.push({
        type: gapType,
        direction: "gap_down",
        gapHigh,
        gapLow,
        gapSize,
        filled,
        fillPercent,
        fillProbability: getGapFillProbability(gapType),
      });
    }
  }

  return { gaps };
}

function classifyGapType(
  prev: OHLC,
  curr: OHLC,
  gapSize: number,
  avgRange: number,
  timeframe: string,
): Gap["type"] {
  const prevTime = new Date(prev.timestamp);
  const currTime = new Date(curr.timestamp);
  const hoursDiff = (currTime.getTime() - prevTime.getTime()) / 3600000;

  // Weekend gap: > 48 hours between candles
  if (hoursDiff > 48) return "weekend_gap";

  // Session gap: > 2 hours for intraday TFs
  if (hoursDiff > 2 && timeframe.includes("min")) return "session_gap";

  // News gap: exceptionally large (> 3x average range)
  if (gapSize > avgRange * 3) return "news_gap";

  return "intraday_gap";
}

function checkGapFill(
  candles: OHLC[],
  gapIndex: number,
  gapHigh: number,
  gapLow: number,
  direction: "gap_up" | "gap_down",
): { filled: boolean; fillPercent: number } {
  const gapRange = gapHigh - gapLow;
  if (gapRange <= 0) return { filled: true, fillPercent: 100 };

  let maxFill = 0;
  for (let j = gapIndex; j < candles.length; j++) {
    const c = candles[j];
    if (direction === "gap_up") {
      // To fill a gap up, price needs to come back down to gapLow
      if (c.low < gapHigh) {
        const fill = gapHigh - Math.max(c.low, gapLow);
        maxFill = Math.max(maxFill, fill);
      }
    } else {
      // To fill a gap down, price needs to come back up to gapHigh
      if (c.high > gapLow) {
        const fill = Math.min(c.high, gapHigh) - gapLow;
        maxFill = Math.max(maxFill, fill);
      }
    }
  }

  const fillPercent = Math.min(100, Math.round((maxFill / gapRange) * 100));
  return { filled: fillPercent >= 95, fillPercent };
}

function getGapFillProbability(type: Gap["type"]): number {
  switch (type) {
    case "weekend_gap": return 75;
    case "session_gap": return 70;
    case "news_gap": return 60; // news gaps less likely to fill quickly
    case "intraday_gap": return 80;
  }
}
