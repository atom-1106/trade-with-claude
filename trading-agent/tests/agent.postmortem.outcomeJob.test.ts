/**
 * Phase 2.5b — Tests for the post-mortem schema (closed-vocab enums) and
 * the outcome detection job (TP/SL evaluator + lineage append wiring).
 *
 * Schema tests verify Zod rejection of unknown classes + acceptance of a
 * full happy-path envelope. Outcome tests use _setOutcomeJobDeps +
 * _setLineageDeps spies to assert exact lineage payload shape and
 * status-flip behaviour without DB.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  parsePostMortemEnvelope,
  MISTAKE_CLASSES,
  PostMortemEnvelope,
} from "../src/agent/postmortem/postmortemSchema.js";
import {
  evaluateOutcome,
  detectOutcomes,
  _setOutcomeJobDeps,
  type OpenSetupRow,
} from "../src/agent/postmortem/outcomeJob.js";
import { _setLineageDeps, type LineageDeps } from "../src/db/setupLineage.js";
import type { OHLC } from "../src/types.js";

afterEach(() => {
  _setOutcomeJobDeps(null);
  _setLineageDeps(null);
});

// ── Schema ─────────────────────────────────────────────────────────────

describe("PostMortemEnvelope schema", () => {
  it("accepts a minimal valid envelope (only outcome + confidence)", () => {
    const r = parsePostMortemEnvelope({ outcome: "tp_hit", confidence: 0.9 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.envelope.outcome).toBe("tp_hit");
      expect(r.envelope.mistakes).toEqual([]);
      expect(r.envelope.realizedR).toBeNull();
    }
  });

  it("accepts a full envelope with closed-vocab classes", () => {
    const r = parsePostMortemEnvelope({
      outcome: "sl_hit",
      realizedR: -1,
      holdMinutes: 42,
      mfe: 0.3,
      mae: -1.0,
      mistakes: [{ class: "premature_entry", note: "entered before reclaim", evidence: ["ev1"], candleIndexes: [3] }],
      contextGaps: [{ class: "daily_vwap_not_in_bundle", note: "no VWAP", unattributed: false }],
      promptIssues: [],
      toolGaps: [],
      schemaGaps: [],
      whatWentRight: [{ note: "size was small" }],
      counterfactual: "would have hit TP if waited 2 candles",
      confidence: 0.7,
    });
    expect(r.ok).toBe(true);
  });

  it("rejects unknown mistake class", () => {
    const r = parsePostMortemEnvelope({
      outcome: "sl_hit",
      confidence: 0.5,
      mistakes: [{ class: "totally_made_up_class", note: "xx" }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/mistakes/);
  });

  it("rejects out-of-range confidence", () => {
    const r = parsePostMortemEnvelope({ outcome: "tp_hit", confidence: 1.5 });
    expect(r.ok).toBe(false);
  });

  it("rejects unknown top-level outcome", () => {
    const r = parsePostMortemEnvelope({ outcome: "lol_no", confidence: 0.5 });
    expect(r.ok).toBe(false);
  });

  it("MISTAKE_CLASSES is a stable closed vocab", () => {
    // Sanity check: catches accidental enum reordering / removal.
    expect(MISTAKE_CLASSES).toContain("premature_entry");
    expect(MISTAKE_CLASSES).toContain("other");
    expect(PostMortemEnvelope.shape.confidence).toBeDefined();
  });
});

// ── evaluateOutcome (pure) ─────────────────────────────────────────────

const candle = (low: number, high: number, close = (low + high) / 2): OHLC => ({
  open: close,
  high,
  low,
  close,
  volume: 0,
  timestamp: "2026-05-01T12:00:00.000Z",
  index: 0,
});

describe("evaluateOutcome", () => {
  it("returns null when neither level is touched", () => {
    expect(
      evaluateOutcome(
        { direction: "long", entry: 100, stop: 95, target: 110 },
        candle(99, 105),
      ),
    ).toBeNull();
  });

  it("long: SL hit when low <= stop", () => {
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 95, target: 110 },
      candle(94, 102),
    );
    expect(r).toEqual({ outcome: "sl_hit", exitPrice: 95, realizedR: -1 });
  });

  it("long: TP hit when high >= target", () => {
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 95, target: 110 },
      candle(99, 111),
    );
    expect(r?.outcome).toBe("tp_hit");
    expect(r?.exitPrice).toBe(110);
    expect(r?.realizedR).toBeCloseTo(2);
  });

  it("short: SL hit when high >= stop", () => {
    const r = evaluateOutcome(
      { direction: "short", entry: 100, stop: 105, target: 90 },
      candle(99, 106),
    );
    expect(r).toEqual({ outcome: "sl_hit", exitPrice: 105, realizedR: -1 });
  });

  it("short: TP hit when low <= target", () => {
    const r = evaluateOutcome(
      { direction: "short", entry: 100, stop: 105, target: 90 },
      candle(89, 101),
    );
    expect(r?.outcome).toBe("tp_hit");
    expect(r?.realizedR).toBeCloseTo(2);
  });

  it("tiebreaker picks sl_hit when both levels hit in same candle (open equidistant)", () => {
    // candle(94,111) → open=102.5; |open-stop(95)|=7.5 == |open-target(110)|=7.5
    // distToStop <= distToTarget → sl_hit wins the tie
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 95, target: 110 },
      candle(94, 111),
    );
    expect(r).toEqual({ outcome: "sl_hit", exitPrice: 95, realizedR: -1 });
  });

  it("returns invalidated for zero-risk degenerate setup", () => {
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 100, target: 110 },
      candle(99, 111),
    );
    expect(r?.outcome).toBe("invalidated");
  });

  it("returns null when entry/stop/target/direction are missing", () => {
    expect(evaluateOutcome({ direction: null, entry: null, stop: null, target: null }, candle(0, 100))).toBeNull();
  });

  // ── Trailed-stop wins (Phase 2.5c — original-risk baseline) ──────────

  it("long: trailed-stop above entry exits as POSITIVE R against original risk", () => {
    // Entry 100, original SL 95 (risk = 5). Trail moved SL to 105 (5 above entry).
    // Candle wicks down to 104, hitting the trailed stop. With originalRisk=5,
    // realised R should be (105 - 100) / 5 = +1.0, NOT -1.
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 105, target: 130 },
      candle(104, 108),
      5,
    );
    expect(r?.outcome).toBe("sl_hit");
    expect(r?.exitPrice).toBe(105);
    expect(r?.realizedR).toBeCloseTo(1.0);
  });

  it("short: trailed-stop below entry exits as POSITIVE R against original risk", () => {
    // Entry 100, original SL 105 (risk = 5). Trail moved SL down to 95.
    // Candle wicks up to 96, hitting the trailed stop. realised R = (100 - 95)/5 = +1.
    const r = evaluateOutcome(
      { direction: "short", entry: 100, stop: 95, target: 70 },
      candle(92, 96),
      5,
    );
    expect(r?.outcome).toBe("sl_hit");
    expect(r?.exitPrice).toBe(95);
    expect(r?.realizedR).toBeCloseTo(1.0);
  });

  it("long: SL tightened toward entry but still below — fractional loss", () => {
    // Entry 100, original SL 90 (risk = 10). Trail tightened SL to 96 (still below entry).
    // Loss = (96 - 100)/10 = -0.4 R, NOT -1R.
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 96, target: 130 },
      candle(95, 99),
      10,
    );
    expect(r?.outcome).toBe("sl_hit");
    expect(r?.realizedR).toBeCloseTo(-0.4);
  });

  it("legacy: omitting originalRisk falls back to live-risk baseline (always -1 on SL hit)", () => {
    const r = evaluateOutcome(
      { direction: "long", entry: 100, stop: 95, target: 110 },
      candle(94, 102),
    );
    expect(r).toEqual({ outcome: "sl_hit", exitPrice: 95, realizedR: -1 });
  });
});

// ── detectOutcomes (wiring) ────────────────────────────────────────────

function installLineageSpy(): { calls: Array<{ setupId: number; eventKind: string; source: string; payload: Record<string, unknown> }> } {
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

describe("detectOutcomes", () => {
  const longRow: OpenSetupRow = {
    id: 42,
    symbol: "EUR/USD",
    direction: "long",
    entry: 100,
    stop: 95,
    target: 110,
    payload: { atlas: true, clientSetupId: "atlas-x" },
  };

  it("records outcome + closes setup on TP hit", async () => {
    const { calls } = installLineageSpy();
    const recordOutcome = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [longRow]),
      recordOutcome,
    });

    const out = await detectOutcomes({
      symbol: "EUR/USD",
      latestCandle: candle(99, 111),
      runId: "run-1",
      now: new Date("2026-05-01T12:00:00Z"),
    });
    await new Promise((r) => setImmediate(r));

    expect(out.closed).toEqual([{ setupId: 42, outcome: "tp_hit", exitPrice: 110, realizedR: 2 }]);
    expect(out.failed).toEqual([]);
    expect(recordOutcome).toHaveBeenCalledWith(42, expect.objectContaining({
      outcome: "tp_hit", exitPrice: 110, realizedR: 2,
    }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      setupId: 42,
      eventKind: "closed",
      source: "outcome_job",
      payload: { symbol: "EUR/USD", outcome: "tp_hit", exitPrice: 110, realizedR: 2, direction: "long" },
    });
  });

  it("skips rows whose candle does not touch a level", async () => {
    const recordOutcome = vi.fn(async () => {});
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [longRow]),
      recordOutcome,
    });

    const out = await detectOutcomes({
      symbol: "EUR/USD",
      latestCandle: candle(99, 105),
      runId: "run-2",
    });

    expect(out.scanned).toBe(1);
    expect(out.closed).toEqual([]);
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("returns empty result + does not throw when listTriggeredOpen fails", async () => {
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => { throw new Error("db down"); }),
      recordOutcome: vi.fn(async () => {}),
    });

    const out = await detectOutcomes({
      symbol: "EUR/USD",
      latestCandle: candle(99, 111),
      runId: "run-3",
    });

    expect(out).toEqual({ scanned: 0, closed: [], failed: [] });
  });

  it("isolates per-row failures (recordOutcome throws on one)", async () => {
    const second: OpenSetupRow = { ...longRow, id: 43 };
    let calls = 0;
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [longRow, second]),
      recordOutcome: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("write conflict");
      }),
    });
    installLineageSpy();

    const out = await detectOutcomes({
      symbol: "EUR/USD",
      latestCandle: candle(99, 111),
      runId: "run-4",
    });

    expect(out.scanned).toBe(2);
    expect(out.closed).toHaveLength(1);
    expect(out.closed[0]?.setupId).toBe(43);
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]?.setupId).toBe(42);
  });

  it("tiebreaker picks sl_hit when both TP and SL straddle the same candle", async () => {
    // candle(94,111) → open=102.5; |open-stop(95)|=7.5 == |open-target(110)|=7.5
    // distToStop <= distToTarget → sl_hit wins the tie
    const { calls } = installLineageSpy();
    _setOutcomeJobDeps({
      listTriggeredOpen: vi.fn(async () => [longRow]),
      recordOutcome: vi.fn(async () => {}),
    });

    const out = await detectOutcomes({
      symbol: "EUR/USD",
      latestCandle: candle(94, 111),
      runId: "run-5",
    });
    await new Promise((r) => setImmediate(r));

    expect(out.closed[0]?.outcome).toBe("sl_hit");
    expect(out.closed[0]?.realizedR).toBe(-1);
    expect(calls[0]?.payload.outcome).toBe("sl_hit");
  });
});
