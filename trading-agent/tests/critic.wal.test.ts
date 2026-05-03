import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initWalWriter, emit, flush, drainWalWriter, getWalStats, _resetWalWriter,
} from "../src/critic/wal/writer.js";
import { streamFile, readIndex, streamRun } from "../src/critic/wal/reader.js";
import { _resetCriticConfig } from "../src/critic/config.js";

let dir: string;

async function setupTmp(): Promise<void> {
  dir = await fsp.mkdtemp(join(tmpdir(), "critic-wal-"));
  process.env.CRITIC_WAL_DIR = dir;
  process.env.CRITIC_SNAPSHOT_DIR = join(dir, "snap");
  process.env.CRITIC_EVIDENCE_DIR = join(dir, "ev");
  process.env.CRITIC_INDEX_CACHE_DIR = join(dir, "cache");
  process.env.CRITIC_SOURCE_ROOT = join(dir, "src");
  process.env.CRITIC_WAL_QUEUE_MAX = "5";
  process.env.CRITIC_WAL_FLUSH_EVERY_N = "100";
  process.env.CRITIC_WAL_FLUSH_EVERY_MS = "60000";
  _resetCriticConfig();
  _resetWalWriter();
  await initWalWriter();
}

describe("critic/wal writer + reader", () => {
  beforeEach(setupTmp);
  afterEach(async () => {
    await drainWalWriter();
    _resetWalWriter();
    _resetCriticConfig();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("emits, flushes, and round-trips through the index", async () => {
    emit({ runId: "r1", kind: "pipeline_start", symbol: "EURUSD", profile: "p", entryTimeframe: "15min", htfTimeframes: ["1h"], candleCount: 100 });
    emit({ runId: "r1", kind: "pipeline_end", symbol: "EURUSD", finalVerdict: "TRADE", durationMs: 12, stepsCompleted: 14 });
    const { flushed } = await flush();
    expect(flushed).toBe(2);

    const idx = await readIndex();
    expect(idx.length).toBe(1);
    expect(idx[0].runIds).toContain("r1");
    expect(idx[0].kinds.pipeline_start).toBe(1);

    const events: string[] = [];
    for await (const ev of streamFile(idx[0].file)) events.push(ev.kind);
    expect(events).toEqual(["pipeline_start", "pipeline_end"]);
  });

  it("drops oldest + emits overflow event when queue fills (H8)", async () => {
    // Queue max is 5 above. Fill 6 events without flushing.
    for (let i = 0; i < 6; i += 1) {
      emit({ runId: `r${i}`, kind: "tick_boundary", symbol: "X", phase: "start" });
    }
    const stats = getWalStats();
    expect(stats.droppedTotal).toBeGreaterThanOrEqual(1);
    await flush();
    const idx = await readIndex();
    const kinds = idx[0].kinds;
    expect(kinds.wal_overflow_dropped ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("streamRun returns only events with matching runId", async () => {
    emit({ runId: "alpha", kind: "tick_boundary", symbol: "S", phase: "start" });
    emit({ runId: "beta",  kind: "tick_boundary", symbol: "S", phase: "start" });
    emit({ runId: "alpha", kind: "tick_boundary", symbol: "S", phase: "end" });
    await flush();
    const out: string[] = [];
    for await (const ev of streamRun("alpha")) out.push(ev.kind);
    expect(out.length).toBe(2);
  });
});
