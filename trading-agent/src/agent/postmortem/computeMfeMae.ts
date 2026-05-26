/**
 * Deterministic MFE / MAE computation for postmortems (Phase 5 C3, 2026-05-17).
 *
 * Walks the m1 candle stream between entry_ts and exit_ts, finding the
 * highest favorable excursion and the worst adverse excursion (both in
 * R-multiples relative to the planned risk = |entry - stop|).
 *
 * Pure / deterministic. Returns null fields when inputs are insufficient
 * (no candles, missing entry/stop, zero risk) so callers can fall back
 * to the LLM-supplied estimate without overwriting valid data.
 */

export interface MfeMaeCandle {
  high: number;
  low: number;
}

export interface ComputeMfeMaeInput {
  direction: "long" | "short" | null;
  entry: number | null;
  stop: number | null;
  candles: MfeMaeCandle[];
}

export interface ComputeMfeMaeResult {
  mfe: number | null;
  mae: number | null;
  /** Reason the compute returned nulls (null when both values produced). */
  skippedReason:
    | null
    | "missing_direction"
    | "missing_entry_or_stop"
    | "zero_risk"
    | "no_candles";
}

export function computeMfeMae(input: ComputeMfeMaeInput): ComputeMfeMaeResult {
  const { direction, entry, stop, candles } = input;
  if (direction !== "long" && direction !== "short") {
    return { mfe: null, mae: null, skippedReason: "missing_direction" };
  }
  if (entry == null || stop == null || !Number.isFinite(entry) || !Number.isFinite(stop)) {
    return { mfe: null, mae: null, skippedReason: "missing_entry_or_stop" };
  }
  const risk = Math.abs(entry - stop);
  if (risk <= 0) {
    return { mfe: null, mae: null, skippedReason: "zero_risk" };
  }
  if (!candles || candles.length === 0) {
    return { mfe: null, mae: null, skippedReason: "no_candles" };
  }
  let maxFavor = 0;
  let maxAdverse = 0;
  for (const c of candles) {
    if (!Number.isFinite(c.high) || !Number.isFinite(c.low)) continue;
    const favorPrice = direction === "long" ? c.high : c.low;
    const adversePrice = direction === "long" ? c.low : c.high;
    const favorR = direction === "long"
      ? (favorPrice - entry) / risk
      : (entry - favorPrice) / risk;
    const adverseR = direction === "long"
      ? (adversePrice - entry) / risk
      : (entry - adversePrice) / risk;
    if (favorR > maxFavor) maxFavor = favorR;
    if (adverseR < maxAdverse) maxAdverse = adverseR;
  }
  return { mfe: maxFavor, mae: maxAdverse, skippedReason: null };
}
