import { describe, it, expect } from "vitest";
import {
  simulateSkipped,
  sweepScoreThreshold,
  buildSweepFinding,
} from "../src/critic/layers/counterfactual/paramSweep.js";
import type {
  WalEvent,
  WalTradeCompleted,
  WalTradeSkipped,
} from "../src/critic/wal/types.js";

function completed(over: Partial<WalTradeCompleted>): WalTradeCompleted {
  return {
    kind: "trade_completed", symbol: "EURUSD", setupId: "s",
    tradeId: `c-${Math.random()}`, direction: "long",
    entryPrice: 1.1, exitPrice: 1.101, outcome: "win",
    entryTime: "2025-01-01T00:00:00Z", exitTime: "2025-01-01T01:00:00Z",
    holdDurationMs: 3_600_000,
    maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0002,
    managementActions: [], setupType: "trend", score: 0.7, pnlPips: 10,
    eventId: `c-${Math.random()}`, ts: "2025-01-01T01:00:00Z", runId: "r",
    ...over,
  };
}

function skipped(over: Partial<WalTradeSkipped>): WalTradeSkipped {
  return {
    kind: "trade_skipped", symbol: "EURUSD", reason: "below_threshold",
    proposedDirection: "long", proposedEntry: 1.1, score: 0.45,
    snapshotPath: "/tmp/snap",
    nextCandles: [
      { ts: "2025-01-01T01:00:00Z", o: 1.1, h: 1.1012, l: 1.0995, c: 1.101 },
    ],
    eventId: `s-${Math.random()}`, ts: "2025-01-01T00:00:00Z", runId: "r",
    ...over,
  };
}

describe("critic/layers/counterfactual/paramSweep — simulateSkipped", () => {
  it("returns null when nextCandles missing", () => {
    expect(simulateSkipped(skipped({ nextCandles: undefined }), 10)).toBeNull();
  });

  it("returns null when proposedEntry missing", () => {
    expect(simulateSkipped(skipped({ proposedEntry: undefined }), 10)).toBeNull();
  });

  it("long hits TP → win", () => {
    const r = simulateSkipped(skipped({
      proposedDirection: "long", proposedEntry: 1.1,
      nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
    }), 10);
    expect(r?.outcome).toBe("win");
    expect(r?.pnlPips).toBe(10);
  });

  it("long hits SL before TP → loss", () => {
    const r = simulateSkipped(skipped({
      proposedDirection: "long", proposedEntry: 1.1,
      nextCandles: [{ ts: "t", o: 1.1, h: 1.1005, l: 1.0988, c: 1.0995 }],
    }), 10);
    expect(r?.outcome).toBe("loss");
    expect(r?.pnlPips).toBe(-10);
  });

  it("short: low crosses TP → win", () => {
    const r = simulateSkipped(skipped({
      proposedDirection: "short", proposedEntry: 1.1,
      nextCandles: [{ ts: "t", o: 1.1, h: 1.1003, l: 1.0985, c: 1.099 }],
    }), 10);
    expect(r?.outcome).toBe("win");
    expect(r?.pnlPips).toBe(10);
  });

  it("falls back to last close when neither TP/SL touches", () => {
    const r = simulateSkipped(skipped({
      proposedDirection: "long", proposedEntry: 1.1,
      nextCandles: [
        { ts: "t1", o: 1.1, h: 1.1005, l: 1.0996, c: 1.1002 },
        { ts: "t2", o: 1.1002, h: 1.1008, l: 1.1, c: 1.1003 },
      ],
    }), 10);
    expect(r?.outcome).toBe("win");
    expect(r?.pnlPips).toBeCloseTo(3, 3);
  });

  it("JPY pairs use 0.01 pip size (not 0.0001)", () => {
    // 150.00 USDJPY, TP at +10 pips = 150.10.
    const r = simulateSkipped(skipped({
      symbol: "USDJPY",
      proposedDirection: "long", proposedEntry: 150.0,
      nextCandles: [{ ts: "t", o: 150.0, h: 150.12, l: 149.95, c: 150.08 }],
    }), 10);
    expect(r?.outcome).toBe("win");
    expect(r?.pnlPips).toBe(10);
  });

  it("JPY fallback pnl uses 0.01 pip size", () => {
    // Close +0.05 from entry -> 5 pips (not 500).
    const r = simulateSkipped(skipped({
      symbol: "USDJPY",
      proposedDirection: "long", proposedEntry: 150.0,
      nextCandles: [{ ts: "t", o: 150.0, h: 150.03, l: 149.95, c: 150.05 }],
    }), 10);
    expect(r?.outcome).toBe("win");
    expect(r?.pnlPips).toBeCloseTo(5, 2);
  });
});

describe("critic/layers/counterfactual/paramSweep — sweepScoreThreshold", () => {
  it("returns candidate list covering range + current threshold", () => {
    const r = sweepScoreThreshold([], { min: 0.3, max: 0.5, step: 0.1, current: 0.42 });
    const thresholds = r.candidates.map((c) => c.threshold);
    expect(thresholds).toContain(0.42);
    expect(thresholds.some((t) => Math.abs(t - 0.3) < 1e-9)).toBe(true);
    expect(thresholds.every((t, i, a) => i === 0 || a[i - 1] <= t)).toBe(true);
  });

  it("completed trades: lower threshold includes all, higher threshold filters", () => {
    const events: WalEvent[] = [
      completed({ score: 0.3, pnlPips: -5, outcome: "loss" }),
      completed({ score: 0.6, pnlPips: 15, outcome: "win" }),
      completed({ score: 0.8, pnlPips: 20, outcome: "win" }),
    ];
    const r = sweepScoreThreshold(events, { min: 0.1, max: 0.9, step: 0.1, minTrades: 1 });
    const low = r.candidates.find((c) => Math.abs(c.threshold - 0.1) < 1e-9)!;
    const high = r.candidates.find((c) => Math.abs(c.threshold - 0.7) < 1e-9)!;
    expect(low.trades).toBe(3);
    expect(low.totalPips).toBeCloseTo(30, 2);
    expect(high.trades).toBe(1);
    expect(high.totalPips).toBeCloseTo(20, 2);
  });

  it("skipped trades with nextCandles get included above threshold", () => {
    const events: WalEvent[] = [
      // 5 winners at score 0.5 when included
      ...Array.from({ length: 5 }, () => skipped({
        score: 0.5, proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      })),
      // 5 losers at score 0.7 when included
      ...Array.from({ length: 5 }, () => skipped({
        score: 0.7, proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.1005, l: 1.0988, c: 1.0995 }],
      })),
    ];
    const r = sweepScoreThreshold(events, { min: 0.4, max: 0.8, step: 0.1, minTrades: 1 });
    const low = r.candidates.find((c) => Math.abs(c.threshold - 0.4) < 1e-9)!;
    const high = r.candidates.find((c) => Math.abs(c.threshold - 0.6) < 1e-9)!;
    expect(low.trades).toBe(10);
    expect(low.totalPips).toBeCloseTo(0, 2);     // 5 wins + 5 losses at 10 pips
    expect(high.trades).toBe(5);
    expect(high.totalPips).toBeCloseTo(-50, 2);  // only losers remain
  });

  it("computes upliftPips vs current threshold", () => {
    const events: WalEvent[] = [
      ...Array.from({ length: 12 }, () => completed({ score: 0.55, pnlPips: 20, outcome: "win" })),
      ...Array.from({ length: 12 }, () => completed({ score: 0.45, pnlPips: -15, outcome: "loss" })),
    ];
    const r = sweepScoreThreshold(events, { min: 0.3, max: 0.7, step: 0.1, current: 0.3, minTrades: 5 });
    // Current threshold 0.3: includes both groups → mixed expectancy.
    // Best alt should be >= 0.5 (filter out losers).
    expect(r.bestAltByExpectancy).toBeDefined();
    expect(r.bestAltByExpectancy!.threshold).toBeGreaterThanOrEqual(0.5);
    expect(r.upliftPips).toBeGreaterThan(0);
  });

  it("respects minTrades gate", () => {
    const events: WalEvent[] = Array.from({ length: 5 }, () =>
      completed({ score: 0.9, pnlPips: 30, outcome: "win" }));
    const r = sweepScoreThreshold(events, { minTrades: 100 });
    // All candidates below gate → no best.
    expect(r.bestAltByExpectancy).toBeUndefined();
  });
});

describe("critic/layers/counterfactual/paramSweep — buildSweepFinding", () => {
  function bigUpliftResult() {
    const events: WalEvent[] = [
      ...Array.from({ length: 20 }, () => completed({ score: 0.7, pnlPips: 20, outcome: "win" })),
      ...Array.from({ length: 20 }, () => completed({ score: 0.35, pnlPips: -15, outcome: "loss" })),
    ];
    return sweepScoreThreshold(events, { min: 0.3, max: 0.8, step: 0.1, current: 0.3 });
  }

  it("returns null when uplift below threshold", () => {
    const r = bigUpliftResult();
    const finding = buildSweepFinding(r, { symbol: "EURUSD" }, { minUpliftPips: 9999 });
    expect(finding).toBeNull();
  });

  it("emits finding with clusterSigLayerC and uplift extras", () => {
    const r = bigUpliftResult();
    const finding = buildSweepFinding(r, { symbol: "EURUSD" }, { minUpliftPips: 1 });
    expect(finding).not.toBeNull();
    expect(finding!.ruleId).toBe("score_threshold_sweep");
    expect(finding!.clusterSig.length).toBeGreaterThan(0);
    expect(finding!.extra?.upliftPips).toBeGreaterThan(0);
  });

  it("is deterministic: same events → same clusterSig", () => {
    const r = bigUpliftResult();
    const a = buildSweepFinding(r, { symbol: "EURUSD" }, { minUpliftPips: 1 });
    const b = buildSweepFinding(r, { symbol: "EURUSD" }, { minUpliftPips: 1 });
    expect(a!.clusterSig).toBe(b!.clusterSig);
  });
});
