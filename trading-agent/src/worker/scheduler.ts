/**
 * Drift-corrected scheduler. Runs `runSymbolTick` for every configured symbol
 * once per `TICK_INTERVAL_MS`, with bounded per-symbol concurrency.
 *
 * Exposes additive control surface used by the operator UI:
 *   - pause() / resume() — soft-stop ticking without tearing the loop down.
 *   - tickNow(symbol)     — out-of-band single-symbol tick.
 *   - getState()          — snapshot of scheduler + last reports per symbol.
 *   - subscribe(cb)       — push notifications on every state change.
 */
import { loadConfig } from "../config/env.js";
import { runPool } from "./pool.js";
import { runSymbolTick, type TickReport } from "./tick.js";
import { log } from "../utils/log.js";

let stopping = false;
let paused = false;
let timer: NodeJS.Timeout | null = null;

const startedAt = Date.now();
let lastTickAt: number | null = null;
let lastBatchMs: number | null = null;
let nextTickAt: number | null = null;
let tickCount = 0;
let errorCount = 0;
const lastReports: Map<string, TickReport & { at: number }> = new Map();

type Listener = () => void;
const listeners: Set<Listener> = new Set();

function notify(): void {
  for (const cb of listeners) {
    try { cb(); } catch { /* swallow */ }
  }
}

function recordReports(reports: { ok: boolean; item: string; value?: TickReport; error?: Error }[], batchMs: number): void {
  const now = Date.now();
  for (const r of reports) {
    if (r.ok && r.value) {
      lastReports.set(r.value.symbol, { ...r.value, at: now });
    } else {
      const sym = r.item;
      const prev = lastReports.get(sym);
      lastReports.set(sym, {
        ...(prev ?? { symbol: sym, fetched: 0, ingested: 0, skipped: false, verdict: "error", durationMs: 0 }),
        verdict: "error",
        error: r.error?.message ?? "unknown",
        at: now,
      });
      errorCount++;
    }
  }
  tickCount++;
  lastTickAt = now;
  lastBatchMs = batchMs;
  notify();
}

export function start(): void {
  const cfg = loadConfig();
  log.info("scheduler started", {
    symbols: cfg.symbolList,
    intervalMs: cfg.TICK_INTERVAL_MS,
    maxConcurrency: cfg.MAX_CONCURRENCY,
    profile: cfg.PROFILE,
  });

  const tick = async (): Promise<void> => {
    if (stopping) return;
    if (paused) {
      // Re-arm a small wakeup so resume() picks up quickly.
      scheduleNext(cfg.TICK_INTERVAL_MS, 0);
      return;
    }
    // T10 (2026-05-20) — schedule mask. Skip ticking during configured
    // low-vol IST hours. Re-read cfg each tick so dashboard changes are
    // picked up without a restart.
    const live = loadConfig();
    if (live.skipHoursIstSet.size > 0) {
      const istHour = Number(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: "Asia/Kolkata",
          hour: "2-digit",
          hour12: false,
        }).format(new Date()),
      );
      if (live.skipHoursIstSet.has(istHour)) {
        log.info("scheduler skip (SKIP_HOURS_IST)", { istHour });
        scheduleNext(cfg.TICK_INTERVAL_MS, 0);
        return;
      }
    }
    const t0 = Date.now();
    try {
      const results = await runPool<string, TickReport>(
        cfg.symbolList,
        runSymbolTick,
        cfg.MAX_CONCURRENCY,
      );
      recordReports(results, Date.now() - t0);
      for (const r of results) {
        if (r.ok && r.value) {
          const v = r.value;
          log.info("tick ok", { symbol: v.symbol, verdict: v.verdict, grade: v.grade ?? null, score: v.score ?? null, fetched: v.fetched, ingested: v.ingested, ms: v.durationMs });
        } else {
          log.error("tick error", { symbol: r.item, msg: r.error?.message });
        }
      }
    } catch (err) {
      errorCount++;
      log.error("tick batch failed", { msg: (err as Error).message });
      notify();
    } finally {
      if (!stopping) scheduleNext(cfg.TICK_INTERVAL_MS, Date.now() - t0);
    }
  };

  // Run first tick immediately, then schedule.
  void tick();
}

function scheduleNext(intervalMs: number, lastTookMs: number): void {
  // Drift correction: if last tick took 12s and interval is 5min, sleep 5min - 12s.
  const wait = Math.max(1_000, intervalMs - lastTookMs);
  nextTickAt = Date.now() + wait;
  timer = setTimeout(() => {
    void runOnce();
  }, wait);
  notify();
}

async function runOnce(): Promise<void> {
  if (stopping) return;
  if (paused) {
    const cfg = loadConfig();
    scheduleNext(cfg.TICK_INTERVAL_MS, 0);
    return;
  }
  const cfg = loadConfig();
  const t0 = Date.now();
  try {
    const results = await runPool<string, TickReport>(cfg.symbolList, runSymbolTick, cfg.MAX_CONCURRENCY);
    recordReports(results, Date.now() - t0);
    for (const r of results) {
      if (r.ok && r.value) log.info("tick ok", r.value as unknown as Record<string, unknown>);
      else log.error("tick error", { symbol: r.item, msg: r.error?.message });
    }
  } finally {
    if (!stopping) scheduleNext(cfg.TICK_INTERVAL_MS, Date.now() - t0);
  }
}

export async function stop(): Promise<void> {
  stopping = true;
  if (timer) { clearTimeout(timer); timer = null; }
  log.info("scheduler stopping");
  notify();
}

// ── Additive control surface used by the operator UI ──────────────────────

export function pause(): void {
  if (paused) return;
  paused = true;
  log.info("scheduler paused");
  notify();
}

export function resume(): void {
  if (!paused) return;
  paused = false;
  log.info("scheduler resumed");
  // Wake the loop right away rather than waiting for the next scheduled fire.
  if (timer) { clearTimeout(timer); timer = null; }
  void runOnce();
}

export async function tickNow(symbol: string): Promise<TickReport> {
  const t0 = Date.now();
  try {
    const report = await runSymbolTick(symbol);
    lastReports.set(symbol, { ...report, at: Date.now() });
    tickCount++;
    lastTickAt = Date.now();
    lastBatchMs = Date.now() - t0;
    notify();
    return report;
  } catch (err) {
    errorCount++;
    const fail: TickReport = {
      symbol,
      fetched: 0,
      ingested: 0,
      skipped: false,
      verdict: "error",
      durationMs: Date.now() - t0,
      error: (err as Error).message,
    };
    lastReports.set(symbol, { ...fail, at: Date.now() });
    notify();
    return fail;
  }
}

export interface SchedulerSnapshot {
  running: boolean;
  paused: boolean;
  startedAt: number;
  uptimeMs: number;
  intervalMs: number;
  maxConcurrency: number;
  profile: string;
  symbols: string[];
  tickCount: number;
  errorCount: number;
  lastTickAt: number | null;
  lastBatchMs: number | null;
  nextTickAt: number | null;
  reports: Array<TickReport & { at: number }>;
}

export function getState(): SchedulerSnapshot {
  const cfg = loadConfig();
  return {
    running: !stopping,
    paused,
    startedAt,
    uptimeMs: Date.now() - startedAt,
    intervalMs: cfg.TICK_INTERVAL_MS,
    maxConcurrency: cfg.MAX_CONCURRENCY,
    profile: cfg.PROFILE,
    symbols: cfg.symbolList,
    tickCount,
    errorCount,
    lastTickAt,
    lastBatchMs,
    nextTickAt,
    reports: Array.from(lastReports.values()).sort((a, b) => a.symbol.localeCompare(b.symbol)),
  };
}

export function subscribe(cb: Listener): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Test-only: reset module state between vitest runs. */
export function _resetForTest(): void {
  stopping = false;
  paused = false;
  if (timer) { clearTimeout(timer); timer = null; }
  lastTickAt = null;
  lastBatchMs = null;
  nextTickAt = null;
  tickCount = 0;
  errorCount = 0;
  lastReports.clear();
  listeners.clear();
}
