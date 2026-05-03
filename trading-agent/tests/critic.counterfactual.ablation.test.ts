import { describe, it, expect } from "vitest";
import {
  sweepGateAblation,
  buildAblationFinding,
  type AblationMode,
} from "../src/critic/layers/counterfactual/gateAblation.js";
import type { WalEvent, WalTradeSkipped } from "../src/critic/wal/types.js";

function skipped(over: Partial<WalTradeSkipped>): WalTradeSkipped {
  return {
    kind: "trade_skipped",
    symbol: "EURUSD",
    reason: "gate.trend_filter",
    proposedDirection: "long",
    proposedEntry: 1.1,
    score: 0.6,
    snapshotPath: "/tmp/snap",
    nextCandles: [
      { ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 },
    ],
    eventId: `s-${Math.random()}`,
    ts: "2025-01-01T00:00:00Z",
    runId: "r",
    ...over,
  };
}

describe("critic/layers/counterfactual/gateAblation — sweepGateAblation", () => {
  it("ignores tools tagged untestable", () => {
    const events: WalEvent[] = [
      skipped({ reason: "gate.untestable" }),
      skipped({ reason: "gate.untestable" }),
    ];
    const map = new Map<string, AblationMode>([["gate.untestable", "untestable"]]);
    const out = sweepGateAblation(events, map);
    expect(out).toEqual([]);
  });

  it("ignores tools not in the ablation map", () => {
    const events: WalEvent[] = [skipped({ reason: "gate.unknown" })];
    const out = sweepGateAblation(events, new Map());
    expect(out).toEqual([]);
  });

  it("aggregates skipped trades for an ablatable tool with winning TP touches", () => {
    const events: WalEvent[] = Array.from({ length: 8 }, () =>
      skipped({
        reason: "gate.momentum",
        proposedDirection: "long",
        proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      }),
    );
    const map = new Map<string, AblationMode>([["gate.momentum", "skip-pass-through"]]);
    const out = sweepGateAblation(events, map, { tpSlDistancePips: 10 });
    expect(out.length).toBe(1);
    const r = out[0];
    expect(r.toolId).toBe("gate.momentum");
    expect(r.mode).toBe("skip-pass-through");
    expect(r.skippedObserved).toBe(8);
    expect(r.simmedTrades).toBe(8);
    expect(r.wins).toBe(8);
    expect(r.winRate).toBeCloseTo(1, 3);
    expect(r.expectancyPips).toBeCloseTo(10, 2);
  });

  it("skipped events without nextCandles count in skippedObserved but not simmedTrades", () => {
    const events: WalEvent[] = [
      skipped({ reason: "gate.x", nextCandles: undefined }),
      skipped({
        reason: "gate.x",
        proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      }),
    ];
    const map = new Map<string, AblationMode>([["gate.x", "skip-bypass-gate"]]);
    const out = sweepGateAblation(events, map);
    expect(out[0].skippedObserved).toBe(2);
    expect(out[0].simmedTrades).toBe(1);
  });

  it("sorts results by expectancy descending", () => {
    const losers = Array.from({ length: 5 }, () =>
      skipped({
        reason: "gate.bad",
        proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.1005, l: 1.0988, c: 1.0995 }],
      }));
    const winners = Array.from({ length: 5 }, () =>
      skipped({
        reason: "gate.good",
        proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      }));
    const map = new Map<string, AblationMode>([
      ["gate.bad", "skip-pass-through"],
      ["gate.good", "skip-pass-through"],
    ]);
    const out = sweepGateAblation([...losers, ...winners], map);
    expect(out[0].toolId).toBe("gate.good");
    expect(out[1].toolId).toBe("gate.bad");
    expect(out[0].expectancyPips).toBeGreaterThan(out[1].expectancyPips);
  });
});

describe("critic/layers/counterfactual/gateAblation — buildAblationFinding", () => {
  function goodResult() {
    return sweepGateAblation(
      Array.from({ length: 8 }, () => skipped({
        reason: "gate.x",
        proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      })),
      new Map<string, AblationMode>([["gate.x", "skip-pass-through"]]),
    )[0];
  }

  it("returns null when simmedTrades below minSkipped", () => {
    const r = goodResult();
    expect(buildAblationFinding(r, { symbol: "EURUSD" }, { minSkipped: 99 })).toBeNull();
  });

  it("returns null when expectancy below minExpectancyPips", () => {
    const r = goodResult();
    expect(buildAblationFinding(r, { symbol: "EURUSD" }, { minExpectancyPips: 9999 })).toBeNull();
  });

  it("returns null when requireAnyWin and zero wins", () => {
    const losers = sweepGateAblation(
      Array.from({ length: 5 }, () => skipped({
        reason: "gate.x",
        proposedDirection: "long", proposedEntry: 1.1,
        nextCandles: [{ ts: "t", o: 1.1, h: 1.1005, l: 1.0988, c: 1.0995 }],
      })),
      new Map<string, AblationMode>([["gate.x", "skip-pass-through"]]),
    )[0];
    expect(buildAblationFinding(losers, { symbol: "EURUSD" }, { minSkipped: 1, minExpectancyPips: -9999 })).toBeNull();
  });

  it("emits finding with deterministic clusterSig and rule id gate_ablation_uplift", () => {
    const r = goodResult();
    const a = buildAblationFinding(r, { symbol: "EURUSD" }, { minSkipped: 1, minExpectancyPips: 1 });
    const b = buildAblationFinding(r, { symbol: "EURUSD" }, { minSkipped: 1, minExpectancyPips: 1 });
    expect(a).not.toBeNull();
    expect(a!.ruleId).toBe("gate_ablation_uplift");
    expect(a!.clusterSig).toBe(b!.clusterSig);
    expect(a!.extra?.toolId).toBe("gate.x");
  });

  it("different tool ids produce different clusterSig", () => {
    const r1 = goodResult();
    const r2: typeof r1 = { ...r1, toolId: "gate.y" };
    const a = buildAblationFinding(r1, { symbol: "EURUSD" }, { minSkipped: 1, minExpectancyPips: 1 });
    const b = buildAblationFinding(r2, { symbol: "EURUSD" }, { minSkipped: 1, minExpectancyPips: 1 });
    expect(a!.clusterSig).not.toBe(b!.clusterSig);
  });
});
