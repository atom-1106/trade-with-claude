import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSnapshot } from "../src/critic/snapshot.js";
import { _resetCriticConfig } from "../src/critic/config.js";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";

let dir: string;

describe("critic/snapshot", () => {
  beforeEach(async () => {
    dir = await fsp.mkdtemp(join(tmpdir(), "critic-snap-"));
    process.env.CRITIC_WAL_DIR = join(dir, "wal");
    process.env.CRITIC_SNAPSHOT_DIR = join(dir, "snap");
    process.env.CRITIC_EVIDENCE_DIR = join(dir, "ev");
    process.env.CRITIC_INDEX_CACHE_DIR = join(dir, "cache");
    process.env.CRITIC_SOURCE_ROOT = join(dir, "src");
    _resetCriticConfig();
  });
  afterEach(async () => {
    _resetCriticConfig();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("writes a gzipped snapshot for skipped runs (C4)", async () => {
    const meta = await writeSnapshot({
      runId: "rid-1",
      symbol: "EUR/USD",
      profile: "p",
      entryTimeframe: "15min",
      outcome: "skipped",
      entryCandles: [{ ts: "x", o: 1, h: 1, l: 1, c: 1 }],
      htfCandles: { "1h": [] },
      state: { proposedDirection: "long", reason: "score below 7" },
      reason: "low score",
    });
    expect(meta.bytes).toBeGreaterThan(0);
    expect(meta.contentSha).toMatch(/^[0-9a-f]{64}$/);
    // Path uses dash for slash-bearing symbols.
    expect(meta.path).toContain("EUR-USD");

    // Confirm round-trip: gunzip and parse.
    const abs = join(process.env.CRITIC_SNAPSHOT_DIR!, meta.path);
    const text = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      createReadStream(abs).pipe(createGunzip())
        .on("data", (c: Buffer) => chunks.push(c))
        .on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
        .on("error", reject);
    });
    const parsed = JSON.parse(text) as { outcome: string; symbol: string };
    expect(parsed.outcome).toBe("skipped");
    expect(parsed.symbol).toBe("EUR/USD");
  });
});
