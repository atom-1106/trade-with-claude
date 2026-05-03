/**
 * C7. DetectRangeExtreme
 *
 * When the market is ranging, the ONLY edge is trading at the extremes.
 * Buying in the middle of a range = coin flip. A pro trader ONLY trades
 * at the upper 20% (sell) or lower 20% (buy) of a range.
 */

import type { OHLC } from "../../types.js";

export interface DetectRangeExtremeInput {
  candles: OHLC[];
  rangeHigh: number;
  rangeLow: number;
  currentPrice: number;
}

export interface DetectRangeExtremeOutput {
  position: "upper_extreme" | "upper_half" | "middle" | "lower_half" | "lower_extreme";
  percentInRange: number;
  distanceToHigh: number;
  distanceToLow: number;
  tradeable: boolean;
  direction: "sell" | "buy" | "none";
  edgeDistance: number;
}

export function detectRangeExtreme(input: DetectRangeExtremeInput): DetectRangeExtremeOutput {
  const { rangeHigh, rangeLow, currentPrice } = input;
  const rangeWidth = rangeHigh - rangeLow;

  if (rangeWidth <= 0) {
    return {
      position: "middle",
      percentInRange: 50,
      distanceToHigh: 0,
      distanceToLow: 0,
      tradeable: false,
      direction: "none",
      edgeDistance: 0,
    };
  }

  const percentInRange = ((currentPrice - rangeLow) / rangeWidth) * 100;
  const distanceToHigh = rangeHigh - currentPrice;
  const distanceToLow = currentPrice - rangeLow;

  let position: DetectRangeExtremeOutput["position"];
  let direction: "sell" | "buy" | "none";
  let tradeable: boolean;

  if (percentInRange >= 80) {
    position = "upper_extreme";
    direction = "sell";
    tradeable = true;
  } else if (percentInRange >= 60) {
    position = "upper_half";
    direction = "none";
    tradeable = false;
  } else if (percentInRange >= 40) {
    position = "middle";
    direction = "none";
    tradeable = false;
  } else if (percentInRange >= 20) {
    position = "lower_half";
    direction = "none";
    tradeable = false;
  } else {
    position = "lower_extreme";
    direction = "buy";
    tradeable = true;
  }

  const edgeDistance = Math.min(distanceToHigh, distanceToLow);

  return {
    position,
    percentInRange: Math.round(percentInRange * 10) / 10,
    distanceToHigh,
    distanceToLow,
    tradeable,
    direction,
    edgeDistance,
  };
}
