/**
 * Forensic-may30 dedicated proof tests for I2 (auto_trail_be_plus) +
 * I7 (H3 staleness ATR fallback). Pure-function tests using
 * `_setOutcomeJobDeps` and `_setReevaluatorDeps` injection — no DB/Redis.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  detectOutcomes,
  _setOutcomeJobDeps,
  type OpenSetupRow,
} from "../src/agent/postmortem/outcomeJob.js";
import {
  reevaluateAtlasSetups,
  _setReevaluatorDeps,
  type ReevaluatorDeps,
} from "../src/worker/agentSetupReevaluator.js";
import { _setLineageDeps, type LineageDeps } from "../src/db/setupLineage.js";
import type { OHLC } from "../src/types.js";

afterEach(() => {
  _setOutcomeJobDeps(null);
  _setReevaluatorDeps(null);
  _setLineageDeps(null);
});

function ohlc(p: Partial<OHLC>): OHLC {
  return {
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 0,
    timestamp: "2026-05-01T12:00:00.000Z",
    index: 0,
    ...p,
  };
}

function installLineageSpy(): {
  calls: Array<{ setupId: number; eventKind: string; source: string; payload: Record<string, unknown> }>;
} {
  const calls: Array<{ setupId: number; eventKind: string; source: string; payload: Record<string, unknown> }> = [];
  const deps: LineageDeps = {
    appendRow: vi.fn(async (row) => {
      calls.push({
        setupId: row.setupId,
        eventKind: row.eventKind,
        source: row.source,
        payload: row.payload,
      });
      return { id: 1, version: 1 };
    }),
    publish: vi.fn(async () => {}),
  };
  _setLineageDeps(deps);
  return { calls };
}

// ── I2: auto_trail_be_plus ─────────────────────────────────────────────

describe("forensic-may30: I2 auto_trail_be_plus", () => {
  const longRow: OpenSetupRow = {
    id: 542,
    symbol: "EUR/USD",
    direction: "long",
    entry: 100,
    stop: 95, // R = 5
    target: 110,
    ts: new Date("2026-05-01T10:00:00Z"),
    payload: {
      atlas: true,
      clientSetupId: "atlas-542",
      triggeredAt: "2026-05-01T10:00:00Z",
    },
    entryRiskDistance: 5,
  };

  it("trails SL to entry+0.3R when MFE >= 1.5R and writes auto_trail_be_plus lineage", async () => {
    const { calls: lineageCalls } = installLineageSpy();
    const applyStopUpdate = vi.fn(async () => {});
    const recordOutcome = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [{ ...longRow, payload: { ...longRow.payload } }]),
      recordOutcome,
      applyStopUpdate,
      patchPayload: vi.fn(async () => {}),
    });

    // Candle high 107.5 = entry + 1.5*R; low=102 stays above new SL=101.5
    // and below TP=110 → no exit, just trailing.
    const out = await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({
        timestamp: "2026-05-01T11:00:00Z",
        low: 102,
        high: 107.5,
        close: 105,
        open: 102,
      })],
      runId: "run-i2-trail",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    await new Promise((r) => setImmediate(r));

    expect(applyStopUpdate).toHaveBeenCalledTimes(1);
    const [setupId, newStop, payloadPatch] = applyStopUpdate.mock.calls[0];
    expect(setupId).toBe(542);
    expect(newStop).toBeCloseTo(101.5, 9);
    expect(payloadPatch).toMatchObject({ slLocked: true, autoTrailBePlusFromMfeR: 1.5 });
    expect(recordOutcome).not.toHaveBeenCalled(); // no exit yet
    expect(out.closed).toEqual([]);
    const trailLineage = lineageCalls.find((c) => c.payload.reason === "auto_trail_be_plus");
    expect(trailLineage).toBeDefined();
    expect(trailLineage?.eventKind).toBe("updated");
    expect(trailLineage?.payload).toMatchObject({
      reason: "auto_trail_be_plus",
      mfeR: 1.5,
      previousStop: 95,
      newStop: 101.5,
      direction: "long",
    });
  });

  it("does NOT trail when MFE < 1.5R", async () => {
    installLineageSpy();
    const applyStopUpdate = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [{ ...longRow, payload: { ...longRow.payload } }]),
      recordOutcome: vi.fn(async () => {}),
      applyStopUpdate,
      patchPayload: vi.fn(async () => {}),
    });

    // high = 106 → MFE = 1.2R < 1.5R
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 99, high: 106, close: 105, open: 100 })],
      runId: "run-i2-no-trail",
      now: new Date("2026-05-01T11:01:00Z"),
    });

    expect(applyStopUpdate).not.toHaveBeenCalled();
  });

  it("does NOT trail when slLocked already true (idempotent)", async () => {
    installLineageSpy();
    const applyStopUpdate = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [{
        ...longRow,
        payload: { ...longRow.payload, slLocked: true },
      }]),
      recordOutcome: vi.fn(async () => {}),
      applyStopUpdate,
      patchPayload: vi.fn(async () => {}),
    });

    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 99, high: 108, close: 105, open: 100 })],
      runId: "run-i2-locked",
      now: new Date("2026-05-01T11:01:00Z"),
    });

    expect(applyStopUpdate).not.toHaveBeenCalled();
  });

  it("does NOT trail when GATE_DISABLE_AUTO_TRAIL=true", async () => {
    installLineageSpy();
    const applyStopUpdate = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [{ ...longRow, payload: { ...longRow.payload } }]),
      recordOutcome: vi.fn(async () => {}),
      applyStopUpdate,
      patchPayload: vi.fn(async () => {}),
    });

    const prev = process.env.GATE_DISABLE_AUTO_TRAIL;
    process.env.GATE_DISABLE_AUTO_TRAIL = "true";
    try {
      await detectOutcomes({
        symbol: "EUR/USD",
        candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 99, high: 108, close: 105, open: 100 })],
        runId: "run-i2-disabled",
        now: new Date("2026-05-01T11:01:00Z"),
      });
    } finally {
      if (prev === undefined) delete process.env.GATE_DISABLE_AUTO_TRAIL;
      else process.env.GATE_DISABLE_AUTO_TRAIL = prev;
    }

    expect(applyStopUpdate).not.toHaveBeenCalled();
  });
});

// ── I7: H3 staleness ATR fallback ──────────────────────────────────────

describe("forensic-may30: I7 staleness floor fallback when atr1m missing", () => {
  function makeDeps(): {
    deps: ReevaluatorDeps;
    patches: Array<{ id: number; patch: Record<string, unknown> }>;
    published: Array<{ channel: string; msg: unknown }>;
  } {
    const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
    const published: Array<{ channel: string; msg: unknown }> = [];
    const deps: ReevaluatorDeps = {
      listActive: vi.fn(async () => []),
      patchPayload: vi.fn(async (id, patch) => { patches.push({ id, patch }); }),
      publish: vi.fn(async (channel: string, msg: unknown) => {
        published.push({ channel, msg });
        return 1;
      }) as unknown as ReevaluatorDeps["publish"],
    };
    return { deps, patches, published };
  }

  it("CANCELS as staleness_floor_breached when atr1m=null but stop+entry give a 5×stopDist floor", async () => {
    const { calls: lineageCalls } = installLineageSpy();
    const { deps, patches, published } = makeDeps();
    const armedAt = new Date("2026-05-01T08:00:00Z");
    deps.listActive = vi.fn(async () => [{
      id: 539,
      symbol: "EUR/USD",
      ts: armedAt,
      entry: 1.1000,
      stop: 1.0980, // stopDist=0.0020 → 5× = 0.0100
      target: 1.1050,
      payload: {
        atlas: true,
        clientSetupId: "atlas-539",
        direction: "long",
        atr1m: null, // ← I7 trigger condition
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);
    _setReevaluatorDeps(deps);

    // Candles since arm: all far below entry (>0.0100 away) so nearest-approach > floor.
    const now = new Date("2026-05-01T10:00:00Z"); // 120 min later (>90)
    const sweep: OHLC[] = [];
    for (let i = 0; i < 30; i += 1) {
      sweep.push(ohlc({
        timestamp: new Date(armedAt.getTime() + (i + 1) * 4 * 60_000).toISOString(),
        low: 1.0500,
        high: 1.0700, // nearest = 0.0300 > floor 0.0100
        close: 1.0600,
        open: 1.0600,
      }));
    }

    const res = await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      candles: sweep,
      latestCandle: sweep[sweep.length - 1],
      runId: "run-i7-cancel",
      now,
    });

    expect(res.expired.some((e) => e.setupId === 539)).toBe(true);
    const cancelPatch = patches.find((p) => p.id === 539);
    expect(cancelPatch).toBeDefined();
    expect(cancelPatch?.patch).toMatchObject({
      expired: true,
      cancelReason: "staleness_floor_breached",
    });
    const cancelLineage = lineageCalls.find((l) =>
      l.eventKind === "cancelled" && l.payload.cancelReason === "staleness_floor_breached"
    );
    expect(cancelLineage).toBeDefined();
    expect(cancelLineage?.payload).toMatchObject({
      cancelReason: "staleness_floor_breached",
      ltfAtr: null,
    });
    expect(cancelLineage?.payload.stalenessFloorOverride).toBeGreaterThan(0);
    const expiredMsg = published.find((p) =>
      typeof p.msg === "object" && p.msg !== null
      && (p.msg as Record<string, unknown>).cancelReason === "staleness_floor_breached"
    );
    expect(expiredMsg).toBeDefined();
  });

  it("does NOT cancel when atr1m=null AND price came within fallback floor", async () => {
    installLineageSpy();
    const { deps, patches } = makeDeps();
    const armedAt = new Date("2026-05-01T08:00:00Z");
    deps.listActive = vi.fn(async () => [{
      id: 540,
      symbol: "EUR/USD",
      ts: armedAt,
      entry: 1.1000,
      stop: 1.0980,
      target: 1.1050,
      payload: {
        atlas: true,
        clientSetupId: "atlas-540",
        direction: "long",
        atr1m: null,
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);
    _setReevaluatorDeps(deps);

    // Candle within floor: high=1.0995 → nearest = 0.0005 < 0.0100 floor
    const now = new Date("2026-05-01T10:00:00Z");
    const c = ohlc({
      timestamp: new Date(armedAt.getTime() + 60 * 60_000).toISOString(),
      low: 1.0985, high: 1.0995, close: 1.0990, open: 1.0985,
    });

    await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      candles: [c],
      latestCandle: c,
      runId: "run-i7-no-cancel",
      now,
    });

    const cancelPatch = patches.find((p) =>
      p.patch && (p.patch as Record<string, unknown>).cancelReason === "staleness_floor_breached"
    );
    expect(cancelPatch).toBeUndefined();
  });

  it("does NOT cancel when age < 90min even with atr1m=null and price far away", async () => {
    installLineageSpy();
    const { deps, patches } = makeDeps();
    const armedAt = new Date("2026-05-01T08:00:00Z");
    deps.listActive = vi.fn(async () => [{
      id: 541,
      symbol: "EUR/USD",
      ts: armedAt,
      entry: 1.1000,
      stop: 1.0980,
      target: 1.1050,
      payload: {
        atlas: true,
        clientSetupId: "atlas-541",
        direction: "long",
        atr1m: null,
        expiresAt: "2099-01-01T00:00:00Z",
      },
    }]);
    _setReevaluatorDeps(deps);

    // 30 min later (< 90 min)
    const now = new Date(armedAt.getTime() + 30 * 60_000);
    const c = ohlc({
      timestamp: new Date(armedAt.getTime() + 25 * 60_000).toISOString(),
      low: 1.0500, high: 1.0700, close: 1.0600, open: 1.0600,
    });

    await reevaluateAtlasSetups({
      symbol: "EUR/USD",
      candles: [c],
      latestCandle: c,
      runId: "run-i7-young",
      now,
    });

    const cancelPatch = patches.find((p) =>
      p.patch && (p.patch as Record<string, unknown>).cancelReason === "staleness_floor_breached"
    );
    expect(cancelPatch).toBeUndefined();
  });
});
