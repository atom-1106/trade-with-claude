/**
 * L1. ValidateSetup — Continuous check: is the setup still valid?
 */

import { Zone, TrendResult, BOSResult } from "../../types.js";

export interface ValidateSetupInput {
  setupId: string;
  direction: "long" | "short";
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  currentPrice: number;
  activeZones: Zone[];
  currentTrend: TrendResult;
  entryZoneId?: string;
}

export interface ValidateSetupOutput {
  valid: boolean;
  structureIntact: boolean;
  zoneIntact: boolean;
  rrStillValid: boolean;
  priceInRange: boolean;
  reason?: string;
  action: "hold" | "tighten_sl" | "exit_immediately";
}

export function validateSetup(input: ValidateSetupInput): ValidateSetupOutput {
  const { direction, entryPrice, stopLoss, takeProfit, currentPrice, activeZones, currentTrend, entryZoneId } = input;
  const isLong = direction === "long";

  // Structure intact: trend still supports direction
  const structureIntact = (isLong && currentTrend.trend !== "bearish") ||
    (!isLong && currentTrend.trend !== "bullish");

  // Zone intact: entry zone still active
  const zoneIntact = !entryZoneId || activeZones.some(z => z.id === entryZoneId && z.status === "ACTIVE");

  // RR still valid
  const remainingReward = isLong ? takeProfit - currentPrice : currentPrice - takeProfit;
  const currentRisk = isLong ? currentPrice - stopLoss : stopLoss - currentPrice;
  const rrStillValid = currentRisk > 0 && (remainingReward / currentRisk) >= 1.0;

  // Price still inside the trade envelope (between SL and TP).
  // The previous implementation allowed `currentPrice < takeProfit * 1.1`,
  // which on EURUSD = 1.10×1.10 = 1.21 — i.e. effectively unlimited overshoot.
  // Correct semantics: once price reaches/exceeds TP, the trade is at/past
  // target — we must exit, not "hold because still in range".
  const tpReached = isLong ? currentPrice >= takeProfit : currentPrice <= takeProfit;
  const slReached = isLong ? currentPrice <= stopLoss : currentPrice >= stopLoss;
  const priceInRange = !tpReached && !slReached;

  let action: "hold" | "tighten_sl" | "exit_immediately";
  if (tpReached || slReached) action = "exit_immediately";
  else if (!structureIntact) action = "exit_immediately";
  else if (!zoneIntact || !rrStillValid) action = "tighten_sl";
  else action = "hold";

  const valid = structureIntact && priceInRange;
  const reasons: string[] = [];
  if (tpReached) reasons.push("Take profit reached — exit");
  if (slReached) reasons.push("Stop loss reached — exit");
  if (!structureIntact) reasons.push("Structure broken against trade direction");
  if (!zoneIntact) reasons.push("Entry zone invalidated");
  if (!rrStillValid) reasons.push("RR no longer valid");

  return {
    valid,
    structureIntact,
    zoneIntact,
    rrStillValid,
    priceInRange,
    reason: reasons.length > 0 ? reasons.join("; ") : undefined,
    action,
  };
}
