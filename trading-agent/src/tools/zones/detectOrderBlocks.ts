/**
 * D3. DetectOrderBlocks — Last opposite candle before an impulsive move
 *
 * Pro trader thinking: "Institutions can't fill their entire order at once.
 * They fill partially, push price, then price returns to fill the rest.
 * The ORDER BLOCK is where they initially placed the order."
 *
 * Strict validation:
 *   1. Must be LAST opposite candle before impulse
 *   2. Impulse MUST break structure (BOS) — non-negotiable
 *   3. Must NOT overlap opposing OB (invalidates it)
 *   4. Mitigated once → downgrade to normal S/R
 */

import { OHLC, SwingPoint } from "../../types.js";
import { isBullish, isBearish, bodySize, candleRange, priceToPips } from "../../utils.js";
import { applyDecay } from "../../optimization/freshnessDecay.js";

export interface DetectOrderBlocksInput {
  candles: OHLC[];
  timeframe: string;
  symbol: string;
  lookback?: number;
  requireBOS?: boolean;
  swingPoints?: SwingPoint[];
}

export interface OrderBlock {
  type: "bullish_OB" | "bearish_OB";
  high: number;
  low: number;
  candleIndex: number;
  candleTime: string;
  impulseMagnitude: number;
  brokeBOS: boolean;
  valid: boolean;
  refinedOB: boolean;
  overlapsOpposingOB: boolean;
  mitigated: boolean;
  age: number;
  freshnessWeight: number;
}

export interface DetectOrderBlocksOutput {
  orderBlocks: OrderBlock[];
}

export function detectOrderBlocks(input: DetectOrderBlocksInput): DetectOrderBlocksOutput {
  const {
    candles,
    timeframe,
    symbol,
    lookback = candles.length,
    requireBOS = true,
    swingPoints = [],
  } = input;

  const data = candles.slice(-lookback);
  if (data.length < 5) return { orderBlocks: [] };

  const avgBody = data.reduce((s, c) => s + bodySize(c), 0) / data.length;
  const orderBlocks: OrderBlock[] = [];

  // Find impulsive moves (body > 2x average)
  for (let i = 1; i < data.length - 1; i++) {
    const impulse = data[i];
    const impulseBody = bodySize(impulse);

    if (impulseBody < avgBody * 2) continue; // not impulsive enough

    const impulseBullish = isBullish(impulse);
    const impulseBearish = isBearish(impulse);

    if (!impulseBullish && !impulseBearish) continue;

    // Find the LAST opposite candle before the impulse
    let obIndex = -1;
    for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
      if (impulseBullish && isBearish(data[j])) {
        obIndex = j;
        break;
      }
      if (impulseBearish && isBullish(data[j])) {
        obIndex = j;
        break;
      }
    }

    if (obIndex === -1) continue;

    const obCandle = data[obIndex];
    const type: "bullish_OB" | "bearish_OB" = impulseBullish ? "bullish_OB" : "bearish_OB";

    // Check if impulse broke structure (BOS check)
    let brokeBOS = false;
    if (requireBOS && swingPoints.length > 0) {
      if (impulseBullish) {
        // Must break above a previous swing high
        const recentSwingHighs = swingPoints
          .filter(s => s.type === "swing_high" && s.index < i)
          .sort((a, b) => b.index - a.index);
        for (const sh of recentSwingHighs.slice(0, 3)) {
          if (impulse.close > sh.price) { brokeBOS = true; break; }
        }
      } else {
        // Must break below a previous swing low
        const recentSwingLows = swingPoints
          .filter(s => s.type === "swing_low" && s.index < i)
          .sort((a, b) => b.index - a.index);
        for (const sl of recentSwingLows.slice(0, 3)) {
          if (impulse.close < sl.price) { brokeBOS = true; break; }
        }
      }
    } else if (!requireBOS) {
      brokeBOS = true; // skip check
    }

    // Check for impulse magnitude (how far price traveled after OB)
    let maxDist = 0;
    for (let j = i; j < Math.min(i + 10, data.length); j++) {
      const dist = impulseBullish
        ? data[j].high - obCandle.high
        : obCandle.low - data[j].low;
      if (dist > maxDist) maxDist = dist;
    }

    // Check if OB has been mitigated (price returned to it)
    let mitigated = false;
    for (let j = i + 1; j < data.length; j++) {
      if (type === "bullish_OB" && data[j].low <= obCandle.high) {
        mitigated = true;
        break;
      }
      if (type === "bearish_OB" && data[j].high >= obCandle.low) {
        mitigated = true;
        break;
      }
    }

    // Validity check
    const valid = brokeBOS && !mitigated && impulseBody > avgBody * 2;

    orderBlocks.push({
      type,
      high: obCandle.high,
      low: obCandle.low,
      candleIndex: obCandle.index,
      candleTime: obCandle.timestamp,
      impulseMagnitude: priceToPips(maxDist, symbol),
      brokeBOS,
      valid,
      refinedOB: false, // can be refined on LTF
      overlapsOpposingOB: false, // will be set below
      mitigated,
      age: data.length - obIndex,
      freshnessWeight: 1.0,
    });
  }

  // Check for overlapping opposing OBs (invalidation)
  for (let i = 0; i < orderBlocks.length; i++) {
    for (let j = 0; j < orderBlocks.length; j++) {
      if (i === j) continue;
      if (orderBlocks[i].type === orderBlocks[j].type) continue;
      // Check overlap
      if (orderBlocks[i].high >= orderBlocks[j].low && orderBlocks[i].low <= orderBlocks[j].high) {
        orderBlocks[i].overlapsOpposingOB = true;
        orderBlocks[i].valid = false;
      }
    }
  }

  // Apply step decay and re-weight
  const decayed = applyDecay(
    orderBlocks.filter(ob => ob.valid || !requireBOS),
    { model: 'step', maxAge: 200, steps: [50, 100] }
  );

  return { orderBlocks: decayed.map(ob => ({ ...ob, freshnessWeight: ob.weight })) };
}
