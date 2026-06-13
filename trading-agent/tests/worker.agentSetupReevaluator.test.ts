/**
 * Atlas v2 Phase 2 — agentSetupReevaluator tests.
 *
 * Pure unit tests using injected `_setReevaluatorDeps`. No DB / Redis.
 *
 * Coverage:
 *   - evaluateTrigger: each of the 4 trigger types (with/without epsilon,
 *     direction sensitivity for price_break)
 *   - reevaluateAtlasSetups: triggered emission, expired emission, expiry
 *     wins over trigger, ignores already-cancelled/triggered/expired rows,
 *     ignores non-atlas rows (caller filter), per-row error isolation,
 *     publish-failure tolerance, listActive failure tolerance.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  entryTouched,
  reevaluateAtlasSetups,
  _setReevaluatorDeps,
  type ReevaluatorDeps,
} from "../src/worker/agentSetupReevaluator.js";
import type { OHLC } from "../src/types.js";

function ohlc(opts: Partial<OHLC>): OHLC {
  return {
    open: 1.10, high: 1.11, low: 1.09, close: 1.105, volume: 1,
    timestamp: "2026-05-01T10:00:00.000Z", index: 0,
    ...opts,
  };
}

describe("entryTouched", () => {
  it("returns true when candle range straddles entry", () => {
    expect(entryTouched("long", 1.10, ohlc({ low: 1.095, high: 1.105 }))).toBe(true);
  });

  it("returns false when candle is entirely above entry", () => {
    expect(entryTouched("long", 1.10, ohlc({ low: 1.105, high: 1.115 }))).toBe(false);
  });

  it("returns false when candle is entirely below entry", () => {
    expect(entryTouched("long", 1.10, ohlc({ low: 1.085, high: 1.095 }))).toBe(false);
  });

  it("returns true when entry is exactly at candle low (boundary)", () => {
    expect(entryTouched("short", 1.09, ohlc({ low: 1.09, high: 1.11 }))).toBe(true);
  });

  it("returns true when entry is exactly at candle high (boundary)", () => {
    expect(entryTouched("short", 1.11, ohlc({ low: 1.09, high: 1.11 }))).toBe(true);
  });

  it("direction is ignored — Sell Limit style (SHORT entry above market)", () => {
    // Entry above market; candle rallies up to it
    expect(entryTouched("short", 1.15, ohlc({ low: 1.14, high: 1.16 }))).toBe(true);
  });

  it("direction is ignored — Buy Limit style (LONG entry below market)", () => {
    // Entry below market; candle drops down to it
    expect(entryTouched("long", 1.05, ohlc({ low: 1.04, high: 1.06 }))).toBe(true);
  });

  it("null direction still works (direction-agnostic)", () => {
    expect(entryTouched(null, 1.10, ohlc({ low: 1.095, high: 1.105 }))).toBe(true);
  });
});

describe("reevaluateAtlasSetups", () => {
  let deps: ReevaluatorDeps;
  let patches: Array<{ id: number; patch: Record<string, unknown> }>;
  let published: Array<{ channel: string; msg: unknown }>;

  beforeEach(() => {
    patches = [];
    published = [];
    deps = {
      listActive: vi.fn(async () => []),
      patchPayload: vi.fn(async (id, patch) => { patches.push({ id, patch }); }),
      publish: vi.fn(async (channel: string, msg: unknown) => {
        published.push({ channel, msg });
        return 1;
      }) as unknown as ReevaluatorDeps["publish"],
    };
    _setReevaluatorDeps(deps);
  });

  afterEach(() => {
    _setReevaluatorDeps(null);
  });

  it("emits triggered when entry is straddled by candle", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 42, symbol: "EUR/USD",
      ts: null, entry: 1.10, stop: null, target: null,
      payload: {
        atlas: true,
        clientSetupId: "atlas-1",
        direction: "long",
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ low: 1.095, high: 1.105, close: 1.10, timestamp: "2026-05-01T11:00:00Z" }),
      runId: "r-1",
      now: new Date("2026-05-01T11:00:00Z"),
    });

    expect(res.scanned).toBe(1);
    expect(res.triggered).toEqual([{ setupId: 42, clientSetupId: "atlas-1", kind: "triggered" }]);
    expect(res.expired).toEqual([]);
    expect(patches).toHaveLength(1);
    expect(patches[0].id).toBe(42);
    expect(patches[0].patch).toMatchObject({
      triggered: true,
      triggeredAt: "2026-05-01T11:00:00Z",
      triggerCandleTs: "2026-05-01T11:00:00Z",
      triggerRunId: "r-1",
    });
    expect(published).toHaveLength(1);
    expect(published[0].msg).toMatchObject({
      kind: "triggered", source: "llm_agent", id: 42, clientSetupId: "atlas-1",
      symbol: "EUR/USD",
    });
  });

  it("emits expired and skips trigger eval when expiresAt is in the past", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 7, symbol: "EUR/USD",
      ts: null, entry: 1.10, stop: null, target: null,
      payload: {
        atlas: true,
        clientSetupId: "atlas-2",
        direction: "long",
        // entry would otherwise fire if expiry were not past:
        expiresAt: "2020-01-01T00:00:00Z",
      },
    }]);

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ low: 1.095, high: 1.105 }),
      runId: "r-x",
      now: new Date("2026-05-01T11:00:00Z"),
    });

    expect(res.triggered).toEqual([]);
    expect(res.expired).toEqual([{ setupId: 7, clientSetupId: "atlas-2", kind: "expired" }]);
    expect(patches[0].patch).toMatchObject({ expired: true });
    expect(published[0].msg).toMatchObject({ kind: "expired", id: 7 });
  });

  it("does not emit when entry is not straddled by candle", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 8, symbol: "EUR/USD",
      ts: null, entry: 1.20, stop: null, target: null,
      payload: {
        atlas: true,
        direction: "long",
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ close: 1.105 }), // high=1.11, entry=1.20 is above → not touched
      runId: "r",
    });

    expect(res.triggered).toEqual([]);
    expect(res.expired).toEqual([]);
    // checkpoint patch is still advanced even when entry is not touched
    expect(patches).toHaveLength(1);
    expect(published).toHaveLength(0);
  });

  it("skips entry-touch check for row with null entry (checkpoint-only patch)", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 9, symbol: "EUR/USD",
      ts: null, entry: null, stop: null, target: null,
      payload: {
        atlas: true,
        direction: "long",
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ low: 1.095, high: 1.105 }),
      runId: "r",
    });

    expect(res.scanned).toBe(1);
    expect(res.triggered).toEqual([]);
    // only a checkpoint-advancement patch; no trigger
    expect(patches).toHaveLength(1);
  });

  it("continues batch when one patchPayload throws", async () => {
    deps.listActive = vi.fn(async () => [
      {
        id: 1, symbol: "EUR/USD",
        ts: null, entry: 1.10, stop: null, target: null,
        payload: {
          atlas: true, direction: "long",
          expiresAt: "2099-01-01T00:00:00Z",
        },
      },
      {
        id: 2, symbol: "EUR/USD",
        ts: null, entry: 1.10, stop: null, target: null,
        payload: {
          atlas: true, clientSetupId: "atlas-ok", direction: "long",
          expiresAt: "2099-01-01T00:00:00Z",
        },
      },
    ]);
    let calls = 0;
    deps.patchPayload = vi.fn(async (id, patch) => {
      calls += 1;
      if (calls === 1) throw new Error("constraint violated");
      patches.push({ id, patch });
    });

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ low: 1.095, high: 1.105 }),
      runId: "r",
    });

    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].setupId).toBe(1);
    expect(res.triggered).toEqual([{ setupId: 2, clientSetupId: "atlas-ok", kind: "triggered" }]);
  });

  it("does not throw when publish fails", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 3, symbol: "EUR/USD",
      ts: null, entry: 1.10, stop: null, target: null,
      payload: {
        atlas: true, clientSetupId: "atlas-3", direction: "long",
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);
    deps.publish = vi.fn(async () => { throw new Error("redis down"); }) as unknown as ReevaluatorDeps["publish"];

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ low: 1.095, high: 1.105 }),
      runId: "r",
    });

    // DB patch still happened; outcome still recorded as triggered.
    expect(res.triggered).toHaveLength(1);
    expect(patches).toHaveLength(1);
  });

  it("returns empty result when listActive throws", async () => {
    deps.listActive = vi.fn(async () => { throw new Error("db down"); });
    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({}),
      runId: "r",
    });
    expect(res).toEqual({ scanned: 0, triggered: [], expired: [], failed: [] });
  });

  it("scans zero rows cleanly when none active", async () => {
    deps.listActive = vi.fn(async () => []);
    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({}),
      runId: "r",
    });
    expect(res.scanned).toBe(0);
  });

  // I-A drift watchdog (2026-06-03, last-30 forensic, F15) ─────────────
  describe("entry_drift_invalidated drift watchdog", () => {
    it("auto-cancels armed-not-triggered when |entry-spot| > min(plannedReward, |spot-tp|)", async () => {
      // Replays #616 USD/JPY short shape:
      //   entry=159.45 (above tp), tp=159.20, spot drifted to 159.25.
      //   distance=|159.45-159.25|=0.20
      //   plannedReward=|159.45-159.20|=0.25
      //   spotTp=|159.25-159.20|=0.05
      //   limit=min(0.25,0.05)=0.05; 0.20 > 0.05 → cancel.
      // Latest candle close=159.25, range doesn't touch entry 159.45.
      deps.listActive = vi.fn(async () => [{
        id: 616, symbol: "USD/JPY",
        ts: "2026-06-03T10:00:00Z",
        entry: 159.45, stop: 159.55, target: 159.20,
        payload: {
          atlas: true,
          clientSetupId: "atlas-616",
          direction: "short",
          takeProfit: 159.20,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }]);

      const res = await reevaluateAtlasSetups({
        symbol: "USD/JPY",
        latestCandle: ohlc({
          low: 159.22, high: 159.30, close: 159.25,
          timestamp: "2026-06-03T10:14:00Z",
        }),
        runId: "r-drift",
        now: new Date("2026-06-03T10:14:00Z"),
      });

      expect(res.triggered).toEqual([]);
      expect(res.expired).toEqual([{ setupId: 616, clientSetupId: "atlas-616", kind: "expired" }]);
      expect(patches).toHaveLength(1);
      expect(patches[0].patch).toMatchObject({
        expired: true,
        cancelReason: "entry_drift_invalidated",
        driftWhich: "spot-tp",
      });
      expect(patches[0].patch.driftDistance as number).toBeCloseTo(0.20, 6);
      expect(patches[0].patch.driftLimit as number).toBeCloseTo(0.05, 6);
      expect(published).toHaveLength(1);
      expect(published[0].msg).toMatchObject({
        kind: "expired",
        cancelReason: "entry_drift_invalidated",
        id: 616,
      });
    });

    it("does NOT cancel when entry-touch fires this sweep (trigger wins over drift)", async () => {
      // Same drift geometry but candle range straddles entry → trigger.
      deps.listActive = vi.fn(async () => [{
        id: 1, symbol: "USD/JPY",
        ts: "2026-06-03T10:00:00Z",
        entry: 159.45, stop: 159.55, target: 159.20,
        payload: {
          atlas: true, clientSetupId: "atlas-1",
          direction: "short", takeProfit: 159.20,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }]);
      const res = await reevaluateAtlasSetups({
        symbol: "USD/JPY",
        latestCandle: ohlc({
          low: 159.40, high: 159.50, close: 159.42,
          timestamp: "2026-06-03T10:14:00Z",
        }),
        runId: "r",
        now: new Date("2026-06-03T10:14:00Z"),
      });
      expect(res.triggered).toHaveLength(1);
      expect(res.expired).toEqual([]);
      expect(patches[0].patch).toMatchObject({ triggered: true });
      expect(patches[0].patch.cancelReason).toBeUndefined();
    });

    it("does NOT cancel healthy pullback well within the limit", async () => {
      // long pullback: entry=1.0995, tp=1.1030, spot=1.1000.
      // distance=0.0005, plannedReward=0.0035, spotTp=0.0030.
      // limit=min(0.0035,0.0030)=0.0030; 0.0005 < 0.0030 → no cancel.
      // Candle range below entry so no trigger.
      deps.listActive = vi.fn(async () => [{
        id: 2, symbol: "EUR/USD",
        ts: "2026-06-03T10:00:00Z",
        entry: 1.0995, stop: 1.0985, target: 1.1030,
        payload: {
          atlas: true, clientSetupId: "atlas-2",
          direction: "long", takeProfit: 1.1030,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }]);
      const res = await reevaluateAtlasSetups({
        symbol: "EUR/USD",
        latestCandle: ohlc({
          low: 1.0998, high: 1.1002, close: 1.1000,
          timestamp: "2026-06-03T10:05:00Z",
        }),
        runId: "r",
        now: new Date("2026-06-03T10:05:00Z"),
      });
      expect(res.expired).toEqual([]);
      expect(res.triggered).toEqual([]);
      // Only checkpoint patch was applied (no expire/cancel fields).
      expect(patches[0].patch.cancelReason).toBeUndefined();
      expect(patches[0].patch.expired).toBeUndefined();
    });

    it("skips drift check when target column AND payload.takeProfit are missing", async () => {
      deps.listActive = vi.fn(async () => [{
        id: 3, symbol: "EUR/USD",
        ts: "2026-06-03T10:00:00Z",
        entry: 1.10, stop: 1.099, target: null,
        payload: {
          atlas: true, direction: "long",
          expiresAt: "2099-01-01T00:00:00Z",
          // no takeProfit
        },
      }]);
      const res = await reevaluateAtlasSetups({
        symbol: "EUR/USD",
        latestCandle: ohlc({
          low: 1.04, high: 1.05, close: 1.045,
          timestamp: "2026-06-03T10:05:00Z",
        }),
        runId: "r",
        now: new Date("2026-06-03T10:05:00Z"),
      });
      expect(res.expired).toEqual([]);
      expect(patches[0].patch.cancelReason).toBeUndefined();
    });

    it("falls back to payload.takeProfit when row.target column is null", async () => {
      // Same #616 geometry but target column is null.
      deps.listActive = vi.fn(async () => [{
        id: 4, symbol: "USD/JPY",
        ts: "2026-06-03T10:00:00Z",
        entry: 159.45, stop: 159.55, target: null,
        payload: {
          atlas: true, clientSetupId: "atlas-4",
          direction: "short", takeProfit: 159.20,
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }]);
      const res = await reevaluateAtlasSetups({
        symbol: "USD/JPY",
        latestCandle: ohlc({
          low: 159.22, high: 159.30, close: 159.25,
          timestamp: "2026-06-03T10:14:00Z",
        }),
        runId: "r",
        now: new Date("2026-06-03T10:14:00Z"),
      });
      expect(res.expired).toEqual([{ setupId: 4, clientSetupId: "atlas-4", kind: "expired" }]);
      expect(patches[0].patch).toMatchObject({ cancelReason: "entry_drift_invalidated" });
    });
  });
});
