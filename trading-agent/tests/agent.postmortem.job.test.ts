/**
 * Phase 2.5b — Tests for the post-mortem LLM worker.
 *
 * All deps mocked via _setPostmortemDeps + _setLineageDeps so no DB or
 * network is touched. Asserts:
 *   - Disabled flag short-circuits.
 *   - Empty queue returns zero scans cleanly.
 *   - Happy path inserts row + emits lineage with right payload + flips
 *     daily-cost bucket.
 *   - Schema-rejected response is NOT inserted (skipped, not failed).
 *   - Non-JSON response is skipped (not failed).
 *   - Daily cap mid-batch breaks the loop early (remaining → skipped).
 *   - listCandidates throw → empty result, no spend.
 *   - Per-setup error isolation.
 *   - insertPostmortem returns false (race / already done) → no lineage emit.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  runPostmortemBatch,
  buildPostmortemPrompt,
  _setPostmortemDeps,
  _resetPostmortemBucket,
  POSTMORTEM_PROMPT_VERSION,
  type PostmortemDeps,
} from "../src/agent/postmortem/postmortemJob.js";
import {
  _setLineageDeps,
  type LineageDeps,
} from "../src/db/setupLineage.js";
import { _resetConfig } from "../src/config/env.js";
import type { ClosedSetupRow, SetupLineageRow } from "../src/db/queries.js";
import type { LlmProvider } from "../src/critic/enricher/llm.js";

afterEach(() => {
  _setPostmortemDeps(null);
  _setLineageDeps(null);
  _resetPostmortemBucket();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // loadConfig() requires these for Schema.parse(); the per-test env stubs
  // (e.g. LLM_POSTMORTEM_ENABLED=false) layer on top.
  process.env.TWELVEDATA_API_KEY = "demo";
  _resetConfig();
});

// ── Helpers ────────────────────────────────────────────────────────────

const closedSetup = (overrides: Partial<ClosedSetupRow> = {}): ClosedSetupRow => ({
  id: 100,
  symbol: "EUR/USD",
  ts: "2026-05-01T10:00:00.000Z",
  direction: "long",
  entry: 1.10,
  stop: 1.095,
  target: 1.115,
  rr: 3,
  outcome: "tp_hit",
  exit_price: 1.115,
  exit_ts: "2026-05-01T11:00:00.000Z",
  realized_r: 3,
  payload: { atlas: true, clientSetupId: "atlas-x" },
  ...overrides,
});

const validEnvelopeJson = JSON.stringify({
  outcome: "tp_hit",
  realizedR: 3,
  holdMinutes: 60,
  mfe: 3.2,
  mae: -0.4,
  mistakes: [],
  contextGaps: [],
  promptIssues: [],
  toolGaps: [],
  schemaGaps: [],
  whatWentRight: [{ note: "patient entry near reclaim" }],
  counterfactual: null,
  confidence: 0.8,
});

function installLineageSpy(): { calls: Array<{ setupId: number; eventKind: string; source: string; payload: Record<string, unknown> }> } {
  const calls: Array<{ setupId: number; eventKind: string; source: string; payload: Record<string, unknown> }> = [];
  const deps: LineageDeps = {
    appendRow: vi.fn(async (row) => {
      calls.push({ setupId: row.setupId, eventKind: row.eventKind, source: row.source, payload: row.payload });
      return { id: 1, version: 5 };
    }),
    publish: vi.fn(async () => {}),
  };
  _setLineageDeps(deps);
  return { calls };
}

interface BuildDepsOpts {
  candidates?: ClosedSetupRow[];
  lineage?: SetupLineageRow[];
  llmText?: string;
  llmCost?: number;
  insertReturns?: boolean;
  insertThrows?: Error;
  spentUsdToday?: number;
  capUsd?: number;
  listThrows?: Error;
  llmThrows?: Error;
  /** I-C (2026-06-03 trigger-anchored MFE/MAE): inject a candle stream
   *  for the post-mortem deterministic compute path. Tests assert which
   *  window (trigger vs arm) was used by inspecting the symbol+start
   *  arguments via the spy. */
  fetchCandlesBetween?: PostmortemDeps["fetchCandlesBetween"];
}

function buildDeps(opts: BuildDepsOpts = {}): { deps: PostmortemDeps; insertSpy: ReturnType<typeof vi.fn>; recordSpend: ReturnType<typeof vi.fn> } {
  let spent = opts.spentUsdToday ?? 0;
  const today = "2026-05-02";
  const recordSpend = vi.fn((_t: string, add: number) => { spent += add; });
  const insertSpy = vi.fn(async () => {
    if (opts.insertThrows) throw opts.insertThrows;
    return opts.insertReturns ?? true;
  });
  const llm: LlmProvider = {
    name: "test-llm",
    modelId: "gemini-2.5-flash",
    complete: vi.fn(async () => {
      if (opts.llmThrows) throw opts.llmThrows;
      return { text: opts.llmText ?? validEnvelopeJson, usdCost: opts.llmCost ?? 0.001 };
    }),
  };
  const deps: PostmortemDeps = {
    listCandidates: vi.fn(async () => {
      if (opts.listThrows) throw opts.listThrows;
      return opts.candidates ?? [];
    }),
    loadLineage: vi.fn(async () => opts.lineage ?? []),
    insertPostmortem: insertSpy as unknown as PostmortemDeps["insertPostmortem"],
    llm,
    budget: () => ({ spentUsdToday: spent, capUsd: opts.capUsd ?? 5, today }),
    recordSpend,
    now: () => new Date("2026-05-02T12:00:00Z"),
    fetchCandlesBetween: opts.fetchCandlesBetween,
  };
  return { deps, insertSpy, recordSpend };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe("buildPostmortemPrompt", () => {
  it("includes setup id, outcome, and lineage", () => {
    const prompt = buildPostmortemPrompt({
      setup: closedSetup(),
      lineage: [
        { id: 1, version: 1, event_kind: "created", at: "2026-05-01T10:00:00Z", run_id: "r1", source: "llm_agent", payload_json: { foo: "bar" } },
      ],
    });
    expect(prompt).toContain("PostMortemEnvelope");
    expect(prompt).toContain("\"id\":100");
    expect(prompt).toContain("\"outcome\":\"tp_hit\"");
    expect(prompt).toContain("\"kind\":\"created\"");
    // closed-vocab enums embedded inline
    expect(prompt).toContain("premature_entry");
    expect(prompt).toContain("daily_vwap_not_in_bundle");
  });
});

describe("runPostmortemBatch", () => {
  it("short-circuits when LLM_POSTMORTEM_ENABLED=false", async () => {
    vi.stubEnv("LLM_POSTMORTEM_ENABLED", "false");
    // Reload config: deps not even consulted because flag is checked first.
    const { deps } = buildDeps({ candidates: [closedSetup()] });
    _setPostmortemDeps(deps);
    const r = await runPostmortemBatch({});
    expect(r).toEqual({ scanned: 0, written: 0, skipped: [], failed: [], spentUsd: 0 });
  });

  it("returns clean zero result when queue is empty", async () => {
    const { deps } = buildDeps({ candidates: [] });
    _setPostmortemDeps(deps);
    const r = await runPostmortemBatch({ limit: 5 });
    expect(r).toEqual({ scanned: 0, written: 0, skipped: [], failed: [], spentUsd: 0 });
  });

  it("happy path: inserts row + emits lineage + records spend", async () => {
    const { calls } = installLineageSpy();
    const { deps, insertSpy, recordSpend } = buildDeps({
      candidates: [closedSetup({ id: 7 })],
      llmCost: 0.0023,
    });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    await new Promise((res) => setImmediate(res));

    expect(r.scanned).toBe(1);
    expect(r.written).toBe(1);
    expect(r.spentUsd).toBeCloseTo(0.0023);
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({
      setup_id: 7,
      outcome: "tp_hit",
      confidence: 0.8,
      prompt_version: POSTMORTEM_PROMPT_VERSION,
    }));
    expect(recordSpend).toHaveBeenCalledWith("2026-05-02", 0.0023);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      setupId: 7,
      eventKind: "post_mortem",
      source: "post_mortem_job",
      payload: { symbol: "EUR/USD", outcome: "tp_hit", confidence: 0.8 },
    });
  });

  it("skips (not fails) when model returns invalid JSON", async () => {
    installLineageSpy();
    const { deps, insertSpy } = buildDeps({
      candidates: [closedSetup({ id: 8 })],
      llmText: "Sure! Here is your postmortem: not actually JSON.",
    });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.scanned).toBe(1);
    expect(r.written).toBe(0);
    expect(r.skipped).toEqual([{ setupId: 8, reason: "invalid_json" }]);
    expect(r.failed).toEqual([]);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it("skips when JSON parses but schema rejects (unknown class)", async () => {
    installLineageSpy();
    const bad = JSON.stringify({
      outcome: "tp_hit",
      confidence: 0.5,
      mistakes: [{ class: "totally_invented", note: "x" }],
    });
    const { deps, insertSpy } = buildDeps({ candidates: [closedSetup({ id: 9 })], llmText: bad });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.skipped).toEqual([{ setupId: 9, reason: "schema_rejected" }]);
    expect(r.failed).toEqual([]);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it("strips ```json fences before parsing", async () => {
    installLineageSpy();
    const fenced = "```json\n" + validEnvelopeJson + "\n```";
    const { deps, insertSpy } = buildDeps({ candidates: [closedSetup({ id: 11 })], llmText: fenced });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.written).toBe(1);
    expect(insertSpy).toHaveBeenCalledTimes(1);
  });

  it("daily cap pre-batch returns empty result without listing", async () => {
    const { deps } = buildDeps({
      candidates: [closedSetup()],
      spentUsdToday: 5,
      capUsd: 5,
    });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.scanned).toBe(0);
    expect(r.written).toBe(0);
    expect(deps.listCandidates).not.toHaveBeenCalled();
  });

  it("daily cap mid-batch breaks loop and marks remaining skipped", async () => {
    installLineageSpy();
    const { deps } = buildDeps({
      candidates: [closedSetup({ id: 1 }), closedSetup({ id: 2 }), closedSetup({ id: 3 })],
      llmCost: 1,                  // first call fills the cap
      capUsd: 1,
    });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.scanned).toBe(3);
    expect(r.written).toBe(1);
    expect(r.skipped).toEqual([{ setupId: 2, reason: "daily_cap_reached" }]);
  });

  it("returns empty result when listCandidates throws", async () => {
    const { deps } = buildDeps({ listThrows: new Error("db down") });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r).toEqual({ scanned: 0, written: 0, skipped: [], failed: [], spentUsd: 0 });
  });

  it("isolates per-setup errors (LLM throws on one row)", async () => {
    installLineageSpy();
    let calls = 0;
    const llm: LlmProvider = {
      name: "x", modelId: "y",
      complete: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("network down");
        return { text: validEnvelopeJson, usdCost: 0.001 };
      }),
    };
    const { deps } = buildDeps({ candidates: [closedSetup({ id: 1 }), closedSetup({ id: 2 })] });
    deps.llm = llm;
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    expect(r.scanned).toBe(2);
    expect(r.written).toBe(1);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.setupId).toBe(1);
  });

  it("skips lineage append when insertPostmortem returns false (race)", async () => {
    const { calls } = installLineageSpy();
    const { deps } = buildDeps({
      candidates: [closedSetup({ id: 22 })],
      insertReturns: false,
    });
    _setPostmortemDeps(deps);

    const r = await runPostmortemBatch({});
    await new Promise((res) => setImmediate(res));

    expect(r.written).toBe(0);
    expect(r.skipped).toEqual([{ setupId: 22, reason: "already_present" }]);
    expect(calls).toHaveLength(0);
  });

  // ── I-C (2026-06-03 last-30 forensic, F12/F18) ──
  // The post-mortem MFE/MAE/hold-minutes window must anchor to the
  // *trigger* time when the setup actually filled. Pre-fix, scanning
  // started at setup.ts (arm time), capturing favourable excursion the
  // trade never had after entry — e.g. #595 reported mfe=7.42R while
  // the live trade peaked at +1.1R. The lineage payload must record
  // which window was used so the critic / dashboards can filter
  // pre-fix postmortems out of analysis.
  describe("trigger-anchored MFE/MAE windowing (I-C)", () => {
    it("uses payload.triggeredAt as window start when present + sensible", async () => {
      const { calls } = installLineageSpy();
      const fetchSpy = vi.fn<NonNullable<PostmortemDeps["fetchCandlesBetween"]>>(async () => [
        { high: 1.105, low: 1.099 },
        { high: 1.108, low: 1.102 },
      ]);
      const setup = closedSetup({
        id: 911,
        ts: "2026-05-01T09:00:00.000Z",        // armed
        exit_ts: "2026-05-01T11:30:00.000Z",   // closed
        payload: { triggeredAt: "2026-05-01T10:00:00.000Z" },
      });
      const { deps } = buildDeps({ candidates: [setup], fetchCandlesBetween: fetchSpy });
      _setPostmortemDeps(deps);

      const r = await runPostmortemBatch({});
      await new Promise((res) => setImmediate(res));

      expect(r.written).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, startArg, endArg] = fetchSpy.mock.calls[0]!;
      expect((startArg as Date).toISOString()).toBe("2026-05-01T10:00:00.000Z");
      expect((endArg as Date).toISOString()).toBe("2026-05-01T11:30:00.000Z");

      expect(calls).toHaveLength(1);
      expect(calls[0]?.payload).toMatchObject({
        mfe_mae_window: "from_trigger",
        mfe_mae_source: "computed",
        hold_minutes_source: "computed",
      });
    });

    it("falls back to arm time when triggeredAt is missing (never filled)", async () => {
      const { calls } = installLineageSpy();
      const fetchSpy = vi.fn<NonNullable<PostmortemDeps["fetchCandlesBetween"]>>(async () => [{ high: 1.105, low: 1.099 }]);
      const setup = closedSetup({
        id: 912,
        ts: "2026-05-01T09:00:00.000Z",
        exit_ts: "2026-05-01T11:30:00.000Z",
        payload: { atlas: true },              // no triggeredAt
      });
      const { deps } = buildDeps({ candidates: [setup], fetchCandlesBetween: fetchSpy });
      _setPostmortemDeps(deps);

      await runPostmortemBatch({});
      await new Promise((res) => setImmediate(res));

      const [, startArg] = fetchSpy.mock.calls[0]!;
      expect((startArg as Date).toISOString()).toBe("2026-05-01T09:00:00.000Z");
      expect(calls[0]?.payload).toMatchObject({ mfe_mae_window: "from_arm" });
    });

    it("falls back to arm time when triggeredAt is out-of-bounds (sanity)", async () => {
      // triggeredAt earlier than arm shouldn't happen but if it does we
      // refuse to trust it and stay arm-anchored — defensive guard.
      const { calls } = installLineageSpy();
      const fetchSpy = vi.fn<NonNullable<PostmortemDeps["fetchCandlesBetween"]>>(async () => [{ high: 1.105, low: 1.099 }]);
      const setup = closedSetup({
        id: 913,
        ts: "2026-05-01T10:00:00.000Z",
        exit_ts: "2026-05-01T11:00:00.000Z",
        payload: { triggeredAt: "2026-05-01T08:00:00.000Z" }, // before arm
      });
      const { deps } = buildDeps({ candidates: [setup], fetchCandlesBetween: fetchSpy });
      _setPostmortemDeps(deps);

      await runPostmortemBatch({});
      await new Promise((res) => setImmediate(res));

      const [, startArg] = fetchSpy.mock.calls[0]!;
      expect((startArg as Date).toISOString()).toBe("2026-05-01T10:00:00.000Z");
      expect(calls[0]?.payload).toMatchObject({ mfe_mae_window: "from_arm" });
    });

    it("computes hold_minutes deterministically from window, overrides LLM", async () => {
      // LLM envelope claims holdMinutes=60, but the real window is
      // 90 minutes (10:00 → 11:30). Computed value must win and be
      // tagged hold_minutes_source=computed.
      const { deps, insertSpy } = buildDeps({
        candidates: [closedSetup({
          id: 914,
          ts: "2026-05-01T09:00:00.000Z",
          exit_ts: "2026-05-01T11:30:00.000Z",
          payload: { triggeredAt: "2026-05-01T10:00:00.000Z" },
        })],
        fetchCandlesBetween: async () => [{ high: 1.105, low: 1.099 }],
      });
      installLineageSpy();
      _setPostmortemDeps(deps);

      await runPostmortemBatch({});
      await new Promise((res) => setImmediate(res));

      expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({
        setup_id: 914,
        hold_minutes: 90,    // computed from trigger→exit, NOT the LLM's 60
      }));
    });

    it("leaves LLM mfe/mae/hold values when fetchCandlesBetween is not wired", async () => {
      // No candle source → no compute path → lineage carries source=llm
      // and window=unknown. Guards against false-positive "computed"
      // labels in environments where the deterministic feed is offline.
      const { calls } = installLineageSpy();
      const { deps, insertSpy } = buildDeps({
        candidates: [closedSetup({ id: 915 })],
        // fetchCandlesBetween intentionally omitted
      });
      _setPostmortemDeps(deps);

      await runPostmortemBatch({});
      await new Promise((res) => setImmediate(res));

      expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({
        mfe: 3.2, mae: -0.4, hold_minutes: 60,    // straight from validEnvelopeJson
      }));
      expect(calls[0]?.payload).toMatchObject({
        mfe_mae_window: "unknown",
        mfe_mae_source: "llm",
        hold_minutes_source: "llm",
      });
    });
  });
});
