/**
 * D7. DetectMitigationBlock — Zones that have flipped role
 *
 * Broken support → now resistance. Broken resistance → now support.
 * This is one of the most reliable patterns in price action.
 * The retest of the flip confirms it's real.
 */

import { OHLC, Zone } from "../../types.js";
import { isBullish, isBearish } from "../../utils.js";

export interface DetectMitigationBlockInput {
  brokenZone: Zone;
  candles: OHLC[];
  breakDirection: "bullish" | "bearish";
  /** Phase 6 D4 (2026-05-17): minutes window for `polarityFlippedRecentlyAt`.
   *  Defaults to 60. The break is "recent" when (last candle ts − break ts)
   *  is within this window. */
  recentWindowMinutes?: number;
}

export interface MitigationBlock {
  type: "broken_support_as_resistance" | "broken_resistance_as_support";
  zoneHigh: number;
  zoneLow: number;
  breakCandle: { index: number; time: string };
  retestOccurred: boolean;
  retestRejected: boolean;
  strength: number;
  /** Phase 6 D4 (2026-05-17): ISO timestamp of the break candle when the
   *  flip occurred within `recentWindowMinutes` of the last candle in the
   *  input; null otherwise. The LLM treats non-null as a soft-positive
   *  signal (high-EV mitigation entry candidate). */
  polarityFlippedRecentlyAt: string | null;
  /** Phase 6 D4: minutes between the break candle and the last candle. */
  breakAgeMinutes: number | null;
}

export interface DetectMitigationBlockOutput {
  mitigationBlock: MitigationBlock | null;
}

export function detectMitigationBlock(input: DetectMitigationBlockInput): DetectMitigationBlockOutput {
  const { brokenZone, candles, breakDirection } = input;

  if (candles.length < 3) return { mitigationBlock: null };

  // Find the break candle
  let breakIndex = -1;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (breakDirection === "bullish" && c.close > brokenZone.high) {
      breakIndex = i;
      break;
    }
    if (breakDirection === "bearish" && c.close < brokenZone.low) {
      breakIndex = i;
      break;
    }
  }

  if (breakIndex === -1) return { mitigationBlock: null };

  const type: MitigationBlock["type"] = breakDirection === "bullish"
    ? "broken_resistance_as_support"
    : "broken_support_as_resistance";

  // Look for retest after the break
  let retestOccurred = false;
  let retestRejected = false;

  for (let i = breakIndex + 1; i < candles.length; i++) {
    const c = candles[i];

    if (breakDirection === "bullish") {
      // Broken resistance → now support. Price should come back down and bounce
      if (c.low <= brokenZone.high && c.low >= brokenZone.low) {
        retestOccurred = true;
        // Check if it rejected (closed above the zone)
        if (c.close > brokenZone.high) {
          retestRejected = true;
        }
        // Also check next candle for rejection
        if (i + 1 < candles.length && isBullish(candles[i + 1]) && candles[i + 1].close > brokenZone.high) {
          retestRejected = true;
        }
        break;
      }
    } else {
      // Broken support → now resistance. Price comes back up and gets rejected
      if (c.high >= brokenZone.low && c.high <= brokenZone.high) {
        retestOccurred = true;
        if (c.close < brokenZone.low) {
          retestRejected = true;
        }
        if (i + 1 < candles.length && isBearish(candles[i + 1]) && candles[i + 1].close < brokenZone.low) {
          retestRejected = true;
        }
        break;
      }
    }
  }

  // Strength based on evidence
  let strength = 5;
  if (retestOccurred) strength += 2;
  if (retestRejected) strength += 2;
  if (brokenZone.strength >= 7) strength += 1; // strong original zone = strong flip
  strength = Math.min(10, strength);

  // Phase 6 D4 (2026-05-17): age the break candle against the last candle
  // in the input and flag it as recent within `recentWindowMinutes`.
  const recentWindowMin = typeof input.recentWindowMinutes === "number" && input.recentWindowMinutes > 0
    ? input.recentWindowMinutes
    : 60;
  const breakTimeMs = Date.parse(candles[breakIndex].timestamp);
  const lastTimeMs = Date.parse(candles[candles.length - 1].timestamp);
  let breakAgeMinutes: number | null = null;
  let polarityFlippedRecentlyAt: string | null = null;
  if (Number.isFinite(breakTimeMs) && Number.isFinite(lastTimeMs) && lastTimeMs >= breakTimeMs) {
    breakAgeMinutes = (lastTimeMs - breakTimeMs) / 60_000;
    if (breakAgeMinutes <= recentWindowMin) {
      polarityFlippedRecentlyAt = candles[breakIndex].timestamp;
    }
  }

  return {
    mitigationBlock: {
      type,
      zoneHigh: brokenZone.high,
      zoneLow: brokenZone.low,
      breakCandle: { index: candles[breakIndex].index, time: candles[breakIndex].timestamp },
      retestOccurred,
      retestRejected,
      strength,
      polarityFlippedRecentlyAt,
      breakAgeMinutes,
    },
  };
}
