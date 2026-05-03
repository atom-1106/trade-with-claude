import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

// Per-test scratch area.
const fetchCalls: string[] = [];
let fetchImpl: (url: string) => Promise<Response> = async () =>
  new Response(JSON.stringify({ values: [] }), { status: 200 });

function makeResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("ingest/twelvedataClient", () => {
  beforeEach(async () => {
    process.env.TWELVEDATA_API_KEY = "demo-key";
    process.env.TWELVEDATA_RATE_PER_MIN = "1000"; // don't throttle tests
    process.env.TWELVEDATA_BASE_URL = "https://example.test";
    _resetConfig();
    fetchCalls.length = 0;
    vi.resetModules();
    vi.stubGlobal("fetch", (url: string) => {
      fetchCalls.push(url);
      return fetchImpl(url);
    });
    // Seed the key pool with a single high-rate test key so acquireKey resolves.
    const pool = await import("../src/ingest/twelvedataKeyPool.js");
    pool._resetForTests();
    pool._seedForTests([
      { id: 1, label: "test", api_key: "demo-key", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
    ]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds URL with symbol, interval, apikey, order=asc, format=JSON", async () => {
    fetchImpl = async () => makeResponse({ values: [] });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await fetchCandles("EUR/USD", "5min");
    expect(fetchCalls).toHaveLength(1);
    const url = new URL(fetchCalls[0]);
    expect(url.pathname).toBe("/time_series");
    expect(url.searchParams.get("symbol")).toBe("EUR/USD");
    expect(url.searchParams.get("interval")).toBe("5min");
    expect(url.searchParams.get("apikey")).toBe("demo-key");
    expect(url.searchParams.get("order")).toBe("asc");
    expect(url.searchParams.get("format")).toBe("JSON");
    // No from/to passed → outputsize default 500.
    expect(url.searchParams.get("outputsize")).toBe("500");
  });

  it("clamps outputsize to the 5000-bar API cap", async () => {
    fetchImpl = async () => makeResponse({ values: [] });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await fetchCandles("EUR/USD", "1min", { outputsize: 99999 });
    const url = new URL(fetchCalls[0]);
    expect(url.searchParams.get("outputsize")).toBe("5000");
  });

  it("formats from/to as 'YYYY-MM-DD HH:mm:ss' UTC", async () => {
    fetchImpl = async () => makeResponse({ values: [] });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await fetchCandles("EUR/USD", "1min", {
      from: new Date("2026-01-02T03:04:05.678Z"),
      to: new Date("2026-01-02T04:05:06.000Z"),
    });
    const url = new URL(fetchCalls[0]);
    expect(url.searchParams.get("start_date")).toBe("2026-01-02 03:04:05");
    expect(url.searchParams.get("end_date")).toBe("2026-01-02 04:05:06");
  });

  it("parses and maps values to OHLC with reversed datetime", async () => {
    fetchImpl = async () => makeResponse({
      values: [
        { datetime: "2026-01-01 00:00:00", open: "1.10", high: "1.20", low: "1.05", close: "1.15", volume: "100" },
        { datetime: "2026-01-01 00:01:00", open: "1.15", high: "1.25", low: "1.10", close: "1.20" }, // no volume
      ],
    });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    const out = await fetchCandles("EUR/USD", "1min");
    expect(out).toHaveLength(2);
    expect(out[0].open).toBe(1.10);
    expect(out[0].timestamp).toBe("2026-01-01T00:00:00.000Z");
    expect(out[0].volume).toBe(100);
    expect(out[1].volume).toBe(0); // missing → 0
    expect(out[1].index).toBe(1);
  });

  it("throws on non-OK HTTP (non-429)", async () => {
    fetchImpl = async () => new Response("boom", { status: 500 });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await expect(fetchCandles("EUR/USD", "1min")).rejects.toThrow(/HTTP 500/);
  });

  it("throws when API returns {status:'error'}", async () => {
    fetchImpl = async () => makeResponse({ status: "error", message: "bad symbol" });
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await expect(fetchCandles("EUR/USD", "1min")).rejects.toThrow(/bad symbol/);
  });

  it("retries on 429 then succeeds", async () => {
    let n = 0;
    fetchImpl = async () => {
      n++;
      if (n === 1) return new Response("", { status: 429 });
      return makeResponse({ values: [] });
    };
    // Add a second key so the pool can rotate after a 429 cooldown.
    const pool = await import("../src/ingest/twelvedataKeyPool.js");
    pool._resetForTests();
    pool._seedForTests([
      { id: 1, label: "a", api_key: "key-a", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
      { id: 2, label: "b", api_key: "key-b", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
    ]);
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await fetchCandles("EUR/USD", "1min");
    expect(n).toBe(2);
  });

  it("gives up after 5 consecutive 429s", async () => {
    fetchImpl = async () => new Response("", { status: 429 });
    const pool = await import("../src/ingest/twelvedataKeyPool.js");
    pool._resetForTests();
    // Six keys so each of the 5 attempts can grab a fresh key without waiting.
    pool._seedForTests([
      { id: 1, label: "a", api_key: "key-a", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
      { id: 2, label: "b", api_key: "key-b", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
      { id: 3, label: "c", api_key: "key-c", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
      { id: 4, label: "d", api_key: "key-d", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
      { id: 5, label: "e", api_key: "key-e", enabled: true, rate_per_min: 1000, created_at: new Date(), updated_at: new Date() },
    ]);
    const { fetchCandles } = await import("../src/ingest/twelvedataClient.js");
    await expect(fetchCandles("EUR/USD", "1min")).rejects.toThrow(/rate-limited after retries/);
  });
});
