/**
 * I1. CalculateSLPlacement — Smart SL beyond structure + liquidity + ATR buffer.
 */

import { Zone, LiquidityPool } from "../../types.js";
import { getPipSize, priceToPips } from "../../utils.js";
import { MarketContext, slBufferPrice } from "../context/marketContext.js";

export interface CalculateSLPlacementInput {
  entryPrice: number;
  direction: "long" | "short";
  nearestZone: Zone;
  nearestLiquidityPool?: LiquidityPool;
  atr: number;
  spread: number;
  symbol?: string;
  /** Optional regime-adaptive parameter source. When provided, the standard
   *  SL buffer scales between 0.20×ATR (squeeze) and 0.40×ATR (expansion)
   *  instead of a fixed 0.30×ATR. */
  ctx?: MarketContext;
}

interface SLLevel {
  price: number;
  distancePips: number;
  reason: string;
}

export interface CalculateSLPlacementOutput {
  conservative: SLLevel;
  standard: SLLevel;
  aggressive: SLLevel;
  recommended: "conservative" | "standard" | "aggressive";
  spreadAdjusted: boolean;
}

export function calculateSLPlacement(input: CalculateSLPlacementInput): CalculateSLPlacementOutput {
  const { entryPrice, direction, nearestZone, nearestLiquidityPool, atr, spread, symbol = "EURUSD", ctx } = input;
  const pipSize = getPipSize(symbol);
  // Regime-adaptive buffer: 0.20 ATR (squeeze) → 0.40 ATR (expansion).
  // Falls back to legacy 0.30 ATR when no MarketContext is supplied.
  const atrBuffer = ctx ? slBufferPrice(ctx, atr * 0.3) : atr * 0.3;

  const isLong = direction === "long";

  // Aggressive: just beyond zone edge
  const aggressivePrice = isLong
    ? nearestZone.low - pipSize * 2
    : nearestZone.high + pipSize * 2;

  // Standard: beyond zone + ATR buffer
  const standardPrice = isLong
    ? nearestZone.low - atrBuffer
    : nearestZone.high + atrBuffer;

  // Conservative: beyond liquidity pool + ATR buffer
  let conservativePrice: number;
  if (nearestLiquidityPool) {
    const poolEdge = isLong
      ? Math.min(nearestLiquidityPool.level, nearestZone.low)
      : Math.max(nearestLiquidityPool.level, nearestZone.high);
    conservativePrice = isLong
      ? poolEdge - atrBuffer
      : poolEdge + atrBuffer;
  } else {
    conservativePrice = isLong
      ? nearestZone.low - atrBuffer * 1.5
      : nearestZone.high + atrBuffer * 1.5;
  }

  // Spread widens effective SL for BOTH long and short positions because the
  // exit fill happens on the opposite side of the spread (long exits at bid,
  // short exits at ask). Previous implementation only adjusted longs, which
  // under-stated SL distance for shorts and produced inflated RR.
  const spreadAdj = spread * pipSize;

  const makeSL = (price: number, reason: string): SLLevel => {
    const adjusted = isLong ? price - spreadAdj : price + spreadAdj;
    return {
      price: adjusted,
      distancePips: Math.round(priceToPips(Math.abs(entryPrice - adjusted), symbol) * 10) / 10,
      reason,
    };
  };

  const aggressive = makeSL(aggressivePrice, "Beyond zone edge (tight)");
  const standard = makeSL(standardPrice, "Beyond zone + ATR buffer");
  const conservative = makeSL(conservativePrice,
    nearestLiquidityPool ? "Beyond liquidity pool + ATR buffer" : "Beyond zone + 1.5x ATR buffer");

  // Recommend conservative if liquidity pool exists (smart money will sweep)
  const recommended = nearestLiquidityPool ? "conservative" : "standard";

  return { conservative, standard, aggressive, recommended, spreadAdjusted: true };
}
