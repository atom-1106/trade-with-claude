/**
 * E2. DetectLiquidityPools — Clusters of stop-losses (equal highs/lows)
 *
 * Pro trader thinking: "Equal highs at 1.0900 = retail buy stops above.
 * Smart money will push price there, trigger the stops, use them as exit
 * liquidity for their shorts, then reverse. I wait for the sweep, then enter."
 */

import { OHLC, SwingPoint, LiquidityPool } from "../../types.js";
import { priceToPips } from "../../utils.js";
import { applyDecay } from "../../optimization/freshnessDecay.js";
import { MarketContext, liquidityPoolTolerancePips } from "../context/marketContext.js";

export interface DetectLiquidityPoolsInput {
  candles: OHLC[];
  swingPoints: SwingPoint[];
  timeframe: string;
  symbol: string;
  /** Explicit tolerance pips. If omitted and `ctx` supplied → ~10% of ATR. */
  tolerance?: number;
  currentPrice?: number;
  /** Optional regime-adaptive parameter source. */
  ctx?: MarketContext;
}

export interface DetectLiquidityPoolsOutput {
  pools: Array<LiquidityPool & { age: number; freshnessWeight: number }>;
}

export function detectLiquidityPools(input: DetectLiquidityPoolsInput): DetectLiquidityPoolsOutput {
  const {
    candles,
    swingPoints,
    timeframe,
    symbol,
    currentPrice,
    ctx,
  } = input;
  const tolerance = input.tolerance ?? (ctx ? liquidityPoolTolerancePips(ctx) : 3);

  const price = currentPrice ?? candles[candles.length - 1]?.close ?? 0;
  const pools: LiquidityPool[] = [];
  const pipSize = getPipSize(symbol);
  const tolerancePrice = tolerance * pipSize;

  // Find equal highs (buyside liquidity above)
  const swingHighs = swingPoints.filter(s => s.type === "swing_high");
  const highClusters = clusterPoints(swingHighs, tolerancePrice);

  for (const cluster of highClusters) {
    if (cluster.length < 2) continue;

    const level = Math.max(...cluster.map(s => s.price));
    const swept = candles.some(c => c.high > level + tolerancePrice && c.index > cluster[cluster.length - 1].index);

    pools.push({
      type: "buyside",
      level,
      equalPoints: cluster.length,
      estimatedStopVolume: cluster.length >= 4 ? "heavy" : cluster.length >= 3 ? "moderate" : "light",
      swept,
      distanceFromCurrent: priceToPips(level - price, symbol),
      trendlineLiquidity: false, // would need trendline detection
    });
  }

  // Find equal lows (sellside liquidity below)
  const swingLows = swingPoints.filter(s => s.type === "swing_low");
  const lowClusters = clusterPoints(swingLows, tolerancePrice);

  for (const cluster of lowClusters) {
    if (cluster.length < 2) continue;

    const level = Math.min(...cluster.map(s => s.price));
    const swept = candles.some(c => c.low < level - tolerancePrice && c.index > cluster[cluster.length - 1].index);

    pools.push({
      type: "sellside",
      level,
      equalPoints: cluster.length,
      estimatedStopVolume: cluster.length >= 4 ? "heavy" : cluster.length >= 3 ? "moderate" : "light",
      swept,
      distanceFromCurrent: priceToPips(price - level, symbol),
      trendlineLiquidity: false,
    });
  }

  // Also check for obvious trendline liquidity
  // (stops sitting just behind an obvious ascending/descending trendline)
  // This is a simplified check — look for 3+ touches on a consistent slope
  detectTrendlineLiquidity(swingLows, candles, pools, symbol, price, tolerancePrice);
  detectTrendlineLiquidity(swingHighs, candles, pools, symbol, price, tolerancePrice);

  // Sort by proximity to current price
  pools.sort((a, b) => Math.abs(a.distanceFromCurrent) - Math.abs(b.distanceFromCurrent));

  return {
    pools: pools.map(p => ({ ...p, age: 0, freshnessWeight: 1.0 })),
  };
}

function clusterPoints(points: SwingPoint[], tolerance: number): SwingPoint[][] {
  const clusters: SwingPoint[][] = [];
  const used = new Set<number>();

  for (let i = 0; i < points.length; i++) {
    if (used.has(i)) continue;
    const cluster = [points[i]];
    for (let j = i + 1; j < points.length; j++) {
      if (used.has(j)) continue;
      if (Math.abs(points[j].price - points[i].price) <= tolerance) {
        cluster.push(points[j]);
        used.add(j);
      }
    }
    used.add(i);
    clusters.push(cluster);
  }

  return clusters;
}

function detectTrendlineLiquidity(
  swings: SwingPoint[],
  candles: OHLC[],
  pools: LiquidityPool[],
  symbol: string,
  currentPrice: number,
  tolerance: number,
): void {
  if (swings.length < 3) return;

  // Check last 3 swing lows/highs for ascending/descending pattern
  const last3 = swings.slice(-3);
  const isAscending = last3[0].price < last3[1].price && last3[1].price < last3[2].price;
  const isDescending = last3[0].price > last3[1].price && last3[1].price > last3[2].price;

  if (isAscending && last3[0].type === "swing_low") {
    // Ascending trendline of lows — stops are BELOW the trendline
    const slope = (last3[2].price - last3[0].price) / (last3[2].index - last3[0].index);
    const projected = last3[2].price + slope * 5; // project 5 candles ahead
    const level = projected - tolerance;

    pools.push({
      type: "sellside",
      level,
      equalPoints: 3,
      estimatedStopVolume: "moderate",
      swept: false,
      distanceFromCurrent: priceToPips(currentPrice - level, symbol),
      trendlineLiquidity: true,
    });
  }

  if (isDescending && last3[0].type === "swing_high") {
    const slope = (last3[2].price - last3[0].price) / (last3[2].index - last3[0].index);
    const projected = last3[2].price + slope * 5;
    const level = projected + tolerance;

    pools.push({
      type: "buyside",
      level,
      equalPoints: 3,
      estimatedStopVolume: "moderate",
      swept: false,
      distanceFromCurrent: priceToPips(level - currentPrice, symbol),
      trendlineLiquidity: true,
    });
  }
}

function getPipSize(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  if (s.includes("XAU")) return 0.1;
  if (s.includes("XAG")) return 0.01;
  return 0.0001;
}
