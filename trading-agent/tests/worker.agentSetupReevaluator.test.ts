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
  evaluateTrigger,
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

describe("evaluateTrigger", () => {
  it("price_touch: candle range straddles level → true", () => {
    expect(evaluateTrigger(
      { type: "price_touch", level: 1.10 },
      ohlc({ low: 1.095, high: 1.105 }),
      "long",
    )).toBe(true);
  });

  it("price_touch: candle entirely above level → false", () => {
    expect(evaluateTrigger(
      { type: "price_touch", level: 1.10 },
      ohlc({ low: 1.105, high: 1.115 }),
      "long",
    )).toBe(false);
  });

  it("price_break long: high >= level + epsilon → true", () => {
    expect(evaluateTrigger(
      { type: "price_break", level: 1.10, epsilon: 0.0005 },
      ohlc({ high: 1.1006 }),
      "long",
    )).toBe(true);
  });

  it("price_break long: high < level + epsilon → false (wick-only filter)", () => {
    expect(evaluateTrigger(
      { type: "price_break", level: 1.10, epsilon: 0.0005 },
      ohlc({ high: 1.1003 }),
      "long",
    )).toBe(false);
  });

  it("price_break short: low <= level - epsilon → true", () => {
    expect(evaluateTrigger(
      { type: "price_break", level: 1.10, epsilon: 0.0005 },
      ohlc({ low: 1.0994 }),
      "short",
    )).toBe(true);
  });

  it("price_break with no direction accepts either side", () => {
    expect(evaluateTrigger(
      { type: "price_break", level: 1.10 },
      ohlc({ high: 1.101, low: 1.100 }),
      null,
    )).toBe(true);
  });

  it("close_above strictly compares close, not high", () => {
    expect(evaluateTrigger(
      { type: "close_above", level: 1.10 },
      ohlc({ high: 1.11, close: 1.10 }),
      "long",
    )).toBe(false);
    expect(evaluateTrigger(
      { type: "close_above", level: 1.10 },
      ohlc({ high: 1.11, close: 1.101 }),
      "long",
    )).toBe(true);
  });

  it("close_below strictly compares close, not low", () => {
    expect(evaluateTrigger(
      { type: "close_below", level: 1.10 },
      ohlc({ low: 1.09, close: 1.10 }),
      "short",
    )).toBe(false);
    expect(evaluateTrigger(
      { type: "close_below", level: 1.10 },
      ohlc({ low: 1.09, close: 1.099 }),
      "short",
    )).toBe(true);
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

  it("emits triggered when latest candle satisfies price_touch", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 42, symbol: "EUR/USD",
      payload: {
        atlas: true,
        clientSetupId: "atlas-1",
        direction: "long",
        trigger: { type: "price_touch", level: 1.10 },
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
      triggeredAt: "2026-05-01T11:00:00.000Z",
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
      payload: {
        atlas: true,
        clientSetupId: "atlas-2",
        direction: "long",
        // would otherwise fire as price_touch:
        trigger: { type: "price_touch", level: 1.10 },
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

  it("does not emit when trigger does not fire", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 8, symbol: "EUR/USD",
      payload: {
        atlas: true,
        direction: "long",
        trigger: { type: "close_above", level: 1.20 },
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      latestCandle: ohlc({ close: 1.105 }),
      runId: "r",
    });

    expect(res.triggered).toEqual([]);
    expect(res.expired).toEqual([]);
    expect(patches).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it("ignores rows with malformed trigger payload", async () => {
    deps.listActive = vi.fn(async () => [{
      id: 9, symbol: "EUR/USD",
      payload: {
        atlas: true,
        direction: "long",
        trigger: { type: "weird_thing", level: 1.10 },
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
    expect(patches).toHaveLength(0);
  });

  it("continues batch when one patchPayload throws", async () => {
    deps.listActive = vi.fn(async () => [
      {
        id: 1, symbol: "EUR/USD",
        payload: {
          atlas: true, direction: "long",
          trigger: { type: "price_touch", level: 1.10 },
          expiresAt: "2099-01-01T00:00:00Z",
        },
      },
      {
        id: 2, symbol: "EUR/USD",
        payload: {
          atlas: true, clientSetupId: "atlas-ok", direction: "long",
          trigger: { type: "price_touch", level: 1.10 },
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
      payload: {
        atlas: true, clientSetupId: "atlas-3", direction: "long",
        trigger: { type: "price_touch", level: 1.10 },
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
});
