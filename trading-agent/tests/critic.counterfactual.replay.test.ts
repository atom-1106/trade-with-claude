import { describe, it, expect } from "vitest";
import {
  sweepScoreThreshold,
} from "../src/critic/layers/counterfactual/paramSweep.js";
import {
  sweepGateAblation,
  type AblationMode,
} from "../src/critic/layers/counterfactual/gateAblation.js";
import {
  replayFromCache,
  prefetchReplay,
  type ReplayOutcome,
} from "../src/critic/layers/counterfactual/replay.js";
import type { WalEvent, WalTradeSkipped } from "../src/critic/wal/types.js";

function skipped(over: Partial<WalTradeSkipped> & { eventId: string }): WalTradeSkipped {
  return {
    kind: "trade_skipped", symbol: "EURUSD", reason: "gate.x",
    proposedDirection: "long", proposedEntry: 1.1, score: 0.6,
    snapshotPath: "/tmp/snap",
    nextCandles: [{ ts: "t", o: 1.1, h: 1.1005, l: 1.0996, c: 1.1001 }],
    ts: "2025-01-01T00:00:00Z", runId: "r",
    ...over,
  };
}

describe("critic/layers/counterfactual/replay — ReplayContext", () => {
  it("replay outcome overrides the built-in simulator in paramSweep", () => {
    // Built-in would flat-close (neither TP nor SL hit) near breakeven.
    // Replay reports a big win, which should lift that bucket's expectancy.
    const events: WalEvent[] = Array.from({ length: 10 }, (_, i) =>
      skipped({ eventId: `s-${i}`, score: 0.7 }));
    const cache = new Map<string, ReplayOutcome>(
      events.map((e) => [e.eventId, { outcome: "win", pnlPips: 40 }]),
    );
    const r = sweepScoreThreshold(events, {
      min: 0.5, max: 0.8, step: 0.1, current: 0.5, minTrades: 1,
      replay: replayFromCache(cache),
    });
    const th07 = r.candidates.find((c) => Math.abs(c.threshold - 0.7) < 1e-9)!;
    expect(th07.trades).toBe(10);
    expect(th07.expectancyPips).toBeCloseTo(40, 0);
  });

  it("replay returning null falls back to the built-in simulator", () => {
    const events: WalEvent[] = [
      skipped({
        eventId: "s-1", score: 0.7,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      }),
    ];
    const replay = { resolveSkipped: () => null };
    const r = sweepScoreThreshold(events, { min: 0.5, max: 0.8, step: 0.1, minTrades: 1, replay });
    const th07 = r.candidates.find((c) => Math.abs(c.threshold - 0.7) < 1e-9)!;
    expect(th07.trades).toBe(1);
    expect(th07.totalPips).toBeCloseTo(10, 2);
  });

  it("replay is also honored by gateAblation", () => {
    const events: WalEvent[] = Array.from({ length: 6 }, (_, i) =>
      skipped({
        eventId: `g-${i}`, reason: "gate.momentum",
        // Flat candles — built-in would report near 0; replay reports +25.
        nextCandles: [{ ts: "t", o: 1.1, h: 1.1001, l: 1.0999, c: 1.1 }],
      }));
    const cache = new Map<string, ReplayOutcome>(
      events.map((e) => [e.eventId, { outcome: "win", pnlPips: 25 }]),
    );
    const map = new Map<string, AblationMode>([["gate.momentum", "skip-pass-through"]]);
    const out = sweepGateAblation(events, map, { replay: replayFromCache(cache) });
    expect(out.length).toBe(1);
    expect(out[0].expectancyPips).toBeCloseTo(25, 0);
    expect(out[0].wins).toBe(6);
  });

  it("prefetchReplay walks events with limited concurrency and caches results", async () => {
    const events: WalTradeSkipped[] = Array.from({ length: 20 }, (_, i) =>
      skipped({ eventId: `p-${i}` }));
    let peak = 0, inflight = 0;
    const resolver = async (ev: WalTradeSkipped): Promise<ReplayOutcome | null> => {
      inflight += 1; peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 1));
      inflight -= 1;
      return { outcome: "win", pnlPips: Number(ev.eventId.split("-")[1]) };
    };
    const cache = await prefetchReplay(events, resolver, 3);
    expect(cache.size).toBe(20);
    expect(cache.get("p-7")?.pnlPips).toBe(7);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("prefetchReplay swallows resolver errors", async () => {
    const events: WalTradeSkipped[] = [skipped({ eventId: "ok" }), skipped({ eventId: "boom" })];
    const resolver = async (ev: WalTradeSkipped): Promise<ReplayOutcome | null> => {
      if (ev.eventId === "boom") throw new Error("nope");
      return { outcome: "win", pnlPips: 10 };
    };
    const cache = await prefetchReplay(events, resolver, 2);
    expect(cache.get("ok")).toBeDefined();
    expect(cache.has("boom")).toBe(false);
  });
});
