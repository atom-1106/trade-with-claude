import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import RedisMock from "ioredis-mock";
import { _resetConfig } from "../src/config/env.js";

// Redirect "ioredis" imports in src/db/redis.ts to ioredis-mock.
// Both the named `Redis` export and the `default` export resolve to RedisMock.
vi.mock("ioredis", async () => {
  const Mock = (await import("ioredis-mock")).default;
  return { default: Mock, Redis: Mock };
});

describe("db/redis", () => {
  beforeEach(async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.REDIS_URL = "redis://localhost:6379";
    _resetConfig();
    vi.resetModules();
    // ioredis-mock shares backing state across instances with the same URL —
    // flush before each test for isolation.
    const { getRedis, closeRedis } = await import("../src/db/redis.js");
    await getRedis().flushall();
    await closeRedis();
    vi.resetModules();
  });

  afterEach(() => {
    _resetConfig();
  });

  it("pushCandles stores JSON candles and trims to cap", async () => {
    const { pushCandles, getCandleTail, closeRedis } = await import("../src/db/redis.js");
    const now = Date.now();
    const candles = Array.from({ length: 10 }, (_, i) => ({
      open: 1 + i, high: 1.1 + i, low: 0.9 + i, close: 1.05 + i, volume: 100,
      timestamp: new Date(now + i * 60_000).toISOString(), index: i,
    }));
    await pushCandles("EUR/USD", "1min", candles, 5);
    const tail = await getCandleTail("EUR/USD", "1min", 100);
    // Cap kept the latest 5.
    expect(tail).toHaveLength(5);
    expect(tail[0].open).toBe(6);   // started at 1, oldest kept = index 5 → open=6
    expect(tail[4].open).toBe(10);
    await closeRedis();
  });

  it("pushCandles is a no-op for empty input", async () => {
    const { pushCandles, getCandleTail, closeRedis } = await import("../src/db/redis.js");
    await pushCandles("EUR/USD", "1min", [], 10);
    expect(await getCandleTail("EUR/USD", "1min", 10)).toEqual([]);
    await closeRedis();
  });

  it("HTF bias round-trips through hash with TTL", async () => {
    const { setHtfBias, getHtfBias, closeRedis } = await import("../src/db/redis.js");
    await setHtfBias("EUR/USD", {
      bias: "bullish",
      bias4h: "bullish",
      bias1h: "bullish",
      exhaustion: false,
      ts: "2026-01-01T00:00:00Z",
      payload: JSON.stringify({ foo: 1 }),
    }, 60);
    const got = await getHtfBias("EUR/USD");
    expect(got?.bias).toBe("bullish");
    expect(got?.exhaustion).toBe(false);
    expect(JSON.parse(got!.payload).foo).toBe(1);
    await closeRedis();
  });

  it("getHtfBias returns null on miss", async () => {
    const { getHtfBias, closeRedis } = await import("../src/db/redis.js");
    expect(await getHtfBias("UNKNOWN")).toBeNull();
    await closeRedis();
  });

  it("lastAnalysis set/get survives JSON shape", async () => {
    const { setLastAnalysis, getLastAnalysis, closeRedis } = await import("../src/db/redis.js");
    await setLastAnalysis("EUR/USD", "15min", { verdict: "TRADE", score: 8.2, nested: [1, 2] });
    const got = await getLastAnalysis<{ verdict: string; score: number; nested: number[] }>("EUR/USD", "15min");
    expect(got?.verdict).toBe("TRADE");
    expect(got?.score).toBe(8.2);
    expect(got?.nested).toEqual([1, 2]);
    await closeRedis();
  });

  it("acquireLock is exclusive and releasable", async () => {
    const { acquireLock, releaseLock, closeRedis } = await import("../src/db/redis.js");
    expect(await acquireLock("lock:test", 60)).toBe(true);
    expect(await acquireLock("lock:test", 60)).toBe(false);
    await releaseLock("lock:test");
    expect(await acquireLock("lock:test", 60)).toBe(true);
    await releaseLock("lock:test");
    await closeRedis();
  });

  it("publish writes to the redis pub/sub channel", async () => {
    const { publish, getSubscriber, channels, closeRedis } = await import("../src/db/redis.js");
    const sub = getSubscriber();
    const messages: string[] = [];
    await sub.subscribe(channels.setups);
    sub.on("message", (_c: string, m: string) => messages.push(m));
    await publish(channels.setups, { id: 1, grade: "A" });
    // Allow event loop to deliver.
    await new Promise((r) => setTimeout(r, 30));
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]).grade).toBe("A");
    await closeRedis();
  });
});
