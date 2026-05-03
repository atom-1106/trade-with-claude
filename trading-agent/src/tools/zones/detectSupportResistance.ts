/**
 * D1. DetectSupportResistance — Horizontal zones where price reacted multiple times
 *
 * Pro trader thinking: "Where has price bounced before? But be careful —
 * the more times a zone is tested, the WEAKER it gets (orders get absorbed)."
 *
 * Freshness rules:
 *   fresh (0-1 retests) = strong
 *   tested (2-3 retests) = moderate
 *   retested (4-5 retests) = weakening
 *   exhausted (6+) = about to break
 */

import { OHLC, Zone, ZoneFreshness, ZoneStatus, ZoneTouchType } from "../../types.js";
import { priceToPips, generateId } from "../../utils.js";
import { applyDecay } from "../../optimization/freshnessDecay.js";
import { MarketContext, liquidityPoolTolerancePips } from "../context/marketContext.js";

export interface DetectSupportResistanceInput {
  candles: OHLC[];
  timeframe: string;
  symbol: string;
  lookback?: number;
  minTouches?: number;
  zoneTolerance?: number; // pip tolerance for grouping touches
  /** Optional regime-adaptive parameter source. When provided and
   *  `zoneTolerance` is omitted, tolerance defaults to ~10% of ATR
   *  (same semantics as liquidity-pool clustering). */
  ctx?: MarketContext;
}

export interface SRZone {
  type: "support" | "resistance";
  high: number;
  low: number;
  mid: number;
  touches: number;
  touchType: ZoneTouchType;
  strength: number;
  freshnessWeight: number;
  freshness: ZoneFreshness;
  timeframe: string;
  firstTouch: string;
  lastTouch: string;
  status: ZoneStatus;
  age: number;
}

export interface DetectSupportResistanceOutput {
  zones: SRZone[];
}

interface PriceCluster {
  prices: number[];
  indices: number[];
  times: string[];
  isBody: boolean[];
}

export function detectSupportResistance(input: DetectSupportResistanceInput): DetectSupportResistanceOutput {
  const {
    candles,
    timeframe,
    symbol,
    lookback = candles.length,
    minTouches = 2,
    ctx,
  } = input;
  const zoneTolerance = input.zoneTolerance ?? (ctx ? liquidityPoolTolerancePips(ctx) : 5);

  const data = candles.slice(-lookback);
  if (data.length < 10) return { zones: [] };

  // Convert tolerance to price based on symbol
  const pipSize = getPipSizeSimple(symbol);
  const tolerancePrice = zoneTolerance * pipSize;

  // Find swing highs and swing lows (simple 2-bar fractal)
  const reactionPoints: Array<{
    price: number;
    index: number;
    time: string;
    isBody: boolean;
    type: "high" | "low";
  }> = [];

  for (let i = 2; i < data.length - 2; i++) {
    const c = data[i];
    // Swing high
    if (c.high >= data[i - 1].high && c.high >= data[i - 2].high &&
        c.high >= data[i + 1].high && c.high >= data[i + 2].high) {
      reactionPoints.push({
        price: c.high,
        index: c.index,
        time: c.timestamp,
        isBody: Math.abs(c.close - c.high) < (c.high - c.low) * 0.3,
        type: "high",
      });
    }
    // Swing low
    if (c.low <= data[i - 1].low && c.low <= data[i - 2].low &&
        c.low <= data[i + 1].low && c.low <= data[i + 2].low) {
      reactionPoints.push({
        price: c.low,
        index: c.index,
        time: c.timestamp,
        isBody: Math.abs(c.close - c.low) < (c.high - c.low) * 0.3,
        type: "low",
      });
    }
  }

  // Cluster reaction points by proximity
  const clusters: PriceCluster[] = [];
  const used = new Set<number>();

  for (let i = 0; i < reactionPoints.length; i++) {
    if (used.has(i)) continue;
    const cluster: PriceCluster = {
      prices: [reactionPoints[i].price],
      indices: [reactionPoints[i].index],
      times: [reactionPoints[i].time],
      isBody: [reactionPoints[i].isBody],
    };

    for (let j = i + 1; j < reactionPoints.length; j++) {
      if (used.has(j)) continue;
      if (Math.abs(reactionPoints[j].price - reactionPoints[i].price) <= tolerancePrice) {
        cluster.prices.push(reactionPoints[j].price);
        cluster.indices.push(reactionPoints[j].index);
        cluster.times.push(reactionPoints[j].time);
        cluster.isBody.push(reactionPoints[j].isBody);
        used.add(j);
      }
    }
    used.add(i);
    clusters.push(cluster);
  }

  // Convert clusters to zones
  const currentPrice = data[data.length - 1].close;
  const zones: SRZone[] = [];

  for (const cluster of clusters) {
    if (cluster.prices.length < minTouches) continue;

    const zoneHigh = Math.max(...cluster.prices) + tolerancePrice * 0.2;
    const zoneLow = Math.min(...cluster.prices) - tolerancePrice * 0.2;
    const mid = (zoneHigh + zoneLow) / 2;
    const touches = cluster.prices.length;
    const type: "support" | "resistance" = mid < currentPrice ? "support" : "resistance";

    // Determine touch type
    const bodyCount = cluster.isBody.filter(Boolean).length;
    let touchType: ZoneTouchType;
    if (bodyCount >= touches * 0.7) touchType = "body";
    else if (bodyCount <= touches * 0.3) touchType = "wick";
    else touchType = "mixed";

    // Freshness — more tests = weaker (counter-intuitive but true)
    let freshness: ZoneFreshness;
    if (touches <= 2) freshness = "fresh";
    else if (touches <= 4) freshness = "tested";
    else if (touches <= 6) freshness = "retested";
    else freshness = "exhausted";

    // Strength scoring (0-10)
    let strength = 5; // base
    if (freshness === "fresh") strength += 2;
    else if (freshness === "tested") strength += 1;
    else if (freshness === "retested") strength -= 1;
    else strength -= 2; // exhausted

    if (touchType === "body") strength += 1; // body reactions stronger
    if (touches >= 2 && touches <= 4) strength += 1; // sweet spot

    // Time decay: older zones lose relevance
    const firstTime = new Date(cluster.times[0]).getTime();
    const lastTime = new Date(cluster.times[cluster.times.length - 1]).getTime();
    const now = new Date(data[data.length - 1].timestamp).getTime();
    const hoursSinceFirst = (now - firstTime) / 3600000;
    if (hoursSinceFirst > 168) strength -= 1; // > 1 week old

    strength = Math.max(0, Math.min(10, strength));

    // Status
    let status: ZoneStatus = "ACTIVE";
    if (freshness === "exhausted") status = "WEAKENED";

    // Check if price has broken through
    const lastCandle = data[data.length - 1];
    if (type === "resistance" && lastCandle.close > zoneHigh) status = "BROKEN";
    if (type === "support" && lastCandle.close < zoneLow) status = "BROKEN";

    const lastTouchIdx = Math.max(...cluster.indices);
    const age = data.length - lastTouchIdx;

    zones.push({
      type,
      high: zoneHigh,
      low: zoneLow,
      mid,
      touches,
      touchType,
      strength,
      freshnessWeight: 1.0,
      freshness,
      timeframe,
      firstTouch: cluster.times[0],
      lastTouch: cluster.times[cluster.times.length - 1],
      status,
      age,
    });
  }

  // Apply freshness decay: older zones lose weight
  const decayed = applyDecay(zones, { model: 'linear', maxAge: 300, factor: 0.7 });
  const weighted = decayed.map(z => ({
    ...z,
    freshnessWeight: z.weight,
    strength: +(z.strength * z.weight).toFixed(2),
  }));

  // Sort by decayed strength descending
  weighted.sort((a, b) => b.strength - a.strength);

  return { zones: weighted };
}

function getPipSizeSimple(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  if (s.includes("XAU")) return 0.1;
  if (s.includes("XAG")) return 0.01;
  return 0.0001;
}
