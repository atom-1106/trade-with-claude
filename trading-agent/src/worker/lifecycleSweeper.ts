/**
 * Atlas v2 Phase 2.5 patch — Setup lifecycle sweeper.
 *
 * Independent loop that runs every `LIFECYCLE_SWEEP_INTERVAL_MS` (default
 * 7000 ms) per active symbol, decoupled from the LLM-driven tick. For each
 * symbol it:
 *
 *   1. Loads every entry-TF candle since the per-setup checkpoint
 *      (`payload.lastReevalTs` for armed setups, `payload.lastOutcomeCheckTs`
 *      for triggered_open setups) using `getCandlesSince`.
 *   2. Calls `reevaluateAtlasSetups` and `detectOutcomes` with the full
 *      sequence so trigger / SL / TP detection cannot silently miss a
 *      wick between ticks.
 *   3. Each helper advances its checkpoint to the last candle scanned
 *      (handled internally), keeping subsequent sweeps strictly
 *      incremental.
 *
 * This is fire-and-forget: errors are logged and swallowed; one bad
 * symbol never blocks the loop.
 */

import { loadConfig } from "../config/env.js";
import { getProfile } from "../optimization/profiles.js";
import { getCandlesSince } from "../db/timescale.js";
import { reevaluateAtlasSetups } from "./agentSetupReevaluator.js";
import { detectOutcomes } from "../agent/postmortem/outcomeJob.js";
import { log } from "../utils/log.js";
import type { OHLC, Timeframe } from "../types.js";

const SWEEP_LIMIT = 1000;
// Emit a heartbeat log every N completed tick cycles, even when no
// triggers/closes occurred. Prevents the loop going silently dead
// (the 2026-05-21 #419/#420 incident — the sweeper appeared frozen
// because logs were entirely conditional on activity).
const HEARTBEAT_EVERY_N_TICKS = 60; // ~7 min at 7s interval

let timer: NodeJS.Timeout | null = null;
let running = false;
let tickCount = 0;
let lastTickEndedAt: number = 0;

/** Per-symbol cursor — earliest ts we still need to scan. NULL on cold
 *  start so we read the per-setup checkpoint from `payload`. */
const symbolCursors = new Map<string, Date | null>();

/** F-7 (2026-06-05 fix-effectiveness) — separate cursor for the optional
 *  1-minute outcome scan (OUTCOME_SCAN_M1). Kept distinct from
 *  `symbolCursors` so the coarse entry-TF reeval cursor and the fine
 *  outcome cursor advance independently. */
const outcomeCursors = new Map<string, Date | null>();

async function sweepOne(symbol: string, tf: Timeframe): Promise<void> {
  const sweepStartMs = Date.now();
  const cursor = symbolCursors.get(symbol) ?? null;
  // P0.1 (audit-fix-plan-may26): alert when the symbol cursor lags more
  // than 5x the sweep interval. The #486 bug had a 71-minute gap between
  // the real SL touch and the outcome_job close — we want a screaming
  // log line the moment we see a stale cursor, not a postmortem.
  if (cursor != null) {
    const cursorMs = cursor.getTime();
    const lagMs = sweepStartMs - cursorMs;
    const interval = Math.max(1, Number(process.env.LIFECYCLE_SWEEP_INTERVAL_MS ?? 7000));
    if (lagMs > interval * 5) {
      log.warn("lifecycleSweeper: cursor lag exceeds 5x interval", {
        symbol, lagMs, cursorIso: cursor.toISOString(), intervalMs: interval,
      });
    }
  }
  let candles: OHLC[] = [];
  try {
    candles = await getCandlesSince(symbol, tf, cursor, SWEEP_LIMIT);
  } catch (err) {
    log.warn("lifecycleSweeper: getCandlesSince failed", {
      symbol, tf, msg: (err as Error).message,
    });
    return;
  }
  if (candles.length === 0) return;

  const runId = `sweep-${symbol}-${Date.now()}`;
  try {
    const reeval = await reevaluateAtlasSetups({ symbol, candles, runId });
    if (reeval.triggered.length > 0 || reeval.expired.length > 0 || reeval.failed.length > 0) {
      log.info("lifecycleSweeper reeval", {
        symbol,
        scanned: reeval.scanned,
        triggered: reeval.triggered.length,
        expired: reeval.expired.length,
        failed: reeval.failed.length,
        candles: candles.length,
      });
    }
  } catch (err) {
    log.warn("lifecycleSweeper reeval failed", { symbol, msg: (err as Error).message });
  }

  // F-7 (2026-06-05 fix-effectiveness) — optionally scan outcomes (SL/TP
  // touch + auto-trail BE+) on 1-minute candles instead of the entry
  // timeframe. On a 15min entry TF, getCandlesSince only returns CLOSED
  // 15min bars, so a stop/target touch — or the +1.5R MFE that should arm
  // the auto-trail — is invisible until the bar closes, up to a 15-minute
  // lag (the #659 ~40-min BE+ lag). Enabling OUTCOME_SCAN_M1 fetches the
  // 1min stream so touches/MFE are seen within ~1 min; the reeval (entry/
  // arm logic) stays on the entry TF. Default off → unchanged behaviour.
  let outcomeCandles = candles;
  if (process.env.OUTCOME_SCAN_M1 === "true" && tf !== "1min") {
    const oCursor = outcomeCursors.get(symbol) ?? null;
    try {
      const m1 = await getCandlesSince(symbol, "1min", oCursor, SWEEP_LIMIT);
      if (m1.length > 0) {
        outcomeCandles = m1;
        outcomeCursors.set(symbol, new Date(m1[m1.length - 1].timestamp));
      }
    } catch (err) {
      log.warn("lifecycleSweeper: m1 outcome fetch failed", {
        symbol, msg: (err as Error).message,
      });
    }
  }

  try {
    const out = await detectOutcomes({ symbol, candles: outcomeCandles, runId });
    if (out.closed.length > 0 || out.failed.length > 0) {
      // P0.1: surface detection latency per closed setup. `firstTouchTs`
      // (the exit candle's open) vs `detectedAt` (wall clock) shows how
      // long the outcome lag was. >2 sweep intervals is suspicious.
      const detectedAtIso = new Date().toISOString();
      log.info("lifecycleSweeper outcome", {
        symbol,
        scanned: out.scanned,
        closed: out.closed.length,
        failed: out.failed.length,
        detectedAt: detectedAtIso,
        sweepLatencyMs: Date.now() - sweepStartMs,
      });
    }
  } catch (err) {
    log.warn("lifecycleSweeper outcome failed", { symbol, msg: (err as Error).message });
  }

  // Advance the symbol-level cursor to the latest candle we just scanned;
  // next sweep only fetches strictly newer rows. Per-setup checkpoints in
  // payload are the authoritative ones — this is just an optimisation to
  // avoid pulling the same recent N candles every 7s when nothing changed.
  const lastTs = candles[candles.length - 1].timestamp;
  symbolCursors.set(symbol, new Date(lastTs));
}

async function tickAllSymbols(): Promise<void> {
  if (running) {
    // Re-entrancy guard — but warn if we've been "running" for too long,
    // which would indicate a hung sweep.
    const stuckMs = lastTickEndedAt ? Date.now() - lastTickEndedAt : 0;
    if (stuckMs > 60_000) {
      log.warn("lifecycleSweeper: previous tick still running, possibly hung", {
        stuckMs,
        tickCount,
      });
    }
    return;
  }
  running = true;
  const startedAt = Date.now();
  try {
    const cfg = loadConfig();
    const profile = getProfile(cfg.PROFILE);
    const tf = profile.entryTimeframe as Timeframe;
    for (const symbol of cfg.symbolList) {
      try {
        await sweepOne(symbol, tf);
      } catch (err) {
        log.warn("lifecycleSweeper sweepOne failed", {
          symbol, msg: (err as Error).message,
        });
      }
    }
    tickCount += 1;
    if (tickCount % HEARTBEAT_EVERY_N_TICKS === 1) {
      log.info("lifecycleSweeper heartbeat", {
        tickCount,
        durationMs: Date.now() - startedAt,
        symbols: cfg.symbolList.length,
        cursors: Array.from(symbolCursors.entries()).map(([s, d]) => ({
          symbol: s,
          cursor: d ? d.toISOString() : null,
        })),
      });
    }
  } finally {
    lastTickEndedAt = Date.now();
    running = false;
  }
}

export function startLifecycleSweeper(): void {
  if (timer) return;
  const intervalMs = Number(process.env.LIFECYCLE_SWEEP_INTERVAL_MS ?? 7000);
  log.info("lifecycleSweeper start", { intervalMs });
  // First sweep on boot so any in-flight setups get picked up immediately.
  void tickAllSymbols();
  timer = setInterval(() => { void tickAllSymbols(); }, intervalMs);
  // Don't keep the event loop alive solely for this timer.
  if (typeof timer.unref === "function") timer.unref();
}

export function stopLifecycleSweeper(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
