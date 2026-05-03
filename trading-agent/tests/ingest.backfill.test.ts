import { describe, it, expect, beforeEach, vi } from "vitest";
import type { OHLC, Timeframe } from "../src/types.js";
import { _resetConfig } from "../src/config/env.js";

// ── Mocks (declared as vars so they can be reassigned per test) ──────────────
let fetchImpl: (symbol: string, tf: Timeframe, opts: { from?: Date; to?: Date }) => Promise<OHLC[]>
  = async () => [];
const ingested: Array<{ symbol: string; tf: string; count: number }> = [];
let gapImpl: () => Promise<{ from: Date; to: Date; reason: "cold_start" | "gap" } | null>
  = async () => null;

vi.mock("../src/ingest/twelvedataClient.js", () => ({
  fetchCandles: vi.fn((s: string, tf: Timeframe, o: { from?: Date; to?: Date } = {}) => fetchImpl(s, tf, o)),
}));

vi.mock("../src/ingest/candleStore.js", () => ({
  ingestCandles: vi.fn(async (symbol: string, tf: string, candles: OHLC[]) => {
    ingested.push({ symbol, tf, count: candles.length });
    return { added: candles.length, latestTs: candles.length ? new Date(candles.at(-1)!.timestamp) : null };
  }),
}));

vi.mock("../src/db/queries.js", () => ({
  getCandleGap: vi.fn(() => gapImpl()),
}));

function mkCandles(fromMs: number, count: number, stepMs: number): OHLC[] {
  return Array.from({ length: count }, (_, i) => ({
    open: 1, high: 1, low: 1, close: 1, volume: 0,
    timestamp: new Date(fromMs + i * stepMs).toISOString(), index: i,
  }));
}

describe("ingest/backfill", () => {
  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    _resetConfig();
    ingested.length = 0;
    vi.resetModules();
  });

  it("skips when getCandleGap returns null (already current)", async () => {
    gapImpl = async () => null;
    const { backfillSymbolTf } = await import("../src/ingest/backfill.js");
    const r = await backfillSymbolTf("EUR/USD", "1min", { days: 1 });
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe("current");
    expect(r.added).toBe(0);
    expect(ingested).toHaveLength(0);
  });

  it("force=true bypasses the gap check and backfills a days-wide window", async () => {
    gapImpl = async () => null; // irrelevant
    const pagesFetched: Array<{ from?: Date; to?: Date }> = [];
    fetchImpl = async (_s, _tf, o) => {
      pagesFetched.push(o);
      if (pagesFetched.length === 1) return mkCandles(o.from!.getTime(), 2, 60_000);
      return [];
    };
    const { backfillSymbolTf } = await import("../src/ingest/backfill.js");
    const r = await backfillSymbolTf("EUR/USD", "1min", { days: 1, force: true });
    expect(r.skipped).toBe(false);
    expect(r.reason).toBe("force");
    expect(r.added).toBe(2);
    expect(pagesFetched.length).toBeGreaterThanOrEqual(1);
  });

  it("cold_start gap triggers pagination until fetch returns empty", async () => {
    const now = Date.now();
    gapImpl = async () => ({
      from: new Date(now - 3 * 60_000),
      to: new Date(now),
      reason: "cold_start",
    });
    let page = 0;
    fetchImpl = async (_s, _tf, o) => {
      page++;
      if (page === 1) return mkCandles(o.from!.getTime(), 2, 60_000); // 2 bars
      return []; // next page empty → loop breaks
    };
    const { backfillSymbolTf } = await import("../src/ingest/backfill.js");
    const r = await backfillSymbolTf("EUR/USD", "1min", { days: 1 });
    expect(r.reason).toBe("cold_start");
    expect(r.added).toBe(2);
    expect(page).toBe(2);
  });

  it("safety break fires when lastTs does not advance the cursor", async () => {
    const now = Date.now();
    const from = new Date(now - 10 * 60_000);
    gapImpl = async () => ({ from, to: new Date(now), reason: "gap" });
    // Always returns a single bar at `from` → lastTs never advances past cursor.
    let page = 0;
    fetchImpl = async () => {
      page++;
      return [{
        open: 1, high: 1, low: 1, close: 1, volume: 0,
        timestamp: from.toISOString(), index: 0,
      }];
    };
    const { backfillSymbolTf } = await import("../src/ingest/backfill.js");
    const r = await backfillSymbolTf("EUR/USD", "1min", { days: 1 });
    // First page ingests 1 bar, safety break kicks in immediately after.
    expect(r.added).toBe(1);
    expect(page).toBe(1);
  });

  it("backfillSymbol runs each timeframe in sequence", async () => {
    gapImpl = async () => null;
    const { backfillSymbol } = await import("../src/ingest/backfill.js");
    const res = await backfillSymbol("EUR/USD", ["1min", "5min", "1h"], { days: 1 });
    expect(res.map((r) => r.tf)).toEqual(["1min", "5min", "1h"]);
    expect(res.every((r) => r.skipped)).toBe(true);
  });
});
