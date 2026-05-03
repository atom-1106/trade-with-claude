/**
 * L3. TrailStopLoss — Trail SL behind structure (swing lows/highs), not fixed pips.
 */

import { SwingPoint } from "../../types.js";
import { getPipSize } from "../../utils.js";

export interface TrailStopLossInput {
  direction: "long" | "short";
  currentSL: number;
  currentPrice: number;
  ltfSwingPoints: SwingPoint[];
  atr: number;
  symbol?: string;
}

export interface TrailStopLossOutput {
  trail: boolean;
  newSL: number;
  trailingBehind: string;
  profitLocked: number;
  distanceToSL: number;
}

export function trailStopLoss(input: TrailStopLossInput): TrailStopLossOutput {
  const { direction, currentSL, currentPrice, ltfSwingPoints, atr, symbol = "EURUSD" } = input;
  const pip = getPipSize(symbol);
  const isLong = direction === "long";
  const buffer = atr * 0.2;

  // Find the last significant swing point to trail behind
  const relevantSwings = ltfSwingPoints
    .filter(sp => isLong ? sp.type === "swing_low" : sp.type === "swing_high")
    .sort((a, b) => b.index - a.index); // most recent first

  if (relevantSwings.length === 0) {
    return {
      trail: false,
      newSL: currentSL,
      trailingBehind: "No swing points available",
      profitLocked: 0,
      distanceToSL: Math.abs(currentPrice - currentSL) / pip,
    };
  }

  const lastSwing = relevantSwings[0];
  const candidateSL = isLong
    ? lastSwing.price - buffer
    : lastSwing.price + buffer;

  // Only trail in profitable direction (never move SL backward)
  const shouldTrail = isLong ? candidateSL > currentSL : candidateSL < currentSL;

  const newSL = shouldTrail ? candidateSL : currentSL;
  const profitLocked = (isLong ? newSL - currentSL : currentSL - newSL) / pip;

  return {
    trail: shouldTrail,
    newSL,
    trailingBehind: `${lastSwing.type} at ${lastSwing.price.toFixed(5)} (index ${lastSwing.index})`,
    profitLocked: Math.round(profitLocked * 10) / 10,
    distanceToSL: Math.round((Math.abs(currentPrice - newSL) / pip) * 10) / 10,
  };
}
