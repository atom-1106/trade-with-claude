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

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Per-symbol cursor — earliest ts we still need to scan. NULL on cold
 *  start so we read the per-setup checkpoint from `payload`. */
const symbolCursors = new Map<string, Date | null>();

async function sweepOne(symbol: string, tf: Timeframe): Promise<void> {
  const cursor = symbolCursors.get(symbol) ?? null;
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

  try {
    const out = await detectOutcomes({ symbol, candles, runId });
    if (out.closed.length > 0 || out.failed.length > 0) {
      log.info("lifecycleSweeper outcome", {
        symbol,
        scanned: out.scanned,
        closed: out.closed.length,
        failed: out.failed.length,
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
  if (running) return; // re-entrancy guard
  running = true;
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
  } finally {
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
