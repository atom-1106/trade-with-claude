import { describe, it, expect, beforeEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";
import type { GetHTFBiasOutput } from "../src/tools/structure/getHTFBias.js";

// In-memory cache for stub.
let cacheGet: () => Promise<{ payload: string } | null> = async () => null;
const cacheSetCalls: Array<{ symbol: string; snap: { bias: string; payload: string }; ttl: number }> = [];

vi.mock("../src/db/redis.js", () => ({
  getHtfBias: vi.fn(() => cacheGet()),
  setHtfBias: vi.fn(async (symbol: string, snap: { bias: string; payload: string }, ttl: number) => {
    cacheSetCalls.push({ symbol, snap, ttl });
  }),
}));

let computeCount = 0;
const fakeRaw: GetHTFBiasOutput = {
  bias: "bullish",
  strength: "strong",
  h4: { trend: "bullish", maturity: "mature", reliability: "high", bosDetected: true, chochDetected: false },
  h1: { trend: "bullish", maturity: "mature", reliability: "high", bosDetected: true, chochDetected: false },
  alignment: "aligned",
  tradableDirections: ["long"],
  reasoning: "stub",
};

vi.mock("../src/tools/structure/getHTFBias.js", () => ({
  getHTFBias: vi.fn(() => { computeCount++; return fakeRaw; }),
}));

describe("workflow/htfContext — buildHTFContext", () => {
  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    _resetConfig();
    cacheSetCalls.length = 0;
    computeCount = 0;
    vi.resetModules();
  });

  it("cache miss: computes fresh bias and writes snapshot to Redis", async () => {
    cacheGet = async () => null;
    const { buildHTFContext } = await import("../src/workflow/htfContext.js");
    const ctx = await buildHTFContext({ symbol: "EUR/USD", h4Candles: [], h1Candles: [] });
    expect(ctx.cached).toBe(false);
    expect(ctx.bias).toBe("bullish");
    expect(computeCount).toBe(1);
    expect(cacheSetCalls).toHaveLength(1);
    expect(cacheSetCalls[0].symbol).toBe("EUR/USD");
    expect(cacheSetCalls[0].ttl).toBe(15 * 60);
    expect(JSON.parse(cacheSetCalls[0].snap.payload).bias).toBe("bullish");
  });

  it("cache hit: returns cached context and does not recompute", async () => {
    cacheGet = async () => ({ payload: JSON.stringify(fakeRaw) });
    const { buildHTFContext } = await import("../src/workflow/htfContext.js");
    const ctx = await buildHTFContext({ symbol: "EUR/USD", h4Candles: [], h1Candles: [] });
    expect(ctx.cached).toBe(true);
    expect(ctx.bias).toBe("bullish");
    expect(computeCount).toBe(0);
    expect(cacheSetCalls).toHaveLength(0);
  });

  it("forceFresh bypasses cache and recomputes even when cache is warm", async () => {
    cacheGet = async () => ({ payload: JSON.stringify(fakeRaw) });
    const { buildHTFContext } = await import("../src/workflow/htfContext.js");
    const ctx = await buildHTFContext({ symbol: "EUR/USD", h4Candles: [], h1Candles: [], forceFresh: true });
    expect(ctx.cached).toBe(false);
    expect(computeCount).toBe(1);
    expect(cacheSetCalls).toHaveLength(1);
  });

  it("cache read error falls through to fresh compute without throwing", async () => {
    cacheGet = async () => { throw new Error("redis down"); };
    const { buildHTFContext } = await import("../src/workflow/htfContext.js");
    const ctx = await buildHTFContext({ symbol: "EUR/USD", h4Candles: [], h1Candles: [] });
    expect(ctx.cached).toBe(false);
    expect(computeCount).toBe(1);
  });

  it("derives exhaustion from raw.h4.maturity === 'exhausting'", async () => {
    cacheGet = async () => null;
    const exhausted: GetHTFBiasOutput = { ...fakeRaw, h4: { ...fakeRaw.h4, maturity: "exhausting" } };
    vi.doMock("../src/tools/structure/getHTFBias.js", () => ({ getHTFBias: () => exhausted }));
    vi.resetModules();
    const { buildHTFContext } = await import("../src/workflow/htfContext.js");
    const ctx = await buildHTFContext({ symbol: "EUR/USD", h4Candles: [], h1Candles: [] });
    expect(ctx.exhaustion).toBe(true);
  });
});
