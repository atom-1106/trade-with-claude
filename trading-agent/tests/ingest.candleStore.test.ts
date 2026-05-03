import { describe, it, expect, beforeEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

const upserts: unknown[] = [];
const pushes: Array<{ symbol: string; tf: string; capN: number; count: number }> = [];

vi.mock("../src/db/timescale.js", () => ({
  upsertCandles: vi.fn(async (rows: unknown[]) => { upserts.push(rows); return rows.length; }),
  closePool: vi.fn(async () => { /* noop */ }),
}));

vi.mock("../src/db/redis.js", () => ({
  pushCandles: vi.fn(async (symbol: string, tf: string, candles: unknown[], capN: number) => {
    pushes.push({ symbol, tf, capN, count: candles.length });
  }),
  closeRedis: vi.fn(async () => { /* noop */ }),
}));

describe("ingest/candleStore", () => {
  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    _resetConfig();
    upserts.length = 0;
    pushes.length = 0;
    vi.resetModules();
  });

  it("returns 0 added and skips writes for empty input", async () => {
    const { ingestCandles } = await import("../src/ingest/candleStore.js");
    const res = await ingestCandles("EUR/USD", "1min", [], 100);
    expect(res.added).toBe(0);
    expect(res.latestTs).toBeNull();
    expect(upserts).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it("maps OHLC to CandleRow, upserts to Timescale and pushes to Redis", async () => {
    const { ingestCandles } = await import("../src/ingest/candleStore.js");
    const candles = [
      { open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, timestamp: "2026-01-01T00:00:00Z", index: 0 },
      { open: 1.5, high: 2.5, low: 1, close: 2, volume: undefined as unknown as number, timestamp: "2026-01-01T00:01:00Z", index: 1 },
    ];
    const res = await ingestCandles("EUR/USD", "5min", candles, 250);
    expect(res.added).toBe(2);
    expect(res.latestTs?.toISOString()).toBe("2026-01-01T00:01:00.000Z");
    const rows = upserts[0] as Array<{ symbol: string; tf: string; volume: number; ts: Date }>;
    expect(rows).toHaveLength(2);
    expect(rows[0].symbol).toBe("EUR/USD");
    expect(rows[0].tf).toBe("5min");
    expect(rows[1].volume).toBe(0); // undefined volume → 0
    expect(rows[0].ts).toBeInstanceOf(Date);
    expect(pushes[0]).toEqual({ symbol: "EUR/USD", tf: "5min", capN: 250, count: 2 });
  });
});
