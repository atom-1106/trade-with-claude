/**
 * WAL reader — streaming gunzip + JSON-line parser with index-aware lookup.
 *
 * Used by:
 *   - Layer C replay harness (loads snapshots + tool I/O for a runId)
 *   - Backfill driver (iterates a date range)
 *   - Health endpoint (last-event age)
 *
 * NOT used by emit() path. Reader is read-only against WAL files.
 */
import { promises as fsp, createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { loadCriticConfig } from "../config.js";
import type { WalEvent } from "./types.js";

interface IndexEntry {
  day: string;
  file: string;
  events: number;
  bytesAdded: number;
  firstTs: string;
  lastTs: string;
  runIds: string[];
  kinds: Record<string, number>;
  appendedAt: string;
}

/** Read the manifest. Returns [] if no index yet. */
export async function readIndex(): Promise<IndexEntry[]> {
  const cfg = loadCriticConfig();
  const indexPath = join(cfg.walDir, "index.jsonl");
  try {
    const text = await fsp.readFile(indexPath, "utf8");
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as IndexEntry);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** All file paths whose batches contain this runId. */
export async function findFilesForRunId(runId: string): Promise<string[]> {
  const idx = await readIndex();
  const files = new Set<string>();
  for (const e of idx) {
    if (e.runIds.includes(runId)) files.add(e.file);
  }
  return Array.from(files);
}

/** Stream all events from a single gzipped file. */
export async function* streamFile(filePath: string): AsyncGenerator<WalEvent> {
  const stream = createReadStream(filePath).pipe(createGunzip());
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as WalEvent;
    } catch {
      // Skip corrupt lines silently — WAL is best-effort, integrity is via gzip frames.
    }
  }
}

/** Stream every event for a runId across all files containing it. */
export async function* streamRun(runId: string): AsyncGenerator<WalEvent> {
  const files = await findFilesForRunId(runId);
  for (const f of files) {
    for await (const ev of streamFile(f)) {
      if (ev.runId === runId) yield ev;
    }
  }
}

/** Stream events in a date range (UTC days, inclusive). */
export async function* streamRange(fromDay: string, toDay: string): AsyncGenerator<WalEvent> {
  const idx = await readIndex();
  const seen = new Set<string>();
  for (const e of idx) {
    if (e.day < fromDay || e.day > toDay) continue;
    if (seen.has(e.file)) continue;
    seen.add(e.file);
    for await (const ev of streamFile(e.file)) {
      const d = ev.ts.slice(0, 10);
      if (d >= fromDay && d <= toDay) yield ev;
    }
  }
}
