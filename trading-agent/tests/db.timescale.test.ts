import { describe, it, expect, beforeEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

// vi.mock() is hoisted above all top-level statements, so its factory cannot
// see locally-declared classes. We use vi.hoisted() to lift the shared state
// AND the fake classes into the same hoisted phase, then reference them from
// both the mock factory and the test bodies.
const { calls, queueRows, pushRows, FakePool, FakeClient } = vi.hoisted(() => {
  interface Call { sql: string; params: unknown[] }
  const calls: Call[] = [];
  const queueRows: Array<{ rows: unknown[]; rowCount?: number }> = [];
  function pushRows(r: unknown[], rowCount?: number): void {
    queueRows.push({ rows: r, rowCount: rowCount ?? r.length });
  }
  class FakeClient {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (queueRows.length) return queueRows.shift()!;
      return { rows: [], rowCount: 0 };
    }
    release() { /* noop */ }
  }
  class FakePool {
    async connect() { return new FakeClient(); }
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (queueRows.length) return queueRows.shift()!;
      return { rows: [], rowCount: 0 };
    }
    async end() { /* noop */ }
    on() { return this; }
  }
  return { calls, queueRows, pushRows, FakePool, FakeClient };
});

vi.mock("pg", () => ({ Pool: FakePool, PoolClient: FakeClient }));

describe("db/timescale + db/queries", () => {
  beforeEach(async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.TIMESCALE_URL = "postgres://u:p@localhost:5432/db";
    _resetConfig();
    calls.length = 0;
    queueRows.length = 0;
    vi.resetModules();
    const { closePool } = await import("../src/db/timescale.js");
    await closePool();
  });

  it("upsertCandles returns 0 and issues no SQL for empty input", async () => {
    const { upsertCandles } = await import("../src/db/timescale.js");
    expect(await upsertCandles([])).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("upsertCandles builds parameterised multi-row INSERT with ON CONFLICT", async () => {
    pushRows([], 2);
    const { upsertCandles } = await import("../src/db/timescale.js");
    const ts1 = new Date("2026-01-01T00:00:00Z");
    const ts2 = new Date("2026-01-01T00:01:00Z");
    const n = await upsertCandles([
      { symbol: "EUR/USD", tf: "1min", ts: ts1, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { symbol: "EUR/USD", tf: "1min", ts: ts2, open: 1.5, high: 2.5, low: 1, close: 2, volume: 20 },
    ]);
    expect(n).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("ON CONFLICT (symbol, tf, ts) DO UPDATE");
    expect(calls[0].sql).toContain("($1,$2,$3,$4,$5,$6,$7,$8),($9,$10,$11,$12,$13,$14,$15,$16)");
    expect(calls[0].params).toHaveLength(16);
    expect(calls[0].params[0]).toBe("EUR/USD");
    expect(calls[0].params[7]).toBe(10);
  });

  it("getLatestCandleTs returns null when table empty and Date when present", async () => {
    const { getLatestCandleTs } = await import("../src/db/timescale.js");
    expect(await getLatestCandleTs("EUR/USD", "1min")).toBeNull();
    pushRows([{ ts: new Date("2026-01-02T00:00:00Z") }]);
    const got = await getLatestCandleTs("EUR/USD", "1min");
    expect(got).toBeInstanceOf(Date);
    expect(got!.toISOString()).toBe("2026-01-02T00:00:00.000Z");
  });

  it("getCandles reverses DESC rows into ASC and reassigns index", async () => {
    // DB returned newest-first; helper must flip.
    pushRows([
      { ts: new Date("2026-01-01T00:02:00Z"), open: 3, high: 3, low: 3, close: 3, volume: 1 },
      { ts: new Date("2026-01-01T00:01:00Z"), open: 2, high: 2, low: 2, close: 2, volume: 1 },
      { ts: new Date("2026-01-01T00:00:00Z"), open: 1, high: 1, low: 1, close: 1, volume: 1 },
    ]);
    const { getCandles } = await import("../src/db/timescale.js");
    const out = await getCandles("EUR/USD", "1min", 3);
    expect(out.map((c) => c.open)).toEqual([1, 2, 3]);
    expect(out.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(out[0].timestamp).toBe("2026-01-01T00:00:00.000Z");
  });

  it("getCandleGap returns cold_start when DB is empty", async () => {
    const { getCandleGap } = await import("../src/db/queries.js");
    const now = new Date("2026-01-10T00:00:00Z");
    const gap = await getCandleGap("EUR/USD", "1min", 5, now);
    expect(gap?.reason).toBe("cold_start");
    expect(gap?.to.getTime()).toBe(now.getTime());
    expect(now.getTime() - gap!.from.getTime()).toBe(5 * 86_400_000);
  });

  it("getCandleGap returns null when latest bar is current", async () => {
    const now = new Date("2026-01-10T00:00:00Z");
    // Latest is 30s ago — well within 1min interval.
    pushRows([{ ts: new Date(now.getTime() - 30_000) }]);
    const { getCandleGap } = await import("../src/db/queries.js");
    expect(await getCandleGap("EUR/USD", "1min", 5, now)).toBeNull();
  });

  it("getCandleGap returns gap window starting one interval after latest", async () => {
    const now = new Date("2026-01-10T00:10:00Z");
    const latest = new Date("2026-01-10T00:05:00Z"); // 5 minutes ago on a 1min TF
    pushRows([{ ts: latest }]);
    const { getCandleGap } = await import("../src/db/queries.js");
    const gap = await getCandleGap("EUR/USD", "1min", 5, now);
    expect(gap?.reason).toBe("gap");
    expect(gap!.from.getTime()).toBe(latest.getTime() + 60_000);
    expect(gap!.to.getTime()).toBe(now.getTime());
  });

  it("insertAnalysis serialises payload to JSON and returns id", async () => {
    pushRows([{ id: 42 }]);
    const { insertAnalysis } = await import("../src/db/queries.js");
    const id = await insertAnalysis({
      symbol: "EUR/USD", profile: "intraday_15min", verdict: "TRADE",
      grade: "A", score: 7.5, trade_class: "continuation", htf_bias: "bullish",
      payload: { foo: "bar", n: 1 },
    });
    expect(id).toBe(42);
    expect(calls[0].sql).toContain("INSERT INTO analyses");
    expect(calls[0].params[7]).toBe(JSON.stringify({ foo: "bar", n: 1 }));
    expect(calls[0].params[8]).toBeNull();
  });

  it("insertAnalysis nulls optional fields by default", async () => {
    pushRows([{ id: 7 }]);
    const { insertAnalysis } = await import("../src/db/queries.js");
    await insertAnalysis({ symbol: "X", profile: "p", verdict: "SKIP", payload: {} });
    const p = calls[0].params;
    // grade, score, trade_class, htf_bias all null.
    expect(p[3]).toBeNull();
    expect(p[4]).toBeNull();
    expect(p[5]).toBeNull();
    expect(p[6]).toBeNull();
  });

  it("insertSetup returns id and sends payload JSON", async () => {
    pushRows([{ id: 99 }]);
    const { insertSetup } = await import("../src/db/queries.js");
    const id = await insertSetup({
      symbol: "EUR/USD", grade: "A", direction: "long",
      entry: 1.1, stop: 1.09, target: 1.12, rr: 2.0, trade_class: "continuation",
      payload: { a: 1 },
    });
    expect(id).toBe(99);
    expect(calls[0].sql).toContain("INSERT INTO setups");
    expect(calls[0].params[8]).toBe(JSON.stringify({ a: 1 }));
  });

  it("insertHtfBiasHistory uses ON CONFLICT DO NOTHING", async () => {
    const { insertHtfBiasHistory } = await import("../src/db/queries.js");
    await insertHtfBiasHistory({
      symbol: "EUR/USD", ts: new Date("2026-01-01Z"),
      bias_4h: "bullish", bias_1h: "bullish", combined: "bullish",
      exhaustion: false, payload: { x: 1 },
    });
    expect(calls[0].sql).toContain("ON CONFLICT (symbol, ts) DO NOTHING");
    expect(calls[0].params[5]).toBe(false);
    expect(calls[0].params[6]).toBe(JSON.stringify({ x: 1 }));
  });
});
