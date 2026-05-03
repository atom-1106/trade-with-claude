/**
 * D2. DetectSupplyDemand — S/D zones from impulsive move origins
 *
 * Pro trader thinking: "I don't care about areas price visited. I care about
 * areas price LEFT AGGRESSIVELY. The speed price departed = the institutional
 * interest remaining. Fresh zones outperform mitigated zones 3:1."
 *
 * Origin patterns:
 *   RBR (rally-base-rally) = demand continuation
 *   RBD (rally-base-drop) = supply reversal
 *   DBR (drop-base-rally) = demand reversal
 *   DBD (drop-base-drop) = supply continuation
 */

import { OHLC, SDOrigin, DepartureSpeed } from "../../types.js";
import { bodySize, candleRange, isBullish, isBearish, priceToPips } from "../../utils.js";
import { applyDecay } from "../../optimization/freshnessDecay.js";

export interface DetectSupplyDemandInput {
  candles: OHLC[];
  timeframe: string;
  symbol: string;
  lookback?: number;
  minImpulseMultiple?: number; // impulse >= X * base size (default: 2)
}

export interface SDZone {
  type: "supply" | "demand";
  high: number;
  low: number;
  origin: SDOrigin;
  impulseMagnitude: number;
  departureSpeed: DepartureSpeed;
  fresh: boolean;
  mitigationCount: number;
  lastMitigation: string | null;
  strength: number;
  freshnessWeight: number;
  status: "ACTIVE" | "PARTIALLY_MITIGATED" | "FULLY_MITIGATED" | "BROKEN";
  baseCandles: number;
  candleIndex: number;
  age: number;
  time: string;
}

export interface DetectSupplyDemandOutput {
  zones: SDZone[];
}

export function detectSupplyDemand(input: DetectSupplyDemandInput): DetectSupplyDemandOutput {
  const {
    candles,
    timeframe,
    symbol,
    lookback = candles.length,
    minImpulseMultiple = 2,
  } = input;

  const data = candles.slice(-lookback);
  if (data.length < 10) return { zones: [] };

  const zones: SDZone[] = [];
  const avgBody = data.reduce((s, c) => s + bodySize(c), 0) / data.length;
  const avgRange = data.reduce((s, c) => s + candleRange(c), 0) / data.length;

  // Scan for base + impulse patterns
  for (let i = 2; i < data.length - 3; i++) {
    // Identify base candles: small body relative to average
    const baseStart = i;
    let baseEnd = i;
    while (baseEnd < data.length - 2 && bodySize(data[baseEnd]) < avgBody * 0.8) {
      baseEnd++;
      if (baseEnd - baseStart > 5) break; // base shouldn't be too long
    }

    const baseCandles = baseEnd - baseStart;
    if (baseCandles < 1) continue;

    // Check for impulse AFTER base
    const postBase = data[baseEnd];
    if (!postBase) continue;
    const postImpulse = bodySize(postBase);
    const baseMaxRange = Math.max(...data.slice(baseStart, baseEnd + 1).map(candleRange));

    if (postImpulse < baseMaxRange * minImpulseMultiple) continue;

    // Check for move BEFORE base (determines origin pattern)
    const preBase = data[baseStart - 1];
    const prePre = data[baseStart - 2];

    const preBullish = preBase && prePre && (isBullish(preBase) || isBullish(prePre));
    const preBearish = preBase && prePre && (isBearish(preBase) || isBearish(prePre));
    const postBullish = isBullish(postBase);
    const postBearish = isBearish(postBase);

    let origin: SDOrigin;
    let zoneType: "supply" | "demand";

    if (preBullish && postBullish) {
      origin = "rally_base_rally";
      zoneType = "demand"; // continuation demand
    } else if (preBullish && postBearish) {
      origin = "rally_base_drop";
      zoneType = "supply"; // reversal supply
    } else if (preBearish && postBullish) {
      origin = "drop_base_rally";
      zoneType = "demand"; // reversal demand (strongest!)
    } else if (preBearish && postBearish) {
      origin = "drop_base_drop";
      zoneType = "supply"; // continuation supply
    } else {
      continue; // no clear pattern
    }

    // Zone boundaries from base candles
    const baseSlice = data.slice(baseStart, baseEnd + 1);
    const zoneHigh = Math.max(...baseSlice.map(c => c.high));
    const zoneLow = Math.min(...baseSlice.map(c => c.low));

    // Departure speed
    const departureDistance = Math.abs(postBase.close - postBase.open);
    let departureSpeed: DepartureSpeed;
    if (departureDistance > avgBody * 3) departureSpeed = "explosive";
    else if (departureDistance > avgBody * 2) departureSpeed = "strong";
    else departureSpeed = "gradual";

    // Check if zone has been revisited (mitigated)
    let mitigationCount = 0;
    let lastMitigation: string | null = null;
    let fullyMitigated = false;

    for (let j = baseEnd + 1; j < data.length; j++) {
      const c = data[j];
      if (zoneType === "demand" && c.low <= zoneHigh && c.low >= zoneLow) {
        mitigationCount++;
        lastMitigation = c.timestamp;
        if (c.close < zoneLow) { fullyMitigated = true; break; }
      } else if (zoneType === "supply" && c.high >= zoneLow && c.high <= zoneHigh) {
        mitigationCount++;
        lastMitigation = c.timestamp;
        if (c.close > zoneHigh) { fullyMitigated = true; break; }
      }
    }

    const fresh = mitigationCount === 0;

    // Strength scoring
    let strength = 5;
    if (fresh) strength += 3; // fresh = powerful
    else if (mitigationCount === 1) strength += 1;
    else strength -= mitigationCount;

    if (departureSpeed === "explosive") strength += 2;
    else if (departureSpeed === "strong") strength += 1;

    // Reversal origins are stronger than continuation
    if (origin === "drop_base_rally" || origin === "rally_base_drop") strength += 1;

    strength = Math.max(0, Math.min(10, strength));

    // Status
    let status: "ACTIVE" | "PARTIALLY_MITIGATED" | "FULLY_MITIGATED" | "BROKEN";
    if (fullyMitigated) {
      const lastCandle = data[data.length - 1];
      const broken = (zoneType === "demand" && lastCandle.close < zoneLow) ||
                     (zoneType === "supply" && lastCandle.close > zoneHigh);
      status = broken ? "BROKEN" : "FULLY_MITIGATED";
    } else if (mitigationCount > 0) {
      status = "PARTIALLY_MITIGATED";
    } else {
      status = "ACTIVE";
    }

    // Impulse magnitude (how far price traveled from zone)
    let maxDistance = 0;
    for (let j = baseEnd + 1; j < Math.min(baseEnd + 20, data.length); j++) {
      const dist = zoneType === "demand"
        ? data[j].high - zoneHigh
        : zoneLow - data[j].low;
      if (dist > maxDistance) maxDistance = dist;
    }

    zones.push({
      type: zoneType,
      high: zoneHigh,
      low: zoneLow,
      origin,
      impulseMagnitude: priceToPips(maxDistance, symbol),
      departureSpeed,
      fresh,
      mitigationCount,
      lastMitigation,
      strength,
      freshnessWeight: 1.0,
      status,
      baseCandles,
      candleIndex: data[baseStart].index,
      age: data.length - baseStart,
      time: data[baseStart].timestamp,
    });
  }

  // Apply freshness decay and re-score
  const decayed = applyDecay(zones, { model: 'linear', maxAge: 250, factor: 0.6 });
  const weighted = decayed.map(z => ({
    ...z,
    freshnessWeight: z.weight,
    strength: +(z.strength * z.weight).toFixed(2),
  })).filter(z => z.status !== "BROKEN");

  weighted.sort((a, b) => b.strength - a.strength);

  return { zones: weighted };
}
