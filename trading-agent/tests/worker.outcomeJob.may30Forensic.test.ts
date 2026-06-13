/**
 * Forensic-may30 dedicated proof tests for I2 (auto_trail_be_plus) +
 * I7 (H3 staleness ATR fallback). Pure-function tests using
 * `_setOutcomeJobDeps` and `_setReevaluatorDeps` injection — no DB/Redis.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

// ── Exit management: ratcheting trail + partial scale-out (2026-06-06) ──

describe("exit-mgmt: ratcheting auto-trail", () => {
  const TRAIL_ENV = [
    "AUTO_TRAIL_ENGAGE_R", "AUTO_TRAIL_TARGET_FRACTION", "AUTO_TRAIL_GIVEBACK_R",
    "AUTO_TRAIL_BE_LOCK_R", "AUTO_TRAIL_MAX_LOCK_FRACTION", "GATE_DISABLE_AUTO_TRAIL",
    "PARTIAL_TP_ENABLE", "PARTIAL_TP_AT_R", "PARTIAL_TP_LEVEL_FRACTION", "PARTIAL_TP_FRACTION",
  ];
  let envSnap: Record<string, string | undefined> = {};
  beforeEach(() => {
    envSnap = {};
    for (const k of TRAIL_ENV) envSnap[k] = process.env[k];
    // Trail tests isolate the trail — partials OFF unless a test opts in.
    process.env.PARTIAL_TP_ENABLE = "false";
  });
  afterEach(() => {
    for (const k of TRAIL_ENV) {
      if (envSnap[k] === undefined) delete process.env[k];
      else process.env[k] = envSnap[k]!;
    }
  });

  // entry 100, stop 95 (R=5), target 110 → plannedTargetR = 2.0
  const longRow: OpenSetupRow = {
    id: 542,
    symbol: "EUR/USD",
    direction: "long",
    entry: 100,
    stop: 95,
    target: 110,
    ts: new Date("2026-05-01T10:00:00Z"),
    payload: { atlas: true, clientSetupId: "atlas-542", triggeredAt: "2026-05-01T10:00:00Z" },
    entryRiskDistance: 5,
  };
  // entry 100, stop 95 (R=5), target 140 → plannedTargetR = 8.0 (far runner)
  const runnerRow: OpenSetupRow = { ...longRow, id: 659, target: 140 };

  function install(row: OpenSetupRow): {
    applyStopUpdate: ReturnType<typeof vi.fn>;
    recordOutcome: ReturnType<typeof vi.fn>;
    lineage: Array<{ payload: Record<string, unknown> }>;
  } {
    const { calls } = installLineageSpy();
    const applyStopUpdate = vi.fn(async (_id: number, newStop: number, patch?: Record<string, unknown>) => {
      (row as { stop: number }).stop = newStop; // mirror the real atomic move
      if (patch) row.payload = { ...(row.payload ?? {}), ...patch }; // + slLocked stamp
    });
    const recordOutcome = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [{ ...row, payload: { ...row.payload } }]),
      recordOutcome,
      applyStopUpdate,
      patchPayload: vi.fn(async () => {}),
    });
    return { applyStopUpdate, recordOutcome, lineage: calls };
  }

  it("locks to break-even (not +0.3R) when MFE first hits engage on a 2R target", async () => {
    const { applyStopUpdate, recordOutcome } = install(longRow);
    // high 107.5 = entry + 1.5R (engage); low 102 stays above the BE stop (100).
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 102, high: 107.5, close: 105, open: 102 })],
      runId: "run-trail-be",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    expect(applyStopUpdate).toHaveBeenCalledTimes(1);
    const [, newStop, patch] = applyStopUpdate.mock.calls[0];
    expect(newStop).toBeCloseTo(100, 9); // pure break-even, NOT entry+0.3R
    expect(patch).toMatchObject({ slLocked: true, autoTrailLockR: 0 });
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("#659 regression — far runner ratchets the lock UP and books multi-R (not +0.30R)", async () => {
    const { recordOutcome } = install({ ...runnerRow, payload: { ...runnerRow.payload } });
    // MFE 6.21R: high 131.05. Pullback to the trailed lock in the same bar:
    // engage=max(1.5,0.5×8)=4R; lock=max(0,6.21−1.5)=4.71R → stop 123.55.
    // Candle low 123.55 touches the ratcheted stop → be_stop at +4.71R.
    const out = await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 123.55, high: 131.05, close: 124, open: 130 })],
      runId: "run-659",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    await new Promise((r) => setImmediate(r));
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    const [, cols] = recordOutcome.mock.calls[0];
    expect(cols.outcome).toBe("be_stop");
    expect(cols.realizedR).toBeCloseTo(4.71, 2); // was +0.30R under the old freeze
    expect(out.closed[0]?.realizedR).toBeCloseTo(4.71, 2);
  });

  it("ratchets again on a later sweep even after slLocked (no one-shot skip)", async () => {
    const row: OpenSetupRow = {
      ...runnerRow,
      stop: 110, // prior lock = +2R
      payload: { ...runnerRow.payload, slLocked: true, mfeR: 3.5 },
    };
    const { applyStopUpdate } = install(row);
    // New high 125 = MFE 5R → lock=max(0,5−1.5)=3.5R → stop 117.5 > 110 → ratchets up.
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 121, high: 125, close: 123, open: 121 })],
      runId: "run-ratchet",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    expect(applyStopUpdate).toHaveBeenCalledTimes(1);
    expect(applyStopUpdate.mock.calls[0][1]).toBeCloseTo(117.5, 9);
  });

  it("never loosens an already-tighter stop (monotonic)", async () => {
    const row: OpenSetupRow = {
      ...runnerRow,
      stop: 130, // manually trailed tighter than the daemon would set
      payload: { ...runnerRow.payload, slLocked: true, mfeR: 6.5 },
    };
    const { applyStopUpdate } = install(row);
    // Daemon lock for mfeR 6.5 = 5R → stop 125 < 130 → must NOT loosen.
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 128, high: 132, close: 129, open: 131 })],
      runId: "run-no-loosen",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    expect(applyStopUpdate).not.toHaveBeenCalled();
  });

  it("does NOT trail when MFE < engage", async () => {
    const { applyStopUpdate } = install(longRow);
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 99, high: 106, close: 105, open: 100 })],
      runId: "run-no-trail",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    expect(applyStopUpdate).not.toHaveBeenCalled();
  });

  it("does NOT trail when GATE_DISABLE_AUTO_TRAIL=true", async () => {
    const { applyStopUpdate } = install(longRow);
    process.env.GATE_DISABLE_AUTO_TRAIL = "true";
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 99, high: 108, close: 105, open: 100 })],
      runId: "run-disabled",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    expect(applyStopUpdate).not.toHaveBeenCalled();
  });
});

describe("exit-mgmt: partial scale-out", () => {
  const TRAIL_ENV = [
    "AUTO_TRAIL_ENGAGE_R", "AUTO_TRAIL_GIVEBACK_R", "AUTO_TRAIL_BE_LOCK_R",
    "PARTIAL_TP_ENABLE", "PARTIAL_TP_AT_R", "PARTIAL_TP_LEVEL_FRACTION", "PARTIAL_TP_FRACTION",
  ];
  let envSnap: Record<string, string | undefined> = {};
  beforeEach(() => {
    envSnap = {};
    for (const k of TRAIL_ENV) envSnap[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of TRAIL_ENV) {
      if (envSnap[k] === undefined) delete process.env[k];
      else process.env[k] = envSnap[k]!;
    }
  });

  const longRow: OpenSetupRow = {
    id: 700,
    symbol: "EUR/USD",
    direction: "long",
    entry: 100,
    stop: 95, // R=5, target 110 → 2R
    target: 110,
    ts: new Date("2026-05-01T10:00:00Z"),
    payload: { atlas: true, clientSetupId: "atlas-700", triggeredAt: "2026-05-01T10:00:00Z" },
    entryRiskDistance: 5,
  };

  it("books a partial at the capped level and blends it into the final realised R", async () => {
    const { calls } = installLineageSpy();
    const recordOutcome: ReturnType<typeof vi.fn> = vi.fn(async () => {});
    const patchPayload: ReturnType<typeof vi.fn> = vi.fn(async () => {});
    const row = { ...longRow, payload: { ...longRow.payload } };
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [row]),
      recordOutcome,
      applyStopUpdate: vi.fn(async (_id: number, ns: number) => { (row as { stop: number }).stop = ns; }),
      patchPayload,
    });
    // partialAtR = min(1.5, 2.0×0.6) = 1.2R, fraction 0.5 → bookedR 0.6.
    // Candle A reaches >1.2R; candle B tags TP (2R). blended = 0.6 + 0.5×2.0 = 1.6R.
    const out = await detectOutcomes({
      symbol: "EUR/USD",
      candles: [
        ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 104, high: 107, close: 106, open: 104 }),
        ohlc({ timestamp: "2026-05-01T11:15:00Z", low: 109, high: 111, close: 110, open: 108 }),
      ],
      runId: "run-partial",
      now: new Date("2026-05-01T11:16:00Z"),
    });
    await new Promise((r) => setImmediate(r));
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    const [, cols] = recordOutcome.mock.calls[0];
    expect(cols.outcome).toBe("tp_hit");
    expect(cols.realizedR).toBeCloseTo(1.6, 2);
    expect(out.closed[0]?.realizedR).toBeCloseTo(1.6, 2);
    // a partial_take lineage + payload stamp were written
    const partial = calls.find((c) => c.payload.reason === "partial_take");
    expect(partial?.payload).toMatchObject({ partialFraction: 0.5, partialBookedR: 0.6 });
  });

  it("does NOT book a partial when PARTIAL_TP_ENABLE=false", async () => {
    installLineageSpy();
    const patchPayload: ReturnType<typeof vi.fn> = vi.fn(async () => {});
    const row = { ...longRow, payload: { ...longRow.payload } };
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [row]),
      recordOutcome: vi.fn(async () => {}),
      applyStopUpdate: vi.fn(async (_id: number, ns: number) => { (row as { stop: number }).stop = ns; }),
      patchPayload,
    });
    process.env.PARTIAL_TP_ENABLE = "false";
    await detectOutcomes({
      symbol: "EUR/USD",
      candles: [ohlc({ timestamp: "2026-05-01T11:00:00Z", low: 103, high: 108, close: 106, open: 104 })],
      runId: "run-partial-off",
      now: new Date("2026-05-01T11:01:00Z"),
    });
    // patchPayload still called for the checkpoint, but never with partial fields.
    for (const call of patchPayload.mock.calls) {
      expect(call[1]).not.toHaveProperty("partialFraction");
    }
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
