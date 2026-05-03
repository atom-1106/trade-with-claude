/**
 * Backfill — gap-fill from latest stored ts (default) or full window with --force.
 */
import type { Timeframe } from "../types.js";
import { TIMEFRAME_MINUTES } from "../types.js";
import { fetchCandles } from "./twelvedataClient.js";
import { ingestCandles } from "./candleStore.js";
import { getCandleGap } from "../db/queries.js";
import { log } from "../utils/log.js";

export interface BackfillOptions {
  days: number;
  /** Optional per-timeframe override. When a TF has an entry here it is used
   *  instead of `days`. Missing keys fall back to `days`. */
  daysByTf?: Partial<Record<Timeframe, number>>;
  force?: boolean;
  hotCapN?: number;
}

export interface BackfillReport {
  symbol: string;
  tf: Timeframe;
  added: number;
  skipped: boolean;
  reason: string;
  /** Set when the TF backfill threw — other TFs still complete. */
  error?: string;
}

const MAX_BARS_PER_CALL = 5000;

/**
 * Parse a JSON map of per-TF backfill days. Returns empty object on any
 * malformed input. Values must be positive integers; non-conforming keys
 * are dropped.
 */
export function parseBackfillDaysByTf(raw: string | null | undefined): Partial<Record<Timeframe, number>> {
  if (!raw || typeof raw !== "string") return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return {};
    const out: Partial<Record<Timeframe, number>> = {};
    for (const [k, v] of Object.entries(obj)) {
      const n = typeof v === "number" ? v : typeof v === "string" ? Number.parseInt(v, 10) : NaN;
      if (Number.isFinite(n) && n > 0 && k in TIMEFRAME_MINUTES) {
        out[k as Timeframe] = Math.floor(n);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function backfillSymbolTf(
  symbol: string,
  tf: Timeframe,
  opts: BackfillOptions,
): Promise<BackfillReport> {
  const now = new Date();
  let from: Date;
  let reason: BackfillReport["reason"];

  const effectiveDays = opts.daysByTf?.[tf] ?? opts.days;

  if (opts.force) {
    from = new Date(now.getTime() - effectiveDays * 86_400_000);
    reason = "force";
  } else {
    const gap = await getCandleGap(symbol, tf, effectiveDays, now);
    if (!gap) {
      log.debug("backfill skip — already current", { symbol, tf });
      return { symbol, tf, added: 0, skipped: true, reason: "current" };
    }
    from = gap.from;
    reason = gap.reason;
  }

  // Page in chunks: each call covers up to MAX_BARS_PER_CALL bars.
  const intervalMs = TIMEFRAME_MINUTES[tf] * 60_000;
  const pageMs = MAX_BARS_PER_CALL * intervalMs;
  let cursor = from;
  let totalAdded = 0;

  while (cursor < now) {
    // Don't request a window smaller than one interval — the current candle
    // is still forming and 12data will return "no data available" for it.
    if (now.getTime() - cursor.getTime() < intervalMs) break;

    const pageEnd = new Date(Math.min(now.getTime(), cursor.getTime() + pageMs));
    const candles = await fetchCandles(symbol, tf, { from: cursor, to: pageEnd });
    if (!candles.length) break;
    const { added } = await ingestCandles(symbol, tf, candles, opts.hotCapN ?? 500);
    totalAdded += added;
    const lastTs = new Date(candles[candles.length - 1].timestamp).getTime();
    if (lastTs <= cursor.getTime()) break; // safety — no progress
    cursor = new Date(lastTs + intervalMs);
  }

  log.info("backfill done", { symbol, tf, added: totalAdded, reason });
  return { symbol, tf, added: totalAdded, skipped: false, reason };
}

export async function backfillSymbol(
  symbol: string,
  timeframes: Timeframe[],
  opts: BackfillOptions,
): Promise<BackfillReport[]> {
  const out: BackfillReport[] = [];
  for (const tf of timeframes) {
    try {
      out.push(await backfillSymbolTf(symbol, tf, opts));
    } catch (err) {
      const msg = (err as Error).message;
      log.error("backfill tf error", { symbol, tf, msg });
      out.push({ symbol, tf, added: 0, skipped: false, reason: "error", error: msg });
    }
  }
  return out;
}
