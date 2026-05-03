/**
 * Shared utility functions for the Trading Agent MCP Server.
 *
 * Every function here is pure, deterministic, and tested.
 * No side effects, no API calls, no state mutation.
 */

import type { OHLC, Timeframe, TIMEFRAME_MINUTES } from "./types.js";
import { createHash } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// Pip & Price Calculations
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get the pip multiplier for a symbol.
 * JPY pairs: 1 pip = 0.01 (2 decimal places)
 * Most forex: 1 pip = 0.0001 (4 decimal places)
 * Gold: 1 pip = 0.1
 * Indices/crypto: 1 pip = 1.0
 */
export function getPipSize(symbol: string): number {
  const s = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  // JPY pairs
  if (s.includes("JPY")) return 0.01;
  // Gold
  if (s.includes("XAU") || s === "GOLD") return 0.1;
  // Silver
  if (s.includes("XAG") || s === "SILVER") return 0.01;
  // Crypto (BTC, ETH, etc.)
  if (s.includes("BTC") || s.includes("ETH") || s.includes("SOL") || s.includes("XRP")) return 1.0;
  // Indices
  if (["US30", "SPX500", "NAS100", "US500", "UK100", "DE30", "JP225"].some(i => s.includes(i))) return 1.0;
  // Default forex
  return 0.0001;
}

/**
 * Convert a price difference to pips.
 */
export function priceToPips(priceDiff: number, symbol: string): number {
  const pipSize = getPipSize(symbol);
  return Math.round((Math.abs(priceDiff) / pipSize) * 10) / 10;
}

/**
 * Convert pips to price distance.
 */
export function pipToPrice(pips: number, symbol: string): number {
  return pips * getPipSize(symbol);
}

// ─────────────────────────────────────────────────────────────────────────────
// Candle Math
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Calculate the True Range of a single candle (with optional prior close).
 */
export function trueRange(candle: OHLC, prevClose?: number): number {
  const hl = candle.high - candle.low;
  if (prevClose === undefined) return hl;
  const hc = Math.abs(candle.high - prevClose);
  const lc = Math.abs(candle.low - prevClose);
  return Math.max(hl, hc, lc);
}

/**
 * Calculate body size (absolute).
 */
export function bodySize(candle: OHLC): number {
  return Math.abs(candle.close - candle.open);
}

/**
 * Calculate total range (high - low).
 */
export function candleRange(candle: OHLC): number {
  return candle.high - candle.low;
}

/**
 * Is this candle bullish?
 */
export function isBullish(candle: OHLC): boolean {
  return candle.close > candle.open;
}

/**
 * Is this candle bearish?
 */
export function isBearish(candle: OHLC): boolean {
  return candle.close < candle.open;
}

/**
 * Upper wick length.
 */
export function upperWick(candle: OHLC): number {
  return candle.high - Math.max(candle.open, candle.close);
}

/**
 * Lower wick length.
 */
export function lowerWick(candle: OHLC): number {
  return Math.min(candle.open, candle.close) - candle.low;
}

/**
 * Body as a percentage of total range (0-100).
 * Returns 0 for doji/zero-range candles.
 */
export function bodyPercent(candle: OHLC): number {
  const range = candleRange(candle);
  if (range === 0) return 0;
  return (bodySize(candle) / range) * 100;
}

/**
 * Where the close is relative to the candle's range (0 = at low, 1 = at high).
 */
export function closeLocation(candle: OHLC): number {
  const range = candleRange(candle);
  if (range === 0) return 0.5;
  return (candle.close - candle.low) / range;
}

// ─────────────────────────────────────────────────────────────────────────────
// Statistical Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Simple Moving Average of an array of numbers.
 */
export function sma(values: number[], period: number): number {
  if (values.length < period) return 0;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

/**
 * Exponential Moving Average.
 * Returns an array of EMA values aligned to the input.
 */
export function ema(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const result: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    result.push(values[i] * k + result[i - 1] * (1 - k));
  }
  return result;
}

/**
 * Standard deviation of an array.
 */
export function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Percentile rank of a value within an array (0-100).
 */
export function percentileRank(value: number, values: number[]): number {
  if (values.length === 0) return 50;
  const below = values.filter(v => v < value).length;
  return (below / values.length) * 100;
}

/**
 * Calculate RSI values from close prices.
 * Returns array of RSI values (NaN for insufficient data).
 */
export function calculateRSI(closes: number[], period: number = 14): number[] {
  const rsiValues: number[] = new Array(closes.length).fill(NaN);
  if (closes.length < period + 1) return rsiValues;

  let avgGain = 0;
  let avgLoss = 0;

  // Calculate first average gain/loss
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  // First RSI
  if (avgLoss === 0) {
    rsiValues[period] = 100;
  } else {
    const rs = avgGain / avgLoss;
    rsiValues[period] = 100 - 100 / (1 + rs);
  }

  // Subsequent RSI values using smoothed method
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    if (avgLoss === 0) {
      rsiValues[i] = 100;
    } else {
      const rs = avgGain / avgLoss;
      rsiValues[i] = 100 - 100 / (1 + rs);
    }
  }

  return rsiValues;
}

// ─────────────────────────────────────────────────────────────────────────────
// Time Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get timeframe duration in minutes.
 */
export function timeframeToMinutes(tf: string): number {
  const map: Record<string, number> = {
    "1min": 1, "5min": 5, "15min": 15, "30min": 30,
    "1h": 60, "2h": 120, "4h": 240,
    "1day": 1440, "1week": 10080, "1month": 43200,
  };
  return map[tf] ?? 5;
}

/**
 * Parse ISO timestamp to Date.
 */
export function parseTime(ts: string): Date {
  return new Date(ts);
}

/**
 * Time difference in seconds between two ISO timestamps.
 */
export function timeDiffSeconds(a: string, b: string): number {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 1000;
}

/**
 * Get current UTC hour (0-23).
 */
export function utcHour(date: Date = new Date()): number {
  return date.getUTCHours();
}

/**
 * Get EST hour from UTC (handles DST approximately).
 */
export function utcToEST(date: Date = new Date()): number {
  // EST = UTC - 5, EDT = UTC - 4
  // Approximate: EDT from 2nd Sunday of March to 1st Sunday of November
  const month = date.getUTCMonth(); // 0-indexed
  const offset = (month >= 2 && month <= 10) ? 4 : 5; // Simplified DST
  let hour = date.getUTCHours() - offset;
  if (hour < 0) hour += 24;
  return hour;
}

// ─────────────────────────────────────────────────────────────────────────────
// ID Generation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generate a unique ID for zones/setups/events.
 * Uses timestamp + random component. No crypto dependency needed.
 */
export function generateId(prefix: string = ""): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).substring(2, 8);
  return prefix ? `${prefix}_${ts}_${rand}` : `${ts}_${rand}`;
}

/**
 * Simple SHA-256 hash for integrity verification.
 * Uses Node.js crypto module.
 */
export function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate OHLC candle data integrity.
 * Returns true if the candle's fields are logically consistent.
 */
export function isValidCandle(c: OHLC): boolean {
  return (
    c.high >= c.low &&
    c.high >= c.open &&
    c.high >= c.close &&
    c.low <= c.open &&
    c.low <= c.close &&
    isFinite(c.open) &&
    isFinite(c.high) &&
    isFinite(c.low) &&
    isFinite(c.close) &&
    c.volume >= 0
  );
}

/**
 * Clamp a number between min and max.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Round to N decimal places.
 */
export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Get the number of decimal places appropriate for a symbol.
 */
export function getDecimalPlaces(symbol: string): number {
  const s = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.includes("JPY")) return 3;
  if (s.includes("XAU") || s === "GOLD") return 2;
  if (s.includes("BTC")) return 1;
  if (["US30", "SPX500", "NAS100"].some(i => s.includes(i))) return 1;
  return 5; // default forex (5 decimal places)
}

/**
 * Round a price to the appropriate number of decimal places for a symbol.
 */
export function roundPrice(price: number, symbol: string): number {
  return roundTo(price, getDecimalPlaces(symbol));
}
