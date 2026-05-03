/**
 * E3. DetectLiquiditySweep — The event where stops are actually hunted
 *
 * This is THE entry trigger for smart money trading:
 *   Sweep at zone + engulfing = A+ entry signal
 *
 * London open sweeps are the most reliable (Judas swing).
 */

import { OHLC, LiquidityPool, LiquiditySweep } from "../../types.js";
import { isBullish, isBearish, bodySize, priceToPips } from "../../utils.js";

export interface DetectLiquiditySweepInput {
  candles: OHLC[];
  liquidityPools: LiquidityPool[];
  timeframe: string;
  symbol: string;
}

export interface DetectLiquiditySweepOutput {
  sweeps: LiquiditySweep[];
}

export function detectLiquiditySweep(input: DetectLiquiditySweepInput): DetectLiquiditySweepOutput {
  const { candles, liquidityPools, timeframe, symbol } = input;
  const sweeps: LiquiditySweep[] = [];

  for (const pool of liquidityPools) {
    if (pool.swept) continue;

    for (let i = 1; i < candles.length; i++) {
      const c = candles[i];

      let swept = false;
      let penetrationPrice = 0;

      if (pool.type === "buyside") {
        // Price wicks above the pool level
        if (c.high > pool.level) {
          swept = true;
          penetrationPrice = c.high - pool.level;
        }
      } else {
        // Price wicks below the pool level
        if (c.low < pool.level) {
          swept = true;
          penetrationPrice = pool.level - c.low;
        }
      }

      if (!swept) continue;

      const penetrationPips = priceToPips(penetrationPrice, symbol);

      // Determine rejection type
      let rejectionType: LiquiditySweep["rejectionType"];
      if (pool.type === "buyside") {
        if (c.close < pool.level) rejectionType = "wick_only";
        else if (c.close > pool.level && i + 1 < candles.length && candles[i + 1].close < pool.level) {
          rejectionType = "body_and_reversal";
        } else {
          rejectionType = "full_close_beyond";
        }
      } else {
        if (c.close > pool.level) rejectionType = "wick_only";
        else if (c.close < pool.level && i + 1 < candles.length && candles[i + 1].close > pool.level) {
          rejectionType = "body_and_reversal";
        } else {
          rejectionType = "full_close_beyond";
        }
      }

      // Skip if price closed beyond (not a sweep, it's a breakout)
      if (rejectionType === "full_close_beyond") continue;

      // Reversal strength
      let reversalStrength: LiquiditySweep["reversalStrength"] = "weak";
      if (rejectionType === "wick_only") {
        const wickLen = pool.type === "buyside"
          ? c.high - Math.max(c.open, c.close)
          : Math.min(c.open, c.close) - c.low;
        const body = bodySize(c);
        if (wickLen > body * 2) reversalStrength = "strong";
        else if (wickLen > body) reversalStrength = "moderate";
      } else {
        reversalStrength = "strong"; // body_and_reversal is inherently strong
      }

      // Direction after sweep
      const direction: LiquiditySweep["direction"] =
        pool.type === "buyside" ? "bearish_reversal" : "bullish_reversal";

      // Check if followed by engulfing (A+ confirmation)
      let followedByEngulfing = false;
      if (i + 1 < candles.length) {
        const next = candles[i + 1];
        if (direction === "bearish_reversal" && isBearish(next)) {
          if (next.open >= c.close && next.close <= c.open) followedByEngulfing = true;
        }
        if (direction === "bullish_reversal" && isBullish(next)) {
          if (next.open <= c.close && next.close >= c.open) followedByEngulfing = true;
        }
      }

      sweeps.push({
        pool,
        sweepCandle: {
          index: c.index,
          time: c.timestamp,
          high: c.high,
          low: c.low,
          close: c.close,
        },
        penetrationPips,
        rejectionType,
        reversalStrength,
        direction,
        followedByEngulfing,
      });

      break; // one sweep per pool
    }
  }

  return { sweeps };
}
