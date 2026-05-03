import { describe, it, expect } from "vitest";
import {
  snapshotAccount,
  snapshotBreakers,
  collectEvidence,
} from "../src/worker/reasonerSnapshots.js";
import type { PipelineConfig, PipelineResult, PipelineState } from "../src/workflow/types.js";

// ── snapshotAccount ────────────────────────────────────────────────────

describe("worker/reasonerSnapshots — snapshotAccount", () => {
  it("projects PipelineConfig fields into AccountState", () => {
    const cfg = {
      accountBalance: 12_345,
      openPositions: [{}, {}],
      dailyPnLPercent: -0.7,
      weeklyPnLPercent: 1.2,
      recentTrades: [
        { outcome: "win" },
        { outcome: "loss" },
        { outcome: "loss" },
      ],
    } as unknown as PipelineConfig;

    const a = snapshotAccount(cfg);
    expect(a.equity).toBe(12_345);
    expect(a.balance).toBe(12_345);
    expect(a.openPositions).toBe(2);
    expect(a.dailyPnlPct).toBeCloseTo(-0.7);
    expect(a.weeklyPnlPct).toBeCloseTo(1.2);
    expect(a.consecutiveLosses).toBe(2);
  });

  it("falls back safely when fields are missing", () => {
    const a = snapshotAccount({} as unknown as PipelineConfig);
    expect(a.equity).toBe(0);
    expect(a.balance).toBe(0);
    expect(a.openPositions).toBe(0);
    expect(a.dailyPnlPct).toBe(0);
    expect(a.weeklyPnlPct).toBe(0);
    expect(a.consecutiveLosses).toBe(0);
  });

  it("counts only the trailing loss streak", () => {
    const cfg = {
      recentTrades: [
        { outcome: "loss" }, // not counted (broken by win)
        { outcome: "win" },
        { outcome: "loss" },
        { outcome: "L" },
      ],
    } as unknown as PipelineConfig;
    expect(snapshotAccount(cfg).consecutiveLosses).toBe(2);
  });
});

// ── snapshotBreakers ───────────────────────────────────────────────────

describe("worker/reasonerSnapshots — snapshotBreakers", () => {
  it("emits B1-B4 in canonical order", () => {
    const state = {} as unknown as PipelineState;
    const b = snapshotBreakers(state);
    expect(b.map((x) => x.id)).toEqual(["B1", "B2", "B3", "B4"]);
  });

  it("derives tripped from canTrade=false", () => {
    const state = {
      drawdownResult: { canTrade: false, reason: "daily loss exceeded" },
      consecutiveLossesResult: { canTrade: true },
      sessionResult: { canTrade: true },
      newsResult: { canTrade: false, reason: "NFP in 12 min" },
    } as unknown as PipelineState;
    const [b1, b2, b3, b4] = snapshotBreakers(state);
    expect(b1.tripped).toBe(true);
    expect(b1.reason).toBe("daily loss exceeded");
    expect(b2.tripped).toBe(false);
    expect(b3.tripped).toBe(false);
    expect(b4.tripped).toBe(true);
    expect(b4.reason).toBe("NFP in 12 min");
  });

  it("falls back to legacy ok-flags when canTrade is missing", () => {
    const state = {
      drawdownOk: false,
      consecutiveLossesOk: true,
      inSession: true,
      noNews: false,
    } as unknown as PipelineState;
    const [b1, , , b4] = snapshotBreakers(state);
    expect(b1.tripped).toBe(true);
    expect(b4.tripped).toBe(true);
  });

  it("synthesises a B2 reason from recommendation when missing", () => {
    const state = {
      consecutiveLossesResult: { canTrade: false, recommendation: "stop_for_day" },
    } as unknown as PipelineState;
    const [, b2] = snapshotBreakers(state);
    expect(b2.tripped).toBe(true);
    expect(b2.reason).toContain("stop_for_day");
  });
});

// ── collectEvidence ────────────────────────────────────────────────────

function fixtureResult(): PipelineResult {
  return {
    runId: "run-1",
    symbol: "EURUSD",
    timeframe: "M5",
    startTime: "2025-01-01T00:00:00Z",
    endTime: "2025-01-01T00:00:01Z",
    finalVerdict: "TRADE",
    abortedAt: null,
    abortReason: null,
    state: {
      trend: { direction: "up", maturity: "early", strength: 7, structure: "HH-HL" },
      htfBias: { combined: "bullish", bias4h: "bullish", bias1h: "bullish" },
      bos: [
        { direction: "up", level: 1.0900, id: "good-id" },
        { direction: "up", level: 1.0910 },
      ],
      choch: [],
      allZones: [
        { type: "demand", level: 1.0850, strength: 9 },
        { type: "demand", level: 1.0840, strength: 5 },
        { type: "supply", level: 1.0950, strength: 8 },
      ],
      fvgs: [{ direction: "up", bottom: 1.0860, top: 1.0870 }],
      liquidityPools: [{ type: "BSL", level: 1.0950 }],
      liquiditySweeps: [{ type: "below", level: 1.0840 }],
      bestEntrySignal: { type: "engulfing", direction: "up", price: 1.0865 },
      confluence: { confluenceCount: 5, factors: ["zone", "fvg", "trend", "session", "rsi"] },
      atr: 0.0012,
      rsiCurrent: 58,
      rsiDivergence: { detected: true, type: "bullish" },
      slPlacement: { aggressive: { stopLoss: 1.0855 } },
      tpTargets: { tp1: 1.0900 },
      riskReward: { rr: 2.5 },
      positionSize: { lots: 0.05 },
      spreadResult: { currentSpread: 1.2, averageSpread: 1.0, canTrade: true },
      setupScore: { score: 8.2, grade: "A" },
      preEntryChecklist: { passed: 12, total: 14 },
      proposedDirection: "long",
      tradeClass: "engulfing_at_demand",
    } as unknown as PipelineState,
    summary: {
      setupScore: 8.2,
      riskRewardRatio: 2.5,
      narrative: "deterministic narrative",
      entry: 1.0865,
      stopLoss: 1.0855,
      takeProfit1: 1.0900,
    },
  } as unknown as PipelineResult;
}

describe("worker/reasonerSnapshots — collectEvidence", () => {
  it("starts with a pipeline verdict ref", () => {
    const refs = collectEvidence(fixtureResult());
    expect(refs[0]).toMatchObject({ kind: "pipeline", id: "verdict" });
    expect(refs[0].summary).toContain("TRADE");
  });

  it("emits trend + htf refs", () => {
    const refs = collectEvidence(fixtureResult());
    expect(refs.find((r) => r.kind === "trend" && r.id === "M5")).toBeTruthy();
    expect(refs.find((r) => r.kind === "trend" && r.id === "htf")).toBeTruthy();
  });

  it("ranks zones by strength and caps at 8", () => {
    const result = fixtureResult();
    const zones = Array.from({ length: 12 }, (_, i) => ({
      type: "demand",
      level: 1 + i / 1000,
      strength: i,
    }));
    (result.state as unknown as Record<string, unknown>).allZones = zones;
    const refs = collectEvidence(result);
    const zoneRefs = refs.filter((r) => r.kind === "zone");
    expect(zoneRefs.length).toBe(8);
    // Top zone summary should mention strength 11 (highest)
    expect(zoneRefs[0].summary).toContain("str 11");
  });

  it("uses upstream id when it matches the schema regex, else a stable fallback", () => {
    const refs = collectEvidence(fixtureResult());
    const bos = refs.filter((r) => r.kind === "bos");
    expect(bos[0].id).toBe("good-id");      // valid id passed through
    expect(bos[1].id).toBe("b_2");          // synthesised positional id
  });

  it("emits FVG / pool / sweep refs with correct kinds", () => {
    const refs = collectEvidence(fixtureResult());
    expect(refs.find((r) => r.kind === "fvg")).toBeTruthy();
    expect(refs.find((r) => r.kind === "pool")).toBeTruthy();
    expect(refs.find((r) => r.kind === "sweep")).toBeTruthy();
  });

  it("emits momentum refs for ATR, RSI, divergence", () => {
    const refs = collectEvidence(fixtureResult());
    const m = refs.filter((r) => r.kind === "momentum").map((r) => r.id);
    expect(m).toEqual(expect.arrayContaining(["atr", "rsi", "rsi_divergence"]));
  });

  it("emits risk + gate refs", () => {
    const refs = collectEvidence(fixtureResult());
    expect(refs.find((r) => r.kind === "risk" && r.id === "slPlacement")).toBeTruthy();
    expect(refs.find((r) => r.kind === "risk" && r.id === "riskReward")).toBeTruthy();
    expect(refs.find((r) => r.kind === "risk" && r.id === "spread")).toBeTruthy();
    expect(refs.find((r) => r.kind === "gate" && r.id === "K3.scoring")).toBeTruthy();
    expect(refs.find((r) => r.kind === "gate" && r.id === "K3.checklist")).toBeTruthy();
  });

  it("every emitted id satisfies the envelope's evidenceRef regex", () => {
    const refs = collectEvidence(fixtureResult());
    const re = /^[A-Za-z0-9_.-]+$/;
    for (const r of refs) {
      expect(r.id, `bad id: ${r.id}`).toMatch(re);
    }
  });

  it("survives an almost-empty pipeline result", () => {
    const minimal = {
      runId: "r", symbol: "X", timeframe: "M5",
      startTime: "", endTime: "",
      finalVerdict: "ABORTED", abortedAt: "step1", abortReason: "no data",
      state: {} as unknown as PipelineState,
      summary: {},
    } as unknown as PipelineResult;
    const refs = collectEvidence(minimal);
    expect(refs[0].id).toBe("verdict");
    expect(refs.find((r) => r.id === "abortReason")).toBeTruthy();
  });
});
