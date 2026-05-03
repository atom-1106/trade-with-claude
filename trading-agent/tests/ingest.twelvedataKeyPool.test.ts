import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// All tests work with the in-memory state via the test hooks; nothing hits the DB.
import * as keyPool from "../src/ingest/twelvedataKeyPool.js";
import type { TdApiKeyRow } from "../src/db/queries.js";

function row(id: number, label: string, opts: Partial<TdApiKeyRow> = {}): TdApiKeyRow {
  return {
    id,
    label,
    api_key: "key-" + label,
    enabled: true,
    rate_per_min: 8,
    created_at: new Date(),
    updated_at: new Date(),
    ...opts,
  };
}

describe("ingest/twelvedataKeyPool", () => {
  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo-key";
    process.env.TWELVEDATA_BASE_URL = "https://example.test";
    process.env.TWELVEDATA_RATE_PER_MIN = "60";
    keyPool._resetForTests();
  });
  afterEach(() => {
    keyPool._resetForTests();
  });

  it("acquires a key from a single-entry pool and reports usage on release", async () => {
    keyPool._seedForTests([row(1, "a", { rate_per_min: 60 })]);
    const lease = await keyPool.acquire(1);
    expect(lease.label).toBe("a");
    expect(lease.apiKey).toBe("key-a");
    lease.release(1);
    const snap = keyPool.snapshot();
    expect(snap[0].totalCredits).toBe(1);
    expect(snap[0].totalRequests).toBe(1);
    expect(snap[0].inFlight).toBe(0);
  });

  it("best-fit routing picks the smallest-but-sufficient bucket", async () => {
    keyPool._seedForTests([
      row(1, "big",   { rate_per_min: 60 }),
      row(2, "small", { rate_per_min: 10 }),
    ]);
    // cost=1 fits both; small=10 is the smallest sufficient → should win.
    const lease = await keyPool.acquire(1);
    expect(lease.label).toBe("small");
    lease.release();
  });

  it("skips a key whose available < cost (cost-aware)", async () => {
    keyPool._seedForTests([
      row(1, "small", { rate_per_min: 4 }),
      row(2, "big",   { rate_per_min: 50 }),
    ]);
    // Drain 'small' so available = 0.
    keyPool._drainBucketForTests(1, 0);
    const lease = await keyPool.acquire(2);
    expect(lease.label).toBe("big");
    lease.release(2);
  });

  it("markRateLimited drains the bucket and rotates to another key", async () => {
    keyPool._seedForTests([
      row(1, "a", { rate_per_min: 50 }),
      row(2, "b", { rate_per_min: 50 }),
    ]);
    const a = await keyPool.acquire(1);
    expect(a.label).toBe("a");          // tie → least-recently-used → id=1 first
    a.markRateLimited();
    const snap1 = keyPool.snapshot().find((s) => s.id === 1)!;
    expect(snap1.coolUntil).not.toBeNull();
    expect(snap1.totalRateLimited).toBe(1);

    const b = await keyPool.acquire(1);
    expect(b.label).toBe("b");          // a is cooling → b chosen
    b.release();
  });

  it("snapshot reflects per-key live counters", async () => {
    keyPool._seedForTests([row(1, "x", { rate_per_min: 30 })]);
    const lease = await keyPool.acquire(1);
    const mid = keyPool.snapshot()[0];
    expect(mid.inFlight).toBe(1);
    expect(mid.capacity).toBe(30);
    lease.release(1);
    const after = keyPool.snapshot()[0];
    expect(after.inFlight).toBe(0);
    expect(after.usedThisMinute).toBe(1);
  });

  it("disabled keys are excluded from acquisition", async () => {
    keyPool._seedForTests([
      row(1, "off", { enabled: false, rate_per_min: 60 }),
      row(2, "on",  { enabled: true,  rate_per_min: 60 }),
    ]);
    const lease = await keyPool.acquire(1);
    expect(lease.label).toBe("on");
    lease.release();
  });

  it("rejects acquire when no keys are configured", async () => {
    keyPool._seedForTests([]);
    await expect(keyPool.acquire(1)).rejects.toThrow(/no enabled api keys/i);
  });

  it("validate returns ok=false on fetch failure", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("network down")));
    const r = await keyPool.validate("long-enough-test-key");
    expect(r.ok).toBe(false);
    expect(r.msg).toMatch(/network down/i);
    vi.unstubAllGlobals();
  });

  it("validate parses TwelveData /api_usage payload", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({
      plan_category: "Free",
      api_credits_used: 42,
      api_credits_limit: 800,
    }), { status: 200 })));
    const r = await keyPool.validate("long-enough-test-key");
    expect(r.ok).toBe(true);
    expect(r.plan).toBe("Free");
    expect(r.creditsUsed).toBe(42);
    expect(r.creditsLimit).toBe(800);
    vi.unstubAllGlobals();
  });
});
