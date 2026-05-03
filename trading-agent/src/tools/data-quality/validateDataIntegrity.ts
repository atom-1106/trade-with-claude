/**
 * A2. ValidateDataIntegrity
 *
 * Checks OHLC data for errors, anomalies, and corruption.
 * If any downstream tool processes bad data, it produces fake signals → losses.
 *
 * Checks performed:
 *   - high >= low, high >= open, high >= close (impossible OHLC)
 *   - No timestamp gaps (missing candles)
 *   - No duplicate timestamps
 *   - No single candle > 5× ATR (potential data spike)
 *   - No 10+ identical consecutive candles (stale/frozen feed)
 *   - Volume not zero for extended periods
 */

import type { OHLC } from "../../types.js";
import { isValidCandle, trueRange, timeframeToMinutes } from "../../utils.js";

/** Heuristic: detect a forex pair like "EUR/USD", "GBP/JPY", etc. */
function isForexSymbol(symbol: string): boolean {
  return /^[A-Z]{3}\/[A-Z]{3}$/.test(symbol);
}

/**
 * Returns true when a gap between two consecutive candles is fully
 * explained by the forex market being closed:
 *   - Weekend close: roughly Friday 21:00 UTC → Sunday 22:00 UTC.
 *   - Daily session rollover: 21:00–22:00 UTC every weekday on intraday TFs
 *     (~1h dead zone where ticks are sparse and brokers may publish no candle).
 * Conservative ranges so we don't mask real outages.
 */
function isExpectedForexGap(prevMs: number, currMs: number, tfMinutes: number): boolean {
  const gapMs = currMs - prevMs;

  // Weekend: gap is ≤ ~55h and crosses a Saturday (UTC). The forex market is
  // closed roughly Fri 21:00 UTC → Sun 22:00 UTC; any such interval contains
  // at least part of Saturday in UTC.
  if (gapMs <= 55 * 60 * 60 * 1000) {
    // Walk hour-by-hour through the gap and check for any Saturday slot.
    // Bounded loop: 55 iterations max.
    const stepMs = 60 * 60 * 1000;
    for (let t = prevMs; t <= currMs; t += stepMs) {
      if (new Date(t).getUTCDay() === 6) return true;
    }
  }

  // Daily rollover (intraday only): ≤ ~90 min gap that brackets 21:00 UTC.
  if (tfMinutes < 1440 && gapMs <= 90 * 60 * 1000) {
    const prev = new Date(prevMs);
    const curr = new Date(currMs);
    const startedBeforeRollover = prev.getUTCHours() < 22;
    const endedAfterRollover = curr.getUTCHours() >= 22 || curr.getUTCDate() !== prev.getUTCDate();
    if (startedBeforeRollover && endedAfterRollover) return true;
  }

  return false;
}

export interface ValidateDataIntegrityInput {
  candles: OHLC[];
  symbol: string;
  timeframe: string;
}

export interface DataIssue {
  type:
    | "impossible_ohlc"
    | "missing_candle"
    | "duplicate_timestamp"
    | "spike_anomaly"
    | "zero_volume"
    | "flat_candle_sequence";
  index: number;
  details: string;
}

export interface ValidateDataIntegrityOutput {
  valid: boolean;
  issues: DataIssue[];
  cleanedCandles: OHLC[];
  trustScore: number; // 0-100
}

export function validateDataIntegrity(input: ValidateDataIntegrityInput): ValidateDataIntegrityOutput {
  const { candles, symbol, timeframe } = input;
  const issues: DataIssue[] = [];

  if (candles.length === 0) {
    return { valid: false, issues: [{ type: "missing_candle", index: 0, details: "No candles provided" }], cleanedCandles: [], trustScore: 0 };
  }

  const tfMinutes = timeframeToMinutes(timeframe);
  const tfMs = tfMinutes * 60 * 1000;
  const forex = isForexSymbol(symbol);
  // Forex spot has no centralized exchange — TwelveData (and most providers)
  // return volume=0 for FX. Skip the zero-volume check entirely so we don't
  // flood the issue list with false positives.
  const checkZeroVolume = !forex;
  // Spike threshold: 5× ATR is too tight for FX where session opens often
  // produce 6–8× ATR ticks; bump to 8× for forex.
  const spikeMultiplier = forex ? 8 : 5;

  // Calculate ATR for spike detection (simple average of true ranges).
  // Use a wider sample (up to 100) so the baseline reflects mixed sessions.
  let avgTR = 0;
  let trCount = 0;
  for (let i = 1; i < Math.min(candles.length, 100); i++) {
    const tr = trueRange(candles[i], candles[i - 1].close);
    if (tr > 0) { avgTR += tr; trCount++; }
  }
  if (trCount > 0) avgTR /= trCount;

  const cleanedCandles: OHLC[] = [];
  const seenTimestamps = new Set<string>();
  let flatCount = 0;
  let zeroVolumeCount = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];

    // Check 1: Impossible OHLC
    if (!isValidCandle(c)) {
      issues.push({
        type: "impossible_ohlc",
        index: i,
        details: `O=${c.open} H=${c.high} L=${c.low} C=${c.close} — OHLC logic violated`,
      });
      continue; // Skip this candle in cleaned output
    }

    // Check 2: Duplicate timestamps
    if (seenTimestamps.has(c.timestamp)) {
      issues.push({
        type: "duplicate_timestamp",
        index: i,
        details: `Duplicate timestamp ${c.timestamp}`,
      });
      continue;
    }
    seenTimestamps.add(c.timestamp);

    // Check 3: Missing candles (gap between timestamps > 1.5× expected).
    // For forex, ignore weekend closes and the daily 21:00 UTC rollover —
    // these are scheduled market closures, not data quality problems.
    if (i > 0) {
      const prevTime = new Date(candles[i - 1].timestamp).getTime();
      const currTime = new Date(c.timestamp).getTime();
      const gap = currTime - prevTime;
      // Allow 1.5x tolerance (for market close gaps, use 3x for daily)
      const tolerance = tfMinutes >= 1440 ? tfMs * 3 : tfMs * 1.5;
      if (gap > tolerance && !(forex && isExpectedForexGap(prevTime, currTime, tfMinutes))) {
        const missingCount = Math.floor(gap / tfMs) - 1;
        issues.push({
          type: "missing_candle",
          index: i,
          details: `Gap of ${Math.round(gap / 60000)} min between candles (expected ${tfMinutes} min), ~${missingCount} candle(s) missing`,
        });
      }
    }

    // Check 4: Spike anomaly (single candle > 5× ATR)
    if (avgTR > 0 && i > 0) {
      const tr = trueRange(c, candles[i - 1].close);
      if (tr > avgTR * spikeMultiplier) {
        issues.push({
          type: "spike_anomaly",
          index: i,
          details: `True range ${tr.toFixed(5)} is ${(tr / avgTR).toFixed(1)}× average (${avgTR.toFixed(5)})`,
        });
        // Still include but flag it — spike might be real (news)
      }
    }

    // Check 5: Zero volume (skipped for forex — no real volume from feed)
    if (checkZeroVolume) {
      if (c.volume === 0) {
        zeroVolumeCount++;
        if (zeroVolumeCount >= 5) {
          issues.push({
            type: "zero_volume",
            index: i,
            details: `${zeroVolumeCount} consecutive zero-volume candles`,
          });
        }
      } else {
        zeroVolumeCount = 0;
      }
    }

    // Check 6: Flat candle sequence (identical close prices)
    if (i > 0 && c.close === candles[i - 1].close && c.high === candles[i - 1].high && c.low === candles[i - 1].low) {
      flatCount++;
      if (flatCount >= 10) {
        issues.push({
          type: "flat_candle_sequence",
          index: i,
          details: `${flatCount} consecutive identical candles — possible frozen/stale feed`,
        });
      }
    } else {
      flatCount = 0;
    }

    cleanedCandles.push(c);
  }

  // Trust score: 100 minus deductions for issues
  const issueDeductions: Record<DataIssue["type"], number> = {
    impossible_ohlc: 15,
    missing_candle: 5,
    duplicate_timestamp: 10,
    spike_anomaly: 5,
    zero_volume: 3,
    flat_candle_sequence: 20,
  };

  let trustScore = 100;
  for (const issue of issues) {
    trustScore -= issueDeductions[issue.type] ?? 5;
  }
  trustScore = Math.max(0, Math.min(100, trustScore));

  // Valid = no critical issues (impossible_ohlc, flat_sequence) and trust > 50
  const hasCritical = issues.some(i =>
    i.type === "impossible_ohlc" || i.type === "flat_candle_sequence",
  );
  const valid = !hasCritical && trustScore >= 50;

  return { valid, issues, cleanedCandles, trustScore };
}
