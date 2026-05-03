/**
 * L2. ManageBreakeven — Move SL to breakeven + spread buffer after 1R.
 * Key: NOT exact entry. For long: entry + spread + 1 pip buffer.
 */

import { getPipSize } from "../../utils.js";

export interface ManageBreakevenInput {
  entryPrice: number;
  direction: "long" | "short";
  currentPrice: number;
  stopLoss: number;
  spread: number;
  oneR: number; // distance in price equal to original risk
  symbol?: string;
}

export interface ManageBreakevenOutput {
  moveToBreakeven: boolean;
  newSL: number;
  reason: string;
  profitLocked: number;
}

export function manageBreakeven(input: ManageBreakevenInput): ManageBreakevenOutput {
  const { entryPrice, direction, currentPrice, stopLoss, spread, oneR, symbol = "EURUSD" } = input;
  const pip = getPipSize(symbol);
  const isLong = direction === "long";

  // Check if price has reached 1R profit
  const profitDistance = isLong ? currentPrice - entryPrice : entryPrice - currentPrice;
  const reached1R = profitDistance >= oneR;

  if (!reached1R) {
    return {
      moveToBreakeven: false,
      newSL: stopLoss,
      reason: `Price has not yet reached 1R (${profitDistance.toFixed(5)} / ${oneR.toFixed(5)})`,
      profitLocked: 0,
    };
  }

  // New SL = entry + spread + 1 pip buffer (long) or entry - spread - 1 pip (short)
  const buffer = spread * pip + pip;
  const newSL = isLong ? entryPrice + buffer : entryPrice - buffer;
  const profitLocked = isLong ? (newSL - stopLoss) / pip : (stopLoss - newSL) / pip;

  return {
    moveToBreakeven: true,
    newSL,
    reason: `Price reached 1R. Moving SL to ${newSL.toFixed(5)} (entry + spread + 1 pip buffer)`,
    profitLocked: Math.round(profitLocked * 10) / 10,
  };
}
