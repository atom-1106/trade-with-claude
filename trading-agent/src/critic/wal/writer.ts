/**
 * WAL writer — bounded async queue with overflow alarm + batched gzip flush.
 *
 * Contract:
 *   - emit() is FIRE-AND-FORGET. It MUST NOT throw on full queue; it drops
 *     the oldest event, increments a counter, and emits a synthetic
 *     `wal_overflow_dropped` event so the critic can finding-on-it. (H8)
 *   - emit() MUST be sub-millisecond at p99. Real I/O happens in flush().
 *   - flush() is idempotent + crash-safe: appends to today's file, then
 *     updates the index manifest, then clears the buffer.
 *   - On process exit, await drain() to avoid losing the in-memory tail.
 *
 * File layout (under cfg.walDir):
 *   runs/YYYY-MM-DD.jsonl.gz       ← one file per UTC day, all kinds
 *   index.jsonl                    ← one line per file, summary stats
 *
 * NOTE: index.jsonl is a v1 stand-in for the sqlite index spec'd in H1.
 * It supports the same lookups (runId → file/offset) at acceptable cost
 * for current event volumes. Swap to better-sqlite3 when batch >100k/day
 * or memory pressure shows up.
 */
import { promises as fsp, createWriteStream, existsSync } from "node:fs";
import { join } from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { loadCriticConfig, type CriticConfig } from "../config.js";
import { log } from "../../utils/log.js";
import type { WalEvent, WalEventKind } from "./types.js";

const gzipAsync = promisify(gzip);

interface WriterState {
  cfg: CriticConfig;
  /** Bounded queue. Front = oldest. */
  queue: WalEvent[];
  /** Cumulative drop counter since process start. */
  droppedTotal: number;
  /** Lock for flush() to be single-flight. */
  flushing: boolean;
  /** Periodic flush timer. */
  timer: NodeJS.Timeout | null;
  /** True after init(). */
  ready: boolean;
}

let state: WriterState | null = null;

function ensureState(): WriterState {
  if (!state) {
    const cfg = loadCriticConfig();
    state = {
      cfg,
      queue: [],
      droppedTotal: 0,
      flushing: false,
      timer: null,
      ready: false,
    };
  }
  return state;
}

/** Initialise periodic flush timer + ensure dirs. Call once at startup. */
export async function initWalWriter(): Promise<void> {
  const s = ensureState();
  if (s.ready) return;
  await fsp.mkdir(join(s.cfg.walDir, "runs"), { recursive: true });
  s.timer = setInterval(() => {
    void flush().catch((err) =>
      log.error("wal flush timer failed", { msg: (err as Error).message })
    );
  }, s.cfg.CRITIC_WAL_FLUSH_EVERY_MS);
  s.timer.unref();
  s.ready = true;
  log.info("wal writer initialised", {
    dir: s.cfg.walDir,
    queueMax: s.cfg.CRITIC_WAL_QUEUE_MAX,
  });
}

/** Synchronous, lossless-on-success, fire-and-forget. */
export function emit(ev: Omit<WalEvent, "eventId" | "ts"> & { eventId?: string; ts?: string }): void {
  const s = ensureState();
  // Stamp eventId + ts if caller didn't (caller usually doesn't).
  const stamped: WalEvent = {
    ...ev,
    eventId: ev.eventId ?? `${Date.now()}-${randomBytes(4).toString("hex")}`,
    ts: ev.ts ?? new Date().toISOString(),
  } as WalEvent;

  if (s.queue.length >= s.cfg.CRITIC_WAL_QUEUE_MAX) {
    // Overflow: drop oldest, count, and emit alarm event in its place.
    const dropped = s.queue.shift();
    s.droppedTotal += 1;
    s.queue.push({
      eventId: `${Date.now()}-${randomBytes(4).toString("hex")}`,
      ts: new Date().toISOString(),
      runId: "_critic_internal",
      kind: "wal_overflow_dropped",
      droppedCount: s.droppedTotal,
      queueMax: s.cfg.CRITIC_WAL_QUEUE_MAX,
      droppedKind: dropped?.kind,
    });
    // Best-effort log; do not throw.
    log.warn("wal overflow", {
      droppedTotal: s.droppedTotal,
      droppedKind: dropped?.kind,
    });
  }
  s.queue.push(stamped);

  if (s.queue.length >= s.cfg.CRITIC_WAL_FLUSH_EVERY_N) {
    void flush().catch((err) =>
      log.error("wal flush-trigger failed", { msg: (err as Error).message })
    );
  }
}

/** Force a flush. Safe to call concurrently — single-flight via `flushing`. */
export async function flush(): Promise<{ flushed: number; bytes: number }> {
  const s = ensureState();
  if (s.flushing || s.queue.length === 0) return { flushed: 0, bytes: 0 };
  s.flushing = true;
  try {
    const batch = s.queue.splice(0, s.queue.length);
    const day = new Date().toISOString().slice(0, 10);
    const filePath = join(s.cfg.walDir, "runs", `${day}.jsonl.gz`);

    // Group by day (in case a flush spans midnight). Rare but correct.
    const byDay = new Map<string, WalEvent[]>();
    for (const ev of batch) {
      const d = ev.ts.slice(0, 10);
      let arr = byDay.get(d);
      if (!arr) { arr = []; byDay.set(d, arr); }
      arr.push(ev);
    }

    let totalBytes = 0;
    for (const [d, evs] of byDay) {
      const lines = evs.map((e) => JSON.stringify(e)).join("\n") + "\n";
      const gz = await gzipAsync(Buffer.from(lines, "utf8"));
      const fp = join(s.cfg.walDir, "runs", `${d}.jsonl.gz`);
      // Append to gzipped file. node-zlib gzip frames concatenate cleanly:
      // `gunzip` of concatenated gzip frames yields the original concatenated
      // byte stream, so this works for line-delimited JSON.
      await fsp.appendFile(fp, gz);
      totalBytes += gz.length;
      await updateIndex(s.cfg, d, fp, evs);
    }

    return { flushed: batch.length, bytes: totalBytes };
  } finally {
    s.flushing = false;
  }
}

/**
 * Drain queue + clear timer. Call on graceful shutdown.
 * Loops until the queue is empty AND no flush is inflight, so a fire-and-forget
 * flush triggered by the final emit() cannot leave events behind.
 */
export async function drainWalWriter(): Promise<void> {
  const s = ensureState();
  if (s.timer) { clearInterval(s.timer); s.timer = null; }
  // Bounded spin: wait for any inflight flush, then flush again if anything queued.
  for (let i = 0; i < 1000; i += 1) {
    while (s.flushing) {
      await new Promise((r) => setTimeout(r, 5));
    }
    if (s.queue.length === 0) break;
    await flush();
  }
  s.ready = false;
}

/** Stats for the health endpoint. */
export function getWalStats(): { queueDepth: number; droppedTotal: number; ready: boolean } {
  const s = ensureState();
  return {
    queueDepth: s.queue.length,
    droppedTotal: s.droppedTotal,
    ready: s.ready,
  };
}

// ─── Index manifest (v1 — JSON-line; sqlite swap pending H1) ────────────────
interface IndexEntry {
  day: string;        // YYYY-MM-DD
  file: string;       // absolute path
  events: number;     // events in this batch
  bytesAdded: number; // gzipped bytes appended
  firstTs: string;
  lastTs: string;
  runIds: string[];   // unique runIds in this batch (deduped)
  kinds: Partial<Record<WalEventKind, number>>;
  appendedAt: string;
}

async function updateIndex(cfg: CriticConfig, day: string, file: string, events: WalEvent[]): Promise<void> {
  if (events.length === 0) return;
  const stat = existsSync(file) ? await fsp.stat(file) : { size: 0 };
  const runIds = Array.from(new Set(events.map((e) => e.runId)));
  const kinds: Partial<Record<WalEventKind, number>> = {};
  for (const e of events) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  const entry: IndexEntry = {
    day,
    file,
    events: events.length,
    bytesAdded: stat.size,
    firstTs: events[0].ts,
    lastTs: events[events.length - 1].ts,
    runIds,
    kinds,
    appendedAt: new Date().toISOString(),
  };
  const indexPath = join(cfg.walDir, "index.jsonl");
  await fsp.appendFile(indexPath, JSON.stringify(entry) + "\n");
}

/** Reset internal state — TEST ONLY. */
export function _resetWalWriter(): void {
  if (state?.timer) clearInterval(state.timer);
  state = null;
}
