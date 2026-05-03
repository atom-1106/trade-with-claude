/**
 * D6. ProjectHTFZoneToLTF — Refine a wide HTF zone on a lower timeframe
 *
 * Pro trader thinking: "1H demand zone = 40 pips wide. My SL at the bottom =
 * terrible RR. Zoom into 5m, find the OB/FVG INSIDE the zone → SL = 8 pips.
 * Same trade, 5x better RR."
 */

import { OHLC, Zone } from "../../types.js";
import { bodySize, isBullish, isBearish, priceToPips } from "../../utils.js";

export interface ProjectHTFZoneToLTFInput {
  htfZone: Zone;
  ltfCandles: OHLC[];
  ltfTimeframe: string;
  symbol: string;
}

export interface ProjectHTFZoneToLTFOutput {
  refinedZone: {
    high: number;
    low: number;
    width: number;
    type: "order_block" | "fvg" | "demand_base" | "supply_base";
  } | null;
  slReduction: number; // pips saved
  rrImprovement: number; // multiplier improvement
}

export function projectHTFZoneToLTF(input: ProjectHTFZoneToLTFInput): ProjectHTFZoneToLTFOutput {
  const { htfZone, ltfCandles, ltfTimeframe, symbol } = input;

  const htfWidth = priceToPips(htfZone.high - htfZone.low, symbol);

  // Filter candles within or near the HTF zone
  const zoneCandles = ltfCandles.filter(c =>
    c.high >= htfZone.low && c.low <= htfZone.high
  );

  if (zoneCandles.length < 3) {
    return { refinedZone: null, slReduction: 0, rrImprovement: 1 };
  }

  const isDemandZone = htfZone.type === "demand" || htfZone.type === "bullish_OB" || htfZone.type === "support";
  const avgBody = zoneCandles.reduce((s, c) => s + bodySize(c), 0) / zoneCandles.length;

  let bestZone: ProjectHTFZoneToLTFOutput["refinedZone"] = null;
  let bestScore = 0;

  // Strategy 1: Find an order block within the zone
  for (let i = 1; i < zoneCandles.length - 1; i++) {
    const candle = zoneCandles[i];
    const next = zoneCandles[i + 1];

    if (isDemandZone) {
      // Look for last bearish candle before bullish impulse
      if (isBearish(candle) && isBullish(next) && bodySize(next) > avgBody * 1.5) {
        const width = priceToPips(candle.high - candle.low, symbol);
        const score = bodySize(next) / avgBody;
        if (score > bestScore) {
          bestScore = score;
          bestZone = {
            high: candle.high,
            low: candle.low,
            width,
            type: "order_block",
          };
        }
      }
    } else {
      // Supply: last bullish candle before bearish impulse
      if (isBullish(candle) && isBearish(next) && bodySize(next) > avgBody * 1.5) {
        const width = priceToPips(candle.high - candle.low, symbol);
        const score = bodySize(next) / avgBody;
        if (score > bestScore) {
          bestScore = score;
          bestZone = {
            high: candle.high,
            low: candle.low,
            width,
            type: "order_block",
          };
        }
      }
    }
  }

  // Strategy 2: Find an FVG within the zone
  for (let i = 1; i < zoneCandles.length - 1; i++) {
    const prev = zoneCandles[i - 1];
    const curr = zoneCandles[i];
    const next = zoneCandles[i + 1];

    if (isDemandZone && isBullish(curr)) {
      const gapHigh = next.low;
      const gapLow = prev.high;
      if (gapLow < gapHigh) { // there's a gap
        const width = priceToPips(gapHigh - gapLow, symbol);
        const score = width * 2; // FVGs are excellent for precision
        if (score > bestScore) {
          bestScore = score;
          bestZone = { high: gapHigh, low: gapLow, width, type: "fvg" };
        }
      }
    } else if (!isDemandZone && isBearish(curr)) {
      const gapHigh = prev.low;
      const gapLow = next.high;
      if (gapLow < gapHigh) {
        const width = priceToPips(gapHigh - gapLow, symbol);
        const score = width * 2;
        if (score > bestScore) {
          bestScore = score;
          bestZone = { high: gapHigh, low: gapLow, width, type: "fvg" };
        }
      }
    }
  }

  // Strategy 3: Find the base candles (small bodies = accumulation/distribution)
  if (!bestZone) {
    const smallBodies = zoneCandles.filter(c => bodySize(c) < avgBody * 0.5);
    if (smallBodies.length >= 2) {
      const high = Math.max(...smallBodies.map(c => c.high));
      const low = Math.min(...smallBodies.map(c => c.low));
      const width = priceToPips(high - low, symbol);
      bestZone = {
        high,
        low,
        width,
        type: isDemandZone ? "demand_base" : "supply_base",
      };
    }
  }

  if (!bestZone) {
    return { refinedZone: null, slReduction: 0, rrImprovement: 1 };
  }

  const slReduction = htfWidth - bestZone.width;
  const rrImprovement = bestZone.width > 0 ? htfWidth / bestZone.width : 1;

  return {
    refinedZone: bestZone,
    slReduction: Math.max(0, slReduction),
    rrImprovement: Math.round(rrImprovement * 10) / 10,
  };
}
