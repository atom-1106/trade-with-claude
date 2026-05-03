import { describe, it, expect } from "vitest";
import { groupEvents } from "../src/critic/layers/invariants/rule.js";
import { INVARIANT_CATALOG, getRuleById } from "../src/critic/layers/invariants/catalog.js";
import type {
  WalEvent,
  WalPipelineStart,
  WalPipelineEnd,
  WalStepStart,
  WalStepEnd,
  WalTradeCompleted,
  WalTradeEvent,
} from "../src/critic/wal/types.js";

const RUN = "run-test-1";

function ev<T extends WalEvent>(e: T): T {
  return { ...e, eventId: `${e.kind}-${Math.random()}`, ts: e.ts ?? new Date().toISOString(), runId: RUN } as T;
}

function pipelineStart(): WalPipelineStart {
  return ev({
    kind: "pipeline_start", symbol: "EURUSD", profile: "default",
    entryTimeframe: "5m", htfTimeframes: ["1h", "4h"], candleCount: 200,
    eventId: "", ts: "2025-01-01T00:00:00.000Z", runId: RUN,
  });
}
function pipelineEnd(verdict: "TRADE" | "BLOCK" | "ABORTED" = "BLOCK", stepsCompleted = 13): WalPipelineEnd {
  return ev({
    kind: "pipeline_end", symbol: "EURUSD", finalVerdict: verdict,
    durationMs: 1234, stepsCompleted,
    eventId: "", ts: "2025-01-01T00:00:01.000Z", runId: RUN,
  });
}
function stepStart(stepId: number, name = `s${stepId}`): WalStepStart {
  return ev({
    kind: "step_start", symbol: "EURUSD", stepId, stepName: name, phase: "p", isGate: false,
    eventId: "", ts: `2025-01-01T00:00:00.${String(stepId).padStart(3, "0")}Z`, runId: RUN,
  });
}
function stepEnd(stepId: number, status: WalStepEnd["status"] = "passed"): WalStepEnd {
  return ev({
    kind: "step_end", symbol: "EURUSD", stepId, status, durationMs: 1,
    eventId: "", ts: `2025-01-01T00:00:00.${String(stepId).padStart(3, "0")}Z`, runId: RUN,
  });
}

describe("critic/invariants/catalog", () => {
  it("catalog is non-empty and ids are unique", () => {
    expect(INVARIANT_CATALOG.length).toBeGreaterThan(0);
    const ids = INVARIANT_CATALOG.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("getRuleById finds a known rule", () => {
    expect(getRuleById("lucky_win")?.name).toMatch(/MAE|win/i);
  });

  it("happy-path (BLOCK with all gates) emits no findings", () => {
    const events: WalEvent[] = [
      pipelineStart(),
      ...[1, 2, 10, 11, 12, 13].flatMap((i) => [stepStart(i), stepEnd(i)]),
      pipelineEnd("BLOCK"),
    ];
    const bundle = groupEvents(RUN, events);
    const findings = INVARIANT_CATALOG.flatMap((r) => r.detect(bundle));
    expect(findings).toEqual([]);
  });
});

describe("critic/invariants/pipeline-integrity rules", () => {
  it("step_ordering_violation fires when steps decrease", () => {
    const events: WalEvent[] = [
      pipelineStart(),
      stepStart(1), stepEnd(1),
      stepStart(3), stepEnd(3),
      stepStart(2), stepEnd(2),
      pipelineEnd("BLOCK"),
    ];
    const bundle = groupEvents(RUN, events);
    const rule = getRuleById("step_ordering_violation")!;
    const out = rule.detect(bundle);
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("critical");
    expect(out[0].clusterSig).toBeTruthy();
  });

  it("missing_gate_execution fires when TRADE verdict skips required gates", () => {
    const events: WalEvent[] = [
      pipelineStart(),
      ...[1, 2, 10].flatMap((i) => [stepStart(i), stepEnd(i)]),
      pipelineEnd("TRADE"),
    ];
    const bundle = groupEvents(RUN, events);
    const rule = getRuleById("missing_gate_execution")!;
    const out = rule.detect(bundle);
    expect(out.length).toBe(1);
    expect((out[0].extra as { missing: number[] }).missing).toEqual(expect.arrayContaining([11, 12, 13]));
  });

  it("gate_blocked_yet_continued fires when steps run after a gate_blocked", () => {
    const events: WalEvent[] = [
      pipelineStart(),
      stepStart(10), stepEnd(10, "gate_blocked"),
      stepStart(11), stepEnd(11),
      pipelineEnd("BLOCK"),
    ];
    const bundle = groupEvents(RUN, events);
    const rule = getRuleById("gate_blocked_yet_continued")!;
    const out = rule.detect(bundle);
    expect(out.length).toBe(1);
  });

  it("pipeline_end_missing fires when start has no end", () => {
    const events: WalEvent[] = [pipelineStart(), stepStart(1), stepEnd(1)];
    const bundle = groupEvents(RUN, events);
    const rule = getRuleById("pipeline_end_missing")!;
    const out = rule.detect(bundle);
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("high");
  });
});

describe("critic/invariants/execution-quality rules", () => {
  function tradeCompleted(over: Partial<WalTradeCompleted>): WalTradeCompleted {
    return ev({
      kind: "trade_completed", symbol: "EURUSD",
      setupId: "su1", tradeId: "tr1", direction: "long",
      entryPrice: 1.1000, exitPrice: 1.1010, outcome: "win",
      entryTime: "2025-01-01T00:00:00Z", exitTime: "2025-01-01T01:00:00Z",
      holdDurationMs: 3_600_000, maxFavorableExcursion: 0.0010, maxAdverseExcursion: 0.0001,
      managementActions: [], setupType: "trend", score: 0.7, pnlPips: 10,
      eventId: "", ts: "2025-01-01T01:00:00Z", runId: RUN,
      ...over,
    });
  }

  it("slippage_excessive fires above 5 pips", () => {
    const bundle = groupEvents(RUN, [tradeCompleted({ requestedPrice: 1.1000, filledPrice: 1.1010 })]); // 10 pips
    const rule = getRuleById("slippage_excessive")!;
    expect(rule.detect(bundle).length).toBe(1);
  });

  it("slippage_excessive does not fire under 5 pips", () => {
    const bundle = groupEvents(RUN, [tradeCompleted({ requestedPrice: 1.1000, filledPrice: 1.1003 })]); // 3 pips
    const rule = getRuleById("slippage_excessive")!;
    expect(rule.detect(bundle)).toEqual([]);
  });

  it("spread_at_fill_2x_avg fires when fill spread > 2x signal spread", () => {
    const bundle = groupEvents(RUN, [tradeCompleted({ spreadAtSignal: 1, spreadAtFill: 3 })]);
    const rule = getRuleById("spread_at_fill_2x_avg")!;
    expect(rule.detect(bundle).length).toBe(1);
  });

  it("latency_p99_breach fires above 2000 ms", () => {
    const bundle = groupEvents(RUN, [tradeCompleted({ signalToFillMs: 2500 })]);
    const rule = getRuleById("latency_p99_breach")!;
    expect(rule.detect(bundle).length).toBe(1);
  });
});

describe("critic/invariants/lifecycle rules", () => {
  function tradeEv(over: Partial<WalTradeEvent>): WalTradeEvent {
    return ev({
      kind: "trade_event", symbol: "EURUSD", setupId: "su1",
      event: "entry", data: {},
      eventId: "", ts: "2025-01-01T00:00:00Z", runId: RUN,
      ...over,
    });
  }

  it("sl_widened_after_entry fires on sl_widened event", () => {
    const bundle = groupEvents(RUN, [
      tradeEv({ event: "entry", ts: "2025-01-01T00:00:00Z" }),
      tradeEv({ event: "sl_widened", ts: "2025-01-01T00:30:00Z" }),
    ]);
    expect(getRuleById("sl_widened_after_entry")!.detect(bundle).length).toBe(1);
  });

  it("breakeven_moved_before_structure_confirmed fires when reason is not structural", () => {
    const bundle = groupEvents(RUN, [
      tradeEv({ event: "entry" }),
      tradeEv({ event: "be_moved", data: { reason: "time" } }),
    ]);
    expect(getRuleById("breakeven_moved_before_structure_confirmed")!.detect(bundle).length).toBe(1);
  });

  it("breakeven_moved_before_structure_confirmed silent when reason includes structure", () => {
    const bundle = groupEvents(RUN, [
      tradeEv({ event: "entry" }),
      tradeEv({ event: "be_moved", data: { reason: "structure_swing_high" } }),
    ]);
    expect(getRuleById("breakeven_moved_before_structure_confirmed")!.detect(bundle)).toEqual([]);
  });

  it("partial_taken_too_early fires within 30 min of entry", () => {
    const bundle = groupEvents(RUN, [
      tradeEv({ event: "entry",          ts: "2025-01-01T00:00:00Z" }),
      tradeEv({ event: "partial_taken",  ts: "2025-01-01T00:10:00Z" }),
    ]);
    expect(getRuleById("partial_taken_too_early")!.detect(bundle).length).toBe(1);
  });
});
