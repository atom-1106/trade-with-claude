/**
 * Snapshot writer (C4) — lightweight, always-on per-pipeline-run capture.
 *
 * Goal: enable Layer C "missed opportunity" replays for SKIPPED runs, not
 * just executed trades. Every pipeline invocation gets a snapshot.
 *
 * Layout:
 *   {snapshotDir}/{YYYY-MM-DD}/{symbol}/{runId}.json.gz
 *
 * Content (kept small — target ~5KB gzipped):
 *   - runId, symbol, profile, entryTimeframe, ts
 *   - The tail of entry candles + HTF candles used by the pipeline
 *   - HTF context (cached object)
 *   - Final pipeline state (trimmed of redundant huge arrays)
 *   - Outcome: executed | skipped | aborted + reason
 *
 * Returns the relative path so caller can store it in the WAL event.
 */
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { loadCriticConfig } from "./config.js";

const gzipAsync = promisify(gzip);

export interface SnapshotInput {
  runId: string;
  symbol: string;
  profile: string;
  entryTimeframe: string;
  outcome: "executed" | "skipped" | "aborted";
  /** Trim to the tail used during analysis. */
  entryCandles: unknown[];
  htfCandles: Record<string, unknown[]>;
  htfContext?: Record<string, unknown>;
  /** Final pipeline state. Caller is responsible for trimming oversized arrays. */
  state: Record<string, unknown>;
  /** Reason when outcome is skipped/aborted. */
  reason?: string;
}

export interface SnapshotMeta {
  /** Path relative to snapshotDir (forward slashes). */
  path: string;
  /** Bytes on disk after gzip. */
  bytes: number;
  /** SHA-256 of uncompressed payload. */
  contentSha: string;
}

export async function writeSnapshot(input: SnapshotInput): Promise<SnapshotMeta> {
  const cfg = loadCriticConfig();
  const day = new Date().toISOString().slice(0, 10);
  // Sanitize symbol for filesystems (e.g. "EUR/USD" → "EUR-USD").
  const safeSymbol = input.symbol.replace(/[\/\\:]/g, "-");
  const dir = join(cfg.snapshotDir, day, safeSymbol);
  await fsp.mkdir(dir, { recursive: true });
  const fileName = `${input.runId}.json.gz`;
  const absPath = join(dir, fileName);

  const payload = JSON.stringify({
    capturedAt: new Date().toISOString(),
    ...input,
  });
  const contentSha = createHash("sha256").update(payload).digest("hex");
  const gz = await gzipAsync(Buffer.from(payload, "utf8"));
  await fsp.writeFile(absPath, gz);

  return {
    path: `${day}/${safeSymbol}/${fileName}`,
    bytes: gz.length,
    contentSha,
  };
}
