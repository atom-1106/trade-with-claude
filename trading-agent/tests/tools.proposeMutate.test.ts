/**
 * Tests for the M8_ProposeSetup / M9_MutateSetup MCP tool handlers
 * (Phase 0 / Stage 0.3, 2026-05-17). The handlers wrap `runGateChain`
 * (pure, covered by worker.gateChain.test.ts) with insertSetup, publish,
 * and appendSetupLineage side effects. These tests inject mock deps so
 * neither Postgres nor Redis is touched.
 *
 * Coverage:
 *  - proposeSetup happy path (accept + publish + lineage)
 *  - proposeSetup rejections (duplicate, rr_below_threshold, lockout)
 *  - proposeSetup insert_failed path
 *  - proposeSetup invalid_input guard
 *  - mutateSetup cancel happy path
 *  - mutateSetup update happy path
 *  - mutateSetup setup_not_mutable (closed/cancelled status)
 *  - mutateSetup setup_not_found
 *  - mutateSetup invalid_input guards
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  proposeSetup,
  mutateSetup,
  _setProposeMutateDeps,
} from "../src/tools/setup/proposeMutate.js";
import type {
  ActiveWatchlistSetupRow,
  SetupSummary,
} from "../src/db/queries.js";

// Hermetic gate-shape (2026-06-05): proposeSetup/mutateSetup read
// `readToolGateShape` DIRECTLY (it is not an injectable dep), and
// `getRedis()` connects to the REAL Redis. On a machine where the live
// worker — or a prior tick test in the same fork — has populated the
// `tool_gate_shape:<symbol>` key, that ambient spot/atr would feed the P7
// entry-distance gate and flip these tool-wiring tests to `entry_too_far`.
// Force it null so the unit tests stay deterministic regardless of ambient
// Redis; gate-shape integration is covered by the worker/gateChain suites.
vi.mock("../src/worker/gateShapeContext.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/worker/gateShapeContext.js")>();
  return { ...actual, readToolGateShape: async () => null };
});

function baseProposeArgs(over: Partial<Parameters<typeof proposeSetup>[0]> = {}) {
  return {
    symbol: "EUR/USD",
    direction: "long" as const,
    entry: 1.1050,
    stopLoss: 1.1000,
    takeProfit: 1.1150,
    riskRewardR: 2,
    rationale: "4H demand reclaim after liquidity sweep below LOD; OB tap at 1.1050 with 4R to HOD.",
    // I-D (2026-06-03 forensic): proposeSetup now requires ≥1 evidence id.
    evidenceIds: ["z_demand_4h", "lp_lod_sweep"],
    // 2026-06-06 two-sided evidence gate (REQUIRE_CONTRA_EVIDENCE default on).
    contradictingEvidence: "Unswept sellside lp_2 ~15p below entry could magnet price through the stop; outweighed by 4h demand reclaim + sweep + bullish MSS.",
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...over,
  };
}

function emptyActive(): ActiveWatchlistSetupRow[] { return []; }

function withMockedDeps(over: Parameters<typeof _setProposeMutateDeps>[0] = {}) {
  const insertSetup = vi.fn().mockResolvedValue(101);
  const publish = vi.fn().mockResolvedValue(undefined);
  const appendSetupLineage = vi.fn().mockResolvedValue({ id: 1, version: 1 });
  const listActiveAtlasWatchlist = vi.fn().mockResolvedValue(emptyActive());
  const getSetupSummary = vi.fn().mockResolvedValue(null);
  const updateSetupColumns = vi.fn().mockResolvedValue(undefined);
  const loadConfig = vi.fn().mockReturnValue({
    MIN_RR: 1.5,
    BLOCK_HTF_AMBIGUOUS: true,
    BLOCK_TREND_MATURITY_LATE_LONGS: true,
  });
  const now = () => new Date("2026-05-17T14:00:00Z"); // 14:00 UTC — no lockout window.
  _setProposeMutateDeps({
    insertSetup,
    publish,
    appendSetupLineage,
    listActiveAtlasWatchlist,
    getSetupSummary,
    updateSetupColumns,
    loadConfig,
    now,
    ...over,
  });
  return { insertSetup, publish, appendSetupLineage, listActiveAtlasWatchlist, getSetupSummary, updateSetupColumns, loadConfig };
}

afterEach(() => {
  _setProposeMutateDeps(null);
});

// I6 (2026-05-30 forensic): the L1 dead-session check is now default-on
// in proposeSetup (was GATE_STRICT_V1-flagged). These tool-level tests
// inject mock deps but don't stub `checkSessionFilter`, so the test
// clock (14:00 UTC) can be classified `dead` for some symbols. Disable
// the gate for unit tests that focus on tool wiring; dedicated tests
// for the L1 gate live alongside the M2 strict-flag tests.
const _prevDisableDeadSession = process.env.GATE_DISABLE_DEAD_SESSION;
beforeEach(() => {
  process.env.GATE_DISABLE_DEAD_SESSION = "true";
});
afterEach(() => {
  if (_prevDisableDeadSession === undefined) {
    delete process.env.GATE_DISABLE_DEAD_SESSION;
  } else {
    process.env.GATE_DISABLE_DEAD_SESSION = _prevDisableDeadSession;
  }
});

describe("proposeSetup", () => {
  it("accepts a clean proposal and emits insert + publish + lineage", async () => {
    const m = withMockedDeps();
    const r = await proposeSetup(baseProposeArgs());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.setupId).toBe(101);
    expect(r.clientSetupId).toMatch(/^tool-EURUSD-/);
    expect(r.appliedAdjustments).toBeUndefined();
    expect(r.context).toMatchObject({
      symbol: "EUR/USD",
      direction: "long",
      rr: 2,
    });
    expect(m.insertSetup).toHaveBeenCalledTimes(1);
    expect(m.publish).toHaveBeenCalledTimes(1);
    expect(m.appendSetupLineage).toHaveBeenCalledTimes(1);
    const lineageCall = m.appendSetupLineage.mock.calls[0]![0];
    expect(lineageCall.eventKind).toBe("created");
    expect(lineageCall.source).toBe("llm_agent_tool");
  });

  it("rejects on duplicate same-direction setup (terminal)", async () => {
    const active: ActiveWatchlistSetupRow[] = [{
      id: 7, symbol: "EUR/USD", ts: new Date().toISOString(),
      status: "armed", direction: "long",
      entry: 1.10, stop: 1.09, target: 1.12, rr: 2, payload: null,
    }];
    const m = withMockedDeps({
      listActiveAtlasWatchlist: vi.fn().mockResolvedValue(active),
    });
    const r = await proposeSetup(baseProposeArgs());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("duplicate_same_direction");
    expect(r.terminal).toBe(true);
    expect(r.suggestion).toContain("M9_MutateSetup");
    expect(m.insertSetup).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
  });

  it("rejects on rr_below_threshold (non-terminal, allows revision)", async () => {
    withMockedDeps();
    const r = await proposeSetup(baseProposeArgs({
      // Stop ~1.10 entry ~1.105 → risk 0.005; tp 1.107 → reward 0.002; rr 0.4.
      entry: 1.105, stopLoss: 1.100, takeProfit: 1.107, riskRewardR: 0.4,
    }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("rr_below_threshold");
    expect(r.terminal).toBe(false);
    expect(r.suggestion).toBeDefined();
  });

  it("rejects on session_open_lockout (terminal, no insert)", async () => {
    const m = withMockedDeps({
      now: () => new Date("2026-05-19T07:00:30Z"), // ~30s past London open.
    });
    const r = await proposeSetup(baseProposeArgs());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("session_open_lockout");
    expect(r.terminal).toBe(true);
    expect(m.insertSetup).not.toHaveBeenCalled();
  });

  it("returns insert_failed when DB insert throws", async () => {
    const m = withMockedDeps({
      insertSetup: vi.fn().mockRejectedValue(new Error("pg connection lost")),
    });
    const r = await proposeSetup(baseProposeArgs());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("insert_failed");
    expect(r.terminal).toBe(false);
    expect(m.appendSetupLineage).not.toHaveBeenCalled();
  });

  it("rejects invalid input (negative entry)", async () => {
    withMockedDeps();
    const r = await proposeSetup(baseProposeArgs({ entry: -1 }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
    expect(r.terminal).toBe(true);
  });

  it("honours clientSetupId when provided", async () => {
    withMockedDeps();
    const r = await proposeSetup(baseProposeArgs({ clientSetupId: "atlas-xyz" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.clientSetupId).toBe("atlas-xyz");
  });

  // II-H (2026-06-03 last-30 forensic, F21/F22) ─────────────────────────
  describe("rationale structural validator", () => {
    it("rejects rationale below 20 chars (revisable)", async () => {
      withMockedDeps();
      const r = await proposeSetup(baseProposeArgs({ rationale: "test" }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_input");
      expect(r.terminal).toBe(false);
      expect(r.detail).toMatch(/rationale_too_thin/);
      expect(r.context).toMatchObject({ length: 4, minLength: 20 });
    });

    it("rejects rationale below 3 distinct word-tokens even when long enough", async () => {
      withMockedDeps();
      // 24 chars but only 1 distinct token after deduplication.
      const r = await proposeSetup(baseProposeArgs({ rationale: "test test test test test" }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_input");
      expect(r.detail).toMatch(/below_min_distinct_tokens/);
      expect(r.context).toMatchObject({ distinctTokens: 1 });
    });

    it("accepts a real rationale ≥20 chars and ≥3 distinct tokens", async () => {
      withMockedDeps();
      const r = await proposeSetup(baseProposeArgs({ rationale: "Long limit at OB low after sweep of LOD" }));
      expect(r.ok).toBe(true);
    });
  });

  // I-D (2026-06-03 last-30 forensic, F5) ──────────────────────────────
  describe("evidenceIds requirement", () => {
    it("rejects empty evidenceIds (revisable)", async () => {
      withMockedDeps();
      const r = await proposeSetup(baseProposeArgs({ evidenceIds: [] }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_input");
      expect(r.terminal).toBe(false);
      expect(r.detail).toMatch(/evidence_missing/);
    });

    it("rejects missing evidenceIds (revisable)", async () => {
      withMockedDeps();
      const args = baseProposeArgs();
      // Force the field undefined to simulate a non-Zod-validated call site.
      const argsNoEvidence = { ...args, evidenceIds: undefined as unknown as string[] };
      const r = await proposeSetup(argsNoEvidence);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_input");
      expect(r.detail).toMatch(/evidence_missing/);
    });

    it("accepts when at least one evidence id is provided", async () => {
      withMockedDeps();
      const r = await proposeSetup(baseProposeArgs({ evidenceIds: ["z_1"] }));
      expect(r.ok).toBe(true);
    });
  });

  // 2026-06-06 two-sided evidence (conviction) gate ─────────────────────
  describe("contradictingEvidence requirement", () => {
    const prev = process.env.REQUIRE_CONTRA_EVIDENCE;
    afterEach(() => {
      if (prev === undefined) delete process.env.REQUIRE_CONTRA_EVIDENCE;
      else process.env.REQUIRE_CONTRA_EVIDENCE = prev;
    });

    it("rejects (non-terminal) when contradictingEvidence is missing", async () => {
      withMockedDeps();
      const args = baseProposeArgs();
      delete (args as { contradictingEvidence?: string }).contradictingEvidence;
      const r = await proposeSetup(args);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_input");
      expect(r.terminal).toBe(false);
      expect(r.detail).toMatch(/contradicting_evidence_missing/);
    });

    it("rejects when contradictingEvidence is too thin (<3 tokens)", async () => {
      withMockedDeps();
      const r = await proposeSetup(baseProposeArgs({ contradictingEvidence: "none" }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.detail).toMatch(/contradicting_evidence_missing/);
    });

    it("passes the gate when REQUIRE_CONTRA_EVIDENCE=false", async () => {
      withMockedDeps();
      process.env.REQUIRE_CONTRA_EVIDENCE = "false";
      const args = baseProposeArgs();
      delete (args as { contradictingEvidence?: string }).contradictingEvidence;
      const r = await proposeSetup(args);
      expect(r.ok).toBe(true);
    });
  });
});

function summary(over: Partial<SetupSummary> = {}): SetupSummary {
  return {
    id: 42, symbol: "EUR/USD", status: "armed", direction: "long",
    entry: 1.10, stop: 1.09, target: 1.12, rr: 2,
    currentEntry: 1.10, currentStop: 1.09, currentTarget: 1.12, currentRR: 2,
    rationale: null, trigger: null,
    ...over,
  } as SetupSummary;
}

describe("mutateSetup", () => {
  it("cancels an armed setup (lineage + publish, ok:true)", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({ targetId: "42", action: "cancel", reason: "structure broken: M5 close beyond invalidation level" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.setupId).toBe(42);
    expect(r.context).toMatchObject({ action: "cancel", reason: "structure broken: M5 close beyond invalidation level" });
    expect(m.appendSetupLineage).toHaveBeenCalledTimes(1);
    expect(m.appendSetupLineage.mock.calls[0]![0].eventKind).toBe("cancelled");
    expect(m.publish).toHaveBeenCalledTimes(1);
  });

  it("updates an armed setup with a patch", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "tighten stop after BOS reclaim of 1.0850 swing",
      patch: { stopLoss: 1.095 },
      trailAnchorTf: "5m",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const li = m.appendSetupLineage.mock.calls[0]![0];
    expect(li.eventKind).toBe("updated");
    expect((li.payload as any).patch).toEqual({ stopLoss: 1.095 });
    expect((li.payload as any).trailAnchorTf).toBe("5m");
  });

  // Bug-fix 2026-05-18: M9 update must persist patched columns to the
  // `setups` table, not just the lineage row. Pre-fix, the agent could
  // widen its stop via M9 and the DB row would keep the original value;
  // setup #335 (EUR/USD short) demonstrated the silent drift in prod.
  it("writes patched stop + recomputed rr to setups columns", async () => {
    const m = withMockedDeps({
      // long entry=1.10, original stop=1.09 (risk 0.01), target=1.12 (reward 0.02), rr=2
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "tighten stop to BOS swing low after retest",
      patch: { stopLoss: 1.095 }, // tighten: risk 0.005 → rr = 0.02/0.005 = 4
    });
    expect(r.ok).toBe(true);
    expect(m.updateSetupColumns).toHaveBeenCalledTimes(1);
    const [, cols, payloadPatch] = m.updateSetupColumns.mock.calls[0]!;
    expect(cols).toMatchObject({ stop: 1.095, rr: 4 });
    expect(payloadPatch).toMatchObject({ stopLoss: 1.095, riskRewardR: 4, slLocked: false });
  });

  it("writes patched takeProfit + recomputed rr to setups columns", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "stretch target to HTF FVG after acceptance",
      patch: { takeProfit: 1.115 }, // reward 0.015, risk 0.01 → rr 1.5
    });
    expect(r.ok).toBe(true);
    const [, cols, payloadPatch] = m.updateSetupColumns.mock.calls[0]!;
    expect(cols).toMatchObject({ target: 1.115, rr: 1.5 });
    expect(payloadPatch).toMatchObject({ takeProfit: 1.115, riskRewardR: 1.5 });
  });

  it("BE-stamps payload when patched stop trails to entry", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "triggered_open" })),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "trail SL to breakeven after MFE 1R reached",
      patch: { stopLoss: 1.10 }, // exactly at entry
    });
    expect(r.ok).toBe(true);
    const [, cols, payloadPatch] = m.updateSetupColumns.mock.calls[0]!;
    expect(cols).toMatchObject({ stop: 1.10, rr: 0 });
    expect(payloadPatch).toMatchObject({
      stopLoss: 1.10,
      slLocked: true,
      riskRewardR: 0,
    });
    expect(typeof payloadPatch.beTrailedAt).toBe("string");
  });

  it("rejects SL widen on triggered_open (cannot increase live risk)", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "triggered_open" })),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "widen stop to clear OB low; original SL too tight",
      patch: { stopLoss: 1.085 }, // long: 1.085 < baseline 1.09 → widens risk
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
    expect(r.terminal).toBe(true);
    expect(r.detail).toMatch(/SL widen rejected/);
    // Reject path — no column write, no lineage, no publish.
    expect(m.updateSetupColumns).not.toHaveBeenCalled();
    expect(m.appendSetupLineage).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
  });

  it("allows SL widen on armed (not yet triggered) status", async () => {
    const m = withMockedDeps({
      // armed (not triggered_open) → widen is acceptable, no live risk yet.
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "armed" })),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "widen stop to clear swing high after 1m sweep",
      // long entry=1.10, original stop=1.09; widen to 1.085 → risk 0.015,
      // reward 0.02 → rr 1.33. Re-gate is skipped (patch lacks all four
      // entry/stop/target/rr; only stopLoss provided), so this is accepted
      // and the columns are updated.
      patch: { stopLoss: 1.085 },
    });
    expect(r.ok).toBe(true);
    expect(m.updateSetupColumns).toHaveBeenCalledTimes(1);
    const [, cols] = m.updateSetupColumns.mock.calls[0]!;
    expect(cols).toMatchObject({ stop: 1.085 });
    // Recomputed rr = 0.02 / 0.015 = 1.33
    expect(cols.rr).toBeCloseTo(1.33, 2);
  });

  // T19 (2026-05-22) — phantom BE-trail guard. Setup #432 (USD/JPY short
  // armed at 159.18, stop 159.33) was "trailed" to BE+ at 159.15 without
  // ever filling because liveStatus reported phantom +1.6R unrealizedR on
  // a pending order. The fix below rejects any SL patch on an armed row
  // that crosses entry.
  it("armed_sl_cross_entry: rejects long SL trail to/above entry on armed", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "armed" })),
      // summary: long entry=1.10, stop=1.09, target=1.12
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "trail to BE+ unrealizedR 1.6",
      patch: { stopLoss: 1.10 }, // at entry on a long → phantom BE
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
    expect(r.detail).toMatch(/armed_sl_cross_entry/);
    expect(m.updateSetupColumns).not.toHaveBeenCalled();
    expect(m.appendSetupLineage).not.toHaveBeenCalled();
  });

  it("armed_sl_cross_entry: rejects short SL trail to/below entry on armed (regression #432)", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(
        summary({ status: "armed", direction: "short", entry: 159.18, stop: 159.33, target: 158.82, rr: 2.4 }),
      ),
    });
    const r = await mutateSetup({
      targetId: "432",
      action: "update",
      reason: "Locking in MFE (mfeR 5.68 decayed to 4.8)",
      patch: { stopLoss: 159.13 }, // below entry on a short → would phantom-lock
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
    expect(r.detail).toMatch(/armed_sl_cross_entry/);
    expect(m.updateSetupColumns).not.toHaveBeenCalled();
  });

  it("falls through to lineage when column update throws", async () => {
    const updateSetupColumns = vi.fn().mockRejectedValue(new Error("pg connection lost"));
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
      updateSetupColumns,
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "tighten stop closer to BOS after acceptance",
      patch: { stopLoss: 1.095 },
    });
    // Tool still returns ok so the lineage audit trail is recorded; the
    // column write failure is logged via log.warn.
    expect(r.ok).toBe(true);
    expect(m.appendSetupLineage).toHaveBeenCalledTimes(1);
  });

  // Stage 0.4d: re-gating on update closes the silent-RR-drop hole.
  it("rejects update when patched riskRewardR falls below MIN_RR (re-gate)", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "widen stop after NFP volatility expansion",
      // baseline RR=2; patch drops it to 1.0 → below default test MIN_RR=1.5.
      patch: { riskRewardR: 1.0 },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("rr_below_threshold");
    expect(r.context).toMatchObject({
      targetId: 42,
      symbol: "EUR/USD",
      priorRr: 2,
    });
    // Patch must NOT be applied on reject.
    expect(m.appendSetupLineage).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
  });

  it("accepts update when patched values keep RR above MIN_RR (re-gate)", async () => {
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({
      targetId: "42",
      action: "update",
      reason: "stretch target to HTF range high after acceptance",
      // baseline RR=2; patch keeps RR=2.5 → above MIN_RR=1.5.
      patch: { takeProfit: 1.125, riskRewardR: 2.5 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(m.appendSetupLineage).toHaveBeenCalledTimes(1);
    expect(m.publish).toHaveBeenCalledTimes(1);
    const li = m.appendSetupLineage.mock.calls[0]![0];
    expect((li.payload as any).patch).toMatchObject({ takeProfit: 1.125, riskRewardR: 2.5 });
  });

  it("returns setup_not_mutable when status is closed (terminal)", async () => {
    withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "closed" })),
    });
    const r = await mutateSetup({ targetId: "42", action: "cancel", reason: "setup status closed; not mutable" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("setup_not_mutable");
    expect(r.terminal).toBe(true);
    expect(r.context).toMatchObject({ currentStatus: "closed" });
  });

  it("returns setup_not_found when summary is null", async () => {
    withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(null),
    });
    const r = await mutateSetup({ targetId: "999", action: "cancel", reason: "setup not found smoke test fixture" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("setup_not_found");
    expect(r.terminal).toBe(true);
  });

  it("rejects update with empty patch", async () => {
    withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary()),
    });
    const r = await mutateSetup({ targetId: "42", action: "update", reason: "missing patch payload smoke test" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
  });

  it("rejects non-numeric targetId", async () => {
    withMockedDeps();
    const r = await mutateSetup({ targetId: "not-a-number", action: "cancel", reason: "invalid targetId smoke test fixture" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("invalid_input");
  });

  // ── Stage 0.4f: early-cancel reconciliation on triggered_open ──────────
  it("triggered_open cancel with no SL/TP breach → records manual_close + closed event_kind + negative realized_r", async () => {
    // BTC short: entry 78100, stop 78260, target 77875, originalRisk 160.
    // Latest 1m close = 78212.12 (price moved against the short).
    // Expected realizedR = (78100 - 78212.12) / 160 = -0.7008.
    const triggeredAt = "2026-05-17T18:10:00.000Z";
    const candleAfter = (mins: number, low: number, high: number, close: number) => ({
      timestamp: new Date(new Date(triggeredAt).getTime() + mins * 60_000).toISOString(),
      open: close, high, low, close, volume: 0, index: 0,
    });
    const candles = [
      candleAfter(1, 78090, 78130, 78110),
      candleAfter(5, 78150, 78200, 78180),
      candleAfter(10, 78180, 78220, 78212.12),
    ];
    const recordEarlyCancelOutcome = vi.fn().mockResolvedValue(undefined);
    const getCandleTail = vi.fn().mockResolvedValue(candles);
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({
        symbol: "BTC/USD",
        status: "triggered_open",
        direction: "short",
        entry: 78100, stop: 78260, target: 77875, rr: 1.41,
        currentEntry: 78100, currentStop: 78260, currentTarget: 77875, currentRR: 1.41,
        triggeredAt,
      } as Partial<SetupSummary>)),
      recordEarlyCancelOutcome,
      getCandleTail,
    });
    const r = await mutateSetup({ targetId: "42", action: "cancel", reason: "structural premise invalidated" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(recordEarlyCancelOutcome).toHaveBeenCalledTimes(1);
    const ecArgs = recordEarlyCancelOutcome.mock.calls[0]!;
    expect(ecArgs[0]).toBe(42);
    expect(ecArgs[1].outcome).toBe("manual_close");
    expect(ecArgs[1].exitPrice).toBe(78212.12);
    expect(ecArgs[1].realizedR).toBeCloseTo(-0.7008, 3);
    // Schema invariant (migration 012): cancelled rows can't carry realized_r.
    // So a triggered_open bail-out must flip status via 'closed' lineage,
    // not 'cancelled'. Dashboard distinguishes via outcome=manual_close.
    expect(m.appendSetupLineage.mock.calls[0]![0].eventKind).toBe("closed");
    expect(r.context).toMatchObject({
      action: "cancel",
      priorStatus: "triggered_open",
      newStatus: "closed",
    });
    expect((r.context as { earlyCancelOutcome: { realizedR: number } }).earlyCancelOutcome.realizedR)
      .toBeCloseTo(-0.7008, 3);
  });

  it("triggered_open cancel when SL already breached → REJECTS with outcome_already_realized (terminal)", async () => {
    // Setup: BTC short, stop=78260. Candle at trigger+10m has high=78265 → SL hit.
    const triggeredAt = "2026-05-17T18:10:00.000Z";
    const candleAfter = (mins: number, low: number, high: number, close: number) => ({
      timestamp: new Date(new Date(triggeredAt).getTime() + mins * 60_000).toISOString(),
      open: close, high, low, close, volume: 0, index: 0,
    });
    const candles = [
      candleAfter(5, 78150, 78200, 78180),
      candleAfter(10, 78180, 78265, 78250), // SL grazed
      candleAfter(15, 78200, 78230, 78210),
    ];
    const recordEarlyCancelOutcome = vi.fn().mockResolvedValue(undefined);
    const getCandleTail = vi.fn().mockResolvedValue(candles);
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({
        symbol: "BTC/USD",
        status: "triggered_open",
        direction: "short",
        entry: 78100, stop: 78260, target: 77875, rr: 1.41,
        currentEntry: 78100, currentStop: 78260, currentTarget: 77875, currentRR: 1.41,
        triggeredAt,
      } as Partial<SetupSummary>)),
      recordEarlyCancelOutcome,
      getCandleTail,
    });
    const r = await mutateSetup({ targetId: "42", action: "cancel", reason: "agent change of mind" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("setup_not_mutable");
    expect(r.terminal).toBe(true);
    expect(r.detail).toMatch(/outcome_already_realized/);
    // No outcome stamp, no lineage row — outcome_job will close the row.
    expect(recordEarlyCancelOutcome).not.toHaveBeenCalled();
    expect(m.appendSetupLineage).not.toHaveBeenCalled();
  });

  it("armed cancel (no live exposure) still uses cancelled event_kind + skips reconciliation", async () => {
    const recordEarlyCancelOutcome = vi.fn().mockResolvedValue(undefined);
    const getCandleTail = vi.fn().mockResolvedValue([]);
    const m = withMockedDeps({
      getSetupSummary: vi.fn().mockResolvedValue(summary({ status: "armed" })),
      recordEarlyCancelOutcome,
      getCandleTail,
    });
    const r = await mutateSetup({ targetId: "42", action: "cancel", reason: "regime shifted to range; setup premise no longer valid" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(recordEarlyCancelOutcome).not.toHaveBeenCalled();
    expect(getCandleTail).not.toHaveBeenCalled();
    expect(m.appendSetupLineage.mock.calls[0]![0].eventKind).toBe("cancelled");
    expect(r.context).toMatchObject({ newStatus: "cancelled" });
  });
});
