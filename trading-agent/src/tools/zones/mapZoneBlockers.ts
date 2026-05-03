/**
 * D8. MapZoneBlockers — Every obstacle between entry and TP
 *
 * Pro trader thinking: "My chart says 1:3 RR. But there's a supply zone
 * 15 pips above entry and PDH 10 pips above that. My TP at 50 pips is fantasy.
 * My REAL TP is 12 pips. That's 1:0.8 RR. Not a trade."
 *
 * Hard rule: clearPathPips < SL distance → trade is INVALID
 */

import { Zone, InstitutionalLevel, LiquidityPool, Blocker } from "../../types.js";
import { priceToPips } from "../../utils.js";
import { MarketContext, maxClearPathPips, obstructedPathPips } from "../context/marketContext.js";

export interface MapZoneBlockersInput {
  entryPrice: number;
  direction: "long" | "short";
  symbol: string;
  zones: Zone[];
  institutionalLevels: InstitutionalLevel[];
  liquidityPools: LiquidityPool[];
  fvgLevels?: Array<{ high: number; low: number; type: "bullish" | "bearish"; filled?: boolean }>;
  /** Optional regime-adaptive parameter source. */
  ctx?: MarketContext;
}

export interface MapZoneBlockersOutput {
  blockers: Blocker[];
  clearPathPips: number;
  realisticTP: number;
  pathQuality: "clear" | "obstructed" | "blocked";
}

export function mapZoneBlockers(input: MapZoneBlockersInput): MapZoneBlockersOutput {
  const {
    entryPrice,
    direction,
    symbol,
    zones,
    institutionalLevels,
    liquidityPools,
    fvgLevels = [],
  } = input;

  const blockers: Blocker[] = [];

  // Helper: is this level ahead of entry in trade direction?
  const isAhead = (level: number): boolean => {
    if (direction === "long") return level > entryPrice;
    return level < entryPrice;
  };

  // Zones as blockers
  for (const zone of zones) {
    const level = zone.mid;
    if (!isAhead(level)) continue;
    if (zone.status === "BROKEN") continue;

    // Supply zones block longs, demand zones block shorts
    const isBlocking =
      (direction === "long" && (zone.type === "supply" || zone.type === "resistance" || zone.type === "bearish_OB")) ||
      (direction === "short" && (zone.type === "demand" || zone.type === "support" || zone.type === "bullish_OB"));

    if (!isBlocking) continue;

    const distance = priceToPips(Math.abs(level - entryPrice), symbol);

    blockers.push({
      level,
      type: zone.type === "supply" || zone.type === "demand" ? `${zone.type}_zone` : zone.type,
      strength: zone.strength,
      distance,
      likelyToPause: zone.strength >= 5,
      likelyToReverse: zone.strength >= 7 && zone.freshness === "fresh",
    });
  }

  // Institutional levels as blockers
  for (const il of institutionalLevels) {
    if (!isAhead(il.price)) continue;
    const distance = priceToPips(Math.abs(il.price - entryPrice), symbol);

    // Strength based on significance
    let strength: number;
    switch (il.significance) {
      case "major": strength = 8; break;
      case "moderate": strength = 5; break;
      case "minor": strength = 2; break;
    }

    blockers.push({
      level: il.price,
      type: "institutional_level",
      strength,
      distance,
      likelyToPause: il.significance === "major" || il.significance === "moderate",
      likelyToReverse: il.significance === "major",
    });
  }

  // Liquidity pools as obstacles (but also targets — price moves toward them)
  for (const pool of liquidityPools) {
    if (!isAhead(pool.level)) continue;
    if (pool.swept) continue; // already taken
    const distance = priceToPips(Math.abs(pool.level - entryPrice), symbol);

    blockers.push({
      level: pool.level,
      type: "liquidity_pool",
      strength: pool.estimatedStopVolume === "heavy" ? 7 : pool.estimatedStopVolume === "moderate" ? 5 : 3,
      distance,
      likelyToPause: true,  // price often pauses at liquidity
      likelyToReverse: pool.estimatedStopVolume === "heavy", // heavy pools can reverse price
    });
  }

  // FVG levels (unfilled gaps are magnetic — price goes toward them but may also bounce off).
  // CRITICAL: only unfilled FVGs act as blockers. Once mitigated/filled, the
  // imbalance is resolved and the level no longer pauses or reverses price.
  for (const fvg of fvgLevels) {
    if (fvg.filled) continue;
    const mid = (fvg.high + fvg.low) / 2;
    if (!isAhead(mid)) continue;

    // Opposing FVGs are blockers
    const isOpposing =
      (direction === "long" && fvg.type === "bearish") ||
      (direction === "short" && fvg.type === "bullish");

    if (isOpposing) {
      const distance = priceToPips(Math.abs(mid - entryPrice), symbol);
      blockers.push({
        level: mid,
        type: "fvg",
        strength: 4,
        distance,
        likelyToPause: true,
        likelyToReverse: false, // FVGs typically get filled eventually
      });
    }
  }

  // Sort blockers by distance
  blockers.sort((a, b) => a.distance - b.distance);

  // Calculate clear path (distance to first SIGNIFICANT blocker)
  const significantBlockers = blockers.filter(b => b.strength >= 5);
  const clearPathPips = significantBlockers.length > 0 ? significantBlockers[0].distance : 999;

  // Realistic TP = distance to first strong blocker, minus buffer
  const strongBlockers = blockers.filter(b => b.likelyToReverse);
  let realisticTP: number;
  if (strongBlockers.length > 0) {
    const buffer = strongBlockers[0].distance * 0.1; // 10% buffer before blocker
    realisticTP = direction === "long"
      ? entryPrice + pipsToPrice(strongBlockers[0].distance - buffer, symbol)
      : entryPrice - pipsToPrice(strongBlockers[0].distance - buffer, symbol);
  } else if (significantBlockers.length > 0) {
    realisticTP = direction === "long"
      ? entryPrice + pipsToPrice(significantBlockers[0].distance * 0.9, symbol)
      : entryPrice - pipsToPrice(significantBlockers[0].distance * 0.9, symbol);
  } else {
    realisticTP = direction === "long" ? entryPrice * 1.005 : entryPrice * 0.995;
  }

  // Path quality (regime-adaptive cutoffs)
  const clearCutoff      = input.ctx ? maxClearPathPips(input.ctx)  : 50;
  const obstructedCutoff = input.ctx ? obstructedPathPips(input.ctx) : 20;
  let pathQuality: "clear" | "obstructed" | "blocked";
  if (significantBlockers.length === 0 || clearPathPips > clearCutoff) {
    pathQuality = "clear";
  } else if (clearPathPips > obstructedCutoff) {
    pathQuality = "obstructed";
  } else {
    pathQuality = "blocked";
  }

  return { blockers, clearPathPips, realisticTP, pathQuality };
}

function pipsToPrice(pips: number, symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return pips * 0.01;
  if (s.includes("XAU")) return pips * 0.1;
  return pips * 0.0001;
}
