import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

let tickInvocations = 0;
let tickDelayMs = 0;

vi.mock("../src/worker/pool.js", () => ({
  runPool: vi.fn(async (items: string[]) => {
    tickInvocations++;
    if (tickDelayMs > 0) await new Promise((r) => setTimeout(r, tickDelayMs));
    return items.map((item) => ({ ok: true, item, value: { symbol: item, verdict: "SKIP", fetched: 0, ingested: 0, durationMs: 1 } }));
  }),
}));

vi.mock("../src/worker/tick.js", () => ({
  runSymbolTick: vi.fn(async () => ({ symbol: "X", verdict: "SKIP", fetched: 0, ingested: 0, durationMs: 0 })),
}));

describe("worker/scheduler", () => {
  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.SYMBOLS = "EUR/USD,GBP/USD";
    process.env.TICK_INTERVAL_MS = "60000";
    process.env.MAX_CONCURRENCY = "2";
    _resetConfig();
    tickInvocations = 0;
    tickDelayMs = 0;
    vi.resetModules();
  });

  afterEach(async () => {
    vi.useRealTimers();
  });

  it("runs the first tick immediately and then schedules the next via setTimeout", async () => {
    vi.useFakeTimers();
    const { start, stop } = await import("../src/worker/scheduler.js");
    start();
    // Let the first tick microtasks run.
    await vi.advanceTimersByTimeAsync(0);
    expect(tickInvocations).toBe(1);
    // Advance past the configured 60s → next tick should fire.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tickInvocations).toBeGreaterThanOrEqual(2);
    await stop();
  });

  it("drift-corrects: schedules at max(1s, interval - lastTookMs)", async () => {
    // Simulate a tick that takes 100ms.
    tickDelayMs = 100;
    vi.useFakeTimers();
    const { start, stop } = await import("../src/worker/scheduler.js");
    start();
    // Let the first tick complete (100ms).
    await vi.advanceTimersByTimeAsync(100);
    expect(tickInvocations).toBe(1);
    // Next scheduled at 60000 - 100 = 59900ms from now. Before then, no new tick.
    await vi.advanceTimersByTimeAsync(59_800);
    expect(tickInvocations).toBe(1);
    // Cross the threshold.
    await vi.advanceTimersByTimeAsync(200);
    expect(tickInvocations).toBeGreaterThanOrEqual(2);
    await stop();
  });

  it("stop() prevents further ticks from firing", async () => {
    vi.useFakeTimers();
    const { start, stop } = await import("../src/worker/scheduler.js");
    start();
    await vi.advanceTimersByTimeAsync(0);
    const first = tickInvocations;
    await stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(tickInvocations).toBe(first);
  });
});
