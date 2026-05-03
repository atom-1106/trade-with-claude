/**
 * H5. FindConfluence — Multiple independent signals converging at same price area.
 * Minimum 3 factors required. Mixed directions = conflict, not confluence.
 */

import { Zone } from "../../types.js";
import { MarketContext, confluenceTolerancePips } from "../context/marketContext.js";
import { getPipSize } from "../../utils.js";

export interface ConfluenceFactor {
  type: string;
  exactLevel: number;
  direction?: "bullish" | "bearish" | "neutral";
  weight: number; // 1-3
}

export interface FindConfluenceInput {
  currentPrice: number;
  factors: ConfluenceFactor[];
  /** Explicit clustering tolerance. If omitted and `ctx` supplied → ~25% of ATR. */
  tolerancePips?: number;
  /** Optional symbol for correct pip size when `ctx` not provided. Defaults to
   *  EUR/USD (0.0001). Required for non-forex symbols (JPY, XAU, crypto). */
  symbol?: string;
  /** Optional regime-adaptive parameter source. When provided, also used to
   *  pick the correct pip size instead of assuming forex 0.0001. */
  ctx?: MarketContext;
}

export interface ConfluenceZone {
  centerPrice: number;
  width: number;
  factors: ConfluenceFactor[];
  factorCount: number;
  totalWeight: number;
  allBullish: boolean;
  allBearish: boolean;
  hasConflict: boolean;
  grade: "A+" | "A" | "B" | "C";
}

export interface FindConfluenceOutput {
  confluenceZones: ConfluenceZone[];
  bestConfluence: ConfluenceZone | null;
}

export function findConfluence(input: FindConfluenceInput): FindConfluenceOutput {
  const { currentPrice, factors, symbol = "EUR/USD", ctx } = input;
  const tolerancePips = input.tolerancePips ?? (ctx ? confluenceTolerancePips(ctx) : 10);
  const pipSize = ctx?.pipSize ?? getPipSize(symbol);
  const tol = tolerancePips * pipSize;

  // Cluster factors by proximity
  const sorted = [...factors].sort((a, b) => a.exactLevel - b.exactLevel);
  const clusters: ConfluenceFactor[][] = [];
  let current: ConfluenceFactor[] = [];

  for (const f of sorted) {
    if (current.length === 0) {
      current.push(f);
    } else {
      const lastLevel = current[current.length - 1].exactLevel;
      if (Math.abs(f.exactLevel - lastLevel) <= tol) {
        current.push(f);
      } else {
        if (current.length >= 2) clusters.push(current);
        current = [f];
      }
    }
  }
  if (current.length >= 2) clusters.push(current);

  const confluenceZones: ConfluenceZone[] = clusters.map(cluster => {
    const levels = cluster.map(f => f.exactLevel);
    const min = Math.min(...levels);
    const max = Math.max(...levels);
    const center = (min + max) / 2;
    const totalWeight = cluster.reduce((s, f) => s + f.weight, 0);

    const dirs = cluster.filter(f => f.direction && f.direction !== "neutral").map(f => f.direction!);
    const bullish = dirs.filter(d => d === "bullish").length;
    const bearish = dirs.filter(d => d === "bearish").length;
    const allBullish = dirs.length > 0 && bearish === 0;
    const allBearish = dirs.length > 0 && bullish === 0;
    const hasConflict = bullish > 0 && bearish > 0;

    let grade: "A+" | "A" | "B" | "C";
    if (hasConflict) grade = "C";
    else if (cluster.length >= 4 && totalWeight >= 8) grade = "A+";
    else if (cluster.length >= 3 && totalWeight >= 6) grade = "A";
    else if (cluster.length >= 3) grade = "B";
    else grade = "C";

    return {
      centerPrice: center,
      width: max - min,
      factors: cluster,
      factorCount: cluster.length,
      totalWeight,
      allBullish,
      allBearish,
      hasConflict,
      grade,
    };
  });

  // Sort by total weight desc
  confluenceZones.sort((a, b) => b.totalWeight - a.totalWeight);
  const bestConfluence = confluenceZones.length > 0 ? confluenceZones[0] : null;

  return { confluenceZones, bestConfluence };
}
