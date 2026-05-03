/**
 * Layer C — pluggable replay harness.
 *
 * The default skipped-trade outcome in Layer C comes from a coarse TP/SL
 * walk over the WAL's captured forward candles (`simulateSkipped`). For
 * higher fidelity, a caller can inject a `ReplayContext` that produces
 * outcomes via the real trading-agent pipeline (e.g. loading the
 * snapshot referenced by `snapshotPath`, replaying entry_confirm /
 * management steps, and returning the actual projected pnl).
 *
 * Contract:
 *   - `resolveSkipped(event)` returns an outcome or null.
 *   - Returning null means "defer to the built-in simulator".
 *   - Must be SYNC: Layer C sweeps are pure/non-async. If your replay is
 *     async, pre-populate a cache inside the runner before invoking the
 *     sweep (see `prefetchReplay` below).
 */
import type { WalTradeSkipped } from "../../wal/types.js";

export interface ReplayOutcome {
  outcome: "win" | "loss";
  pnlPips: number;
}

export interface ReplayContext {
  resolveSkipped(event: WalTradeSkipped): ReplayOutcome | null;
}

/**
 * Helper: wrap a pre-computed `eventId → outcome` map as a ReplayContext.
 * Use this after an async prefetch pass (e.g. hitting the real replay
 * harness once per event).
 */
export function replayFromCache(cache: Map<string, ReplayOutcome>): ReplayContext {
  return {
    resolveSkipped(ev) {
      return cache.get(ev.eventId) ?? null;
    },
  };
}

/**
 * Async prefetch. Given a list of skipped events and an async resolver
 * (e.g. a real-pipeline replay), populate a cache usable via
 * `replayFromCache`. Failed resolutions are silently skipped; the
 * fallback simulator will cover those events.
 */
export async function prefetchReplay(
  events: WalTradeSkipped[],
  resolver: (ev: WalTradeSkipped) => Promise<ReplayOutcome | null>,
  maxConcurrency = 4,
): Promise<Map<string, ReplayOutcome>> {
  const cache = new Map<string, ReplayOutcome>();
  let i = 0;
  async function worker() {
    while (i < events.length) {
      const idx = i++;
      const ev = events[idx];
      try {
        const r = await resolver(ev);
        if (r) cache.set(ev.eventId, r);
      } catch {
        /* swallow — fallback simulator handles */
      }
    }
  }
  await Promise.all(Array.from({ length: maxConcurrency }, worker));
  return cache;
}
