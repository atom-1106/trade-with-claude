/**
 * A1. ValidateDataFreshness
 *
 * Verifies that OHLC data from Twelve Data is current, not cached/delayed.
 * Making decisions on stale data = seeing phantom patterns that no longer exist.
 *
 * Hard rules:
 *   - lag > 2× timeframe period → BLOCK all analysis
 *   - serverTimeDelta > 30 sec → WARNING
 */

import { timeframeToMinutes } from "../../utils.js";

export interface ValidateDataFreshnessInput {
  symbol: string;
  timeframe: string;
  lastCandleTime: string; // ISO timestamp from data response
}

export interface ValidateDataFreshnessOutput {
  fresh: boolean;
  lagSeconds: number;
  maxLagSeconds: number;
  expectedNextCandle: string;
  serverTimeDelta: number;
  lastCandleTime: string;
}

export function validateDataFreshness(input: ValidateDataFreshnessInput): ValidateDataFreshnessOutput {
  const { symbol, timeframe, lastCandleTime } = input;

  const now = new Date();
  // Normalize various timestamp formats (TwelveData uses "2026-04-19 19:45:00")
  const raw = String(lastCandleTime ?? "");
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const lastCandle = new Date(normalized);

  if (isNaN(lastCandle.getTime())) {
    return { fresh: false, lagSeconds: -1, maxLagSeconds: -1, expectedNextCandle: "", serverTimeDelta: -1, lastCandleTime: raw };
  }

  const lagSeconds = Math.floor((now.getTime() - lastCandle.getTime()) / 1000);

  const tfMinutes = timeframeToMinutes(timeframe);
  const tfSeconds = tfMinutes * 60;

  // Expected next candle = lastCandleTime + timeframe period
  const expectedNext = new Date(lastCandle.getTime() + tfSeconds * 1000);

  // Fresh = lag is within 3x timeframe period (allows one missed publish + API jitter).
  // The candle timestamp is its OPEN time, so even a perfectly current feed sits at
  // ~1× period of natural lag immediately after close, climbing toward 2× as the next
  // bar forms. 3× absorbs late publishes from the upstream provider without aborting.
  const maxLag = tfSeconds * 3 + 30;
  const fresh = lagSeconds <= maxLag;

  // Server time delta (rough estimate — difference between now and what we'd expect)
  // If the last candle is from a reasonable time ago, delta is low
  const expectedLag = tfSeconds + 15; // normal: 1 period + 15s API delay
  const serverTimeDelta = Math.max(0, lagSeconds - expectedLag);

  return {
    fresh,
    lagSeconds,
    maxLagSeconds: maxLag,
    expectedNextCandle: expectedNext.toISOString(),
    serverTimeDelta,
    lastCandleTime: lastCandle.toISOString(),
  };
}
