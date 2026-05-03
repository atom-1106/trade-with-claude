/**
 * Pure-unit tests for `buildDecisionGraph`. Asserts the builder produces the
 * shape required by the operator dashboard for the three canonical pipeline
 * outcomes: TRADE (full pass), ABORTED (gate_blocked), and a hard error.
 */
import { describe, it, expect } from "vitest";
import { buildDecisionGraph } from "../src/workflow/decisionGraph.js";
import type { PipelineResult, StepResult } from "../src/workflow/types.js";

function step(status: StepResult["status"], opts: Partial<StepResult> = {}): StepResult {
  return {
    status,
    toolsUsed: opts.toolsUsed ?? [],
    results: opts.results ?? {},
    duration: opts.duration ?? 10,
    gateResult: opts.gateResult,
    errors: opts.errors,
  };
}

function baseResult(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return {
    symbol: "EUR/USD",
    timeframe: "1h",
    startTime: "2024-01-01T00:00:00.000Z",
    endTime: "2024-01-01T00:00:01.000Z",
    totalDuration: 1000,
    stepsCompleted: 14,
    totalSteps: 14,
    finalVerdict: "TRADE",
    state: {} as never,
    stepResults: Array.from({ length: 14 }, () => step("passed")),
    summary: { direction: "long", gatesFailed: [], warnings: [] },
    ...overrides,
  };
}

describe("buildDecisionGraph", () => {
  it("builds nodes/edges with synthetic start and end for a passing TRADE", () => {
    const g = buildDecisionGraph(baseResult());
    // 14 step nodes + 2 synthetic = 16
    expect(g.nodes.length).toBe(16);
    expect(g.nodes[0].id).toBe("start");
    expect(g.nodes[g.nodes.length - 1].id).toBe("end");
    expect(g.nodes[g.nodes.length - 1].label).toBe("TRADE");
    // Each node connected to the next with `next` edges only.
    expect(g.edges.length).toBe(15);
    expect(g.edges.every((e) => e.kind === "next")).toBe(true);
    expect(g.stepsCompleted).toBe(14);
    expect(g.totalSteps).toBe(14);
    expect(g.finalVerdict).toBe("TRADE");
  });

  it("includes a step trace and gate-log entry for every gate step", () => {
    const result = baseResult({
      stepResults: Array.from({ length: 14 }, (_, i) =>
        step("passed", { gateResult: { passed: true } as { passed: boolean; reason?: string } }),
      ),
    });
    const g = buildDecisionGraph(result);
    // Six gate steps in the orchestrator: 1, 2, 10, 11, 12, 13
    expect(g.gateLog.length).toBe(6);
    expect(g.gateLog.every((entry) => entry.passed)).toBe(true);
    expect(g.stepTraces.length).toBe(14);
  });

  it("breaks the chain on gate_blocked and emits an abort edge", () => {
    const steps: StepResult[] = [];
    for (let i = 0; i < 10; i++) steps.push(step("passed"));
    steps.push(step("gate_blocked", {
      gateResult: { passed: false, reason: "stop too wide" },
    })); // step 11 = Risk Calc gate
    const result = baseResult({
      stepResults: steps,
      finalVerdict: "ABORTED",
      abortedAt: "step:11",
      abortReason: "stop too wide",
      stepsCompleted: 10,
    });
    const g = buildDecisionGraph(result);
    // Should not extend past the aborted step: 1 start + 11 step nodes + 1 end
    expect(g.nodes.length).toBe(13);
    const abortEdges = g.edges.filter((e) => e.kind === "abort");
    expect(abortEdges.length).toBe(1);
    expect(g.nodes[g.nodes.length - 1].label).toBe("ABORTED");
    expect(g.nodes[g.nodes.length - 1].status).toBe("gate_blocked");
    expect(g.gateLog.some((g2) => g2.passed === false && g2.reason === "stop too wide")).toBe(true);
  });

  it("breaks the chain on a hard failure with a `failed` end status", () => {
    const result = baseResult({
      stepResults: [step("failed", { errors: ["twelvedata 429"] })],
      finalVerdict: "ABORTED",
      stepsCompleted: 0,
      abortReason: "twelvedata 429",
    });
    const g = buildDecisionGraph(result);
    expect(g.nodes.length).toBe(3); // start + 1 step + end
    expect(g.edges[0].kind).toBe("abort");
    expect(g.nodes[g.nodes.length - 1].status).toBe("gate_blocked");
  });

  it("exposes summary verbatim and propagates runId", () => {
    const summary = {
      direction: "long" as const,
      entry: 1.1,
      stopLoss: 1.09,
      takeProfit1: 1.12,
      riskRewardRatio: 2,
      setupScore: 88,
      gatesFailed: [],
      warnings: [],
    };
    const g = buildDecisionGraph(baseResult({ summary, runId: "abc-123" }));
    expect(g.summary).toEqual(summary);
    expect(g.runId).toBe("abc-123");
  });
});
