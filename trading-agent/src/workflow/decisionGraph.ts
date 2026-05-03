/**
 * Decision-graph builder.
 *
 * Pure function: takes the in-memory `PipelineResult` produced by the
 * orchestrator and converts it into a normalised, persistence-friendly
 * graph that captures _why_ a particular trade decision was reached.
 *
 * The output is suitable both for a graph-style UI (nodes/edges) and for a
 * tabular timeline UI (step_traces). It also records the gate verdicts and
 * the score accumulator at each step, so a reviewer can see exactly which
 * gate or which scoring contribution flipped the final verdict.
 *
 * The builder is **side-effect free** so it can be unit-tested without a
 * database, redis, or running pipeline.
 */
import type { PipelineResult, StepResult } from "./types.js";

/* ── Normalised graph types (stored as JSONB) ─────────────────────────── */

export type DecisionNodeStatus =
  | "passed" | "warned" | "gate_blocked" | "failed" | "skipped" | "pending";

export interface DecisionNode {
  /** Stable id within the graph (`step-1`, `step-2`, … plus `start`/`end`). */
  id: string;
  /** Display label (e.g. "Data Validation"). */
  label: string;
  /** Step ordinal for ordering; `start`/`end` use 0 / Infinity. */
  step: number;
  phase: string;
  isGate: boolean;
  status: DecisionNodeStatus;
  durationMs: number;
  toolsUsed: string[];
  /** Human-readable summary (gate reason, error, key state diff, etc.). */
  reason?: string;
  /** Score accumulated at this step (final score after K2_ScoreSetup). */
  scoreAfter?: number | null;
  /** Compact key/value bag of the most useful per-step state. */
  highlights?: Record<string, unknown>;
}

export interface DecisionEdge {
  from: string;
  to: string;
  /** "next" → ordinary sequential transition, "abort" → terminal abort. */
  kind: "next" | "abort";
  /** Optional label (e.g. gate name that allowed the transition). */
  label?: string;
}

export interface StepTrace {
  step: number;
  name: string;
  phase: string;
  isGate: boolean;
  status: DecisionNodeStatus;
  durationMs: number;
  toolsUsed: string[];
  errors?: string[];
  gateResult?: { passed: boolean; reason?: string };
  /** Light projection of `result.results` — opaque JSON. */
  results?: Record<string, unknown>;
}

export interface GateLogEntry {
  step: number;
  name: string;
  passed: boolean;
  reason?: string;
}

export interface ScoreTrail {
  /** Final composite score (state.setupScore.score). */
  finalScore: number | null;
  /** Confluence factor count if scoring breakdown is unavailable. */
  confluenceCount: number | null;
  /** Per-step score-after snapshots; only the scoring step is non-null in
   *  most pipelines but the structure is forward-compatible. */
  trail: Array<{ step: number; name: string; scoreAfter: number | null }>;
  /** Optional ordered list of contributing factors when the scorer exposes
   *  a `contributions` array on `state.setupScore`. */
  contributions?: Array<{ factor: string; weight?: number; value?: number }>;
}

export interface DecisionGraph {
  symbol: string;
  entryTimeframe: string;
  startTime: string;
  endTime: string;
  totalDurationMs: number;
  finalVerdict: PipelineResult["finalVerdict"];
  abortedAt?: string;
  abortReason?: string;
  stepsCompleted: number;
  totalSteps: number;
  runId?: string;
  nodes: DecisionNode[];
  edges: DecisionEdge[];
  stepTraces: StepTrace[];
  gateLog: GateLogEntry[];
  scores: ScoreTrail;
  /** Mirror of `result.summary` so the UI can show entry/SL/TP/RR
   *  alongside the timeline without a second fetch. */
  summary: PipelineResult["summary"];
}

/* ── Step name lookup (mirror of orchestrator PIPELINE_STEPS) ─────────── */

const STEP_META: Array<{ id: number; name: string; phase: string; isGate: boolean }> = [
  { id: 1,  name: "Data Validation",     phase: "VALIDATE",   isGate: true  },
  { id: 2,  name: "Pre-Flight Checks",   phase: "PRE_FLIGHT", isGate: true  },
  { id: 3,  name: "Foundation Analysis", phase: "FOUNDATION", isGate: false },
  { id: 4,  name: "Market Structure",    phase: "STRUCTURE",  isGate: false },
  { id: 5,  name: "Advanced Structure",  phase: "ADVANCED",   isGate: false },
  { id: 6,  name: "Zone Detection",      phase: "ZONES",      isGate: false },
  { id: 7,  name: "Liquidity Analysis",  phase: "LIQUIDITY",  isGate: false },
  { id: 8,  name: "Volume & Momentum",   phase: "MOMENTUM",   isGate: false },
  { id: 9,  name: "Entry Signals",       phase: "SIGNALS",    isGate: false },
  { id: 10, name: "Entry Confirmation",  phase: "CONFIRM",    isGate: true  },
  { id: 11, name: "Risk Calculation",    phase: "RISK",       isGate: true  },
  { id: 12, name: "Execution Safety",    phase: "SAFETY",     isGate: true  },
  { id: 13, name: "Scoring & Verdict",   phase: "VERDICT",    isGate: true  },
  { id: 14, name: "Trade Execution",     phase: "EXECUTE",    isGate: false },
];

/* ── Highlight extraction — pulls the few most-useful state slices ────── */

function pickHighlights(stepId: number, result: StepResult, state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Tool list summary first (always cheap to render).
  if (result.results && typeof result.results === "object") {
    const keys = Object.keys(result.results).slice(0, 6);
    if (keys.length) out._toolsSeen = keys;
  }
  switch (stepId) {
    case 4: { // Market Structure
      const trend = state.trend as { trend?: string; maturity?: string } | undefined;
      if (trend) out.trend = `${trend.trend}/${trend.maturity}`;
      const htfBias = state.htfBias as { htfBias?: string } | undefined;
      if (htfBias?.htfBias) out.htfBias = htfBias.htfBias;
      break;
    }
    case 6: {
      const zones = state.zones as { count?: number } | undefined;
      if (zones?.count != null) out.zones = zones.count;
      break;
    }
    case 9: {
      const sig = state.entrySignals as { signals?: unknown[] } | undefined;
      if (sig?.signals) out.signals = sig.signals.length;
      break;
    }
    case 10: {
      const conf = state.confluence as { confluenceCount?: number } | undefined;
      if (conf?.confluenceCount != null) out.confluence = conf.confluenceCount;
      break;
    }
    case 11: {
      const rr = state.riskReward as { adjustedRR?: number; rawRR?: number } | undefined;
      if (rr) out.rr = rr.adjustedRR ?? rr.rawRR;
      const ps = state.positionSize as { lotSize?: number } | undefined;
      if (ps?.lotSize != null) out.size = ps.lotSize;
      break;
    }
    case 13: {
      const score = state.setupScore as { score?: number; grade?: string } | undefined;
      if (score) {
        out.score = score.score;
        if (score.grade) out.grade = score.grade;
      }
      break;
    }
    case 14: {
      const narr = state.tradeNarrative as { narrative?: string } | undefined;
      if (narr?.narrative) out.narrative = narr.narrative.slice(0, 140);
      break;
    }
    default: break;
  }
  return out;
}

/* ── Reason extraction — gate reason / error / generic phase tag ──────── */

function deriveReason(result: StepResult): string | undefined {
  if (result.gateResult && !result.gateResult.passed) {
    return result.gateResult.reason ?? "gate failed";
  }
  if (result.errors && result.errors.length) return result.errors[0];
  return undefined;
}

/* ── Score trail extraction ───────────────────────────────────────────── */

function buildScoreTrail(result: PipelineResult): ScoreTrail {
  const state = result.state as Record<string, unknown>;
  const score = (state.setupScore as { score?: number; contributions?: unknown[] } | undefined);
  const conf = (state.confluence as { confluenceCount?: number } | undefined);
  const trail: ScoreTrail["trail"] = [];
  for (const r of result.stepResults) {
    // Score-bearing steps: 13 (Scoring & Verdict) — emit non-null;
    // others emit a placeholder so the UI can render a continuous timeline.
    const idx = result.stepResults.indexOf(r);
    const meta = STEP_META[idx];
    if (!meta) continue;
    trail.push({
      step: meta.id,
      name: meta.name,
      scoreAfter: meta.id === 13 ? (score?.score ?? null) : null,
    });
  }
  const contributions = Array.isArray(score?.contributions)
    ? (score!.contributions as Array<Record<string, unknown>>).slice(0, 25).map((c) => ({
        factor: String(c.factor ?? c.name ?? "?"),
        weight: typeof c.weight === "number" ? c.weight : undefined,
        value: typeof c.value === "number" ? c.value : undefined,
      }))
    : undefined;
  return {
    finalScore: score?.score ?? null,
    confluenceCount: conf?.confluenceCount ?? null,
    trail,
    contributions,
  };
}

/* ── Public builder ───────────────────────────────────────────────────── */

export function buildDecisionGraph(result: PipelineResult): DecisionGraph {
  const nodes: DecisionNode[] = [];
  const edges: DecisionEdge[] = [];
  const stepTraces: StepTrace[] = [];
  const gateLog: GateLogEntry[] = [];

  // Synthetic start node.
  nodes.push({
    id: "start",
    label: "Tick start",
    step: 0,
    phase: "START",
    isGate: false,
    status: "passed",
    durationMs: 0,
    toolsUsed: [],
  });

  let prevId = "start";
  const state = (result.state as Record<string, unknown>) ?? {};
  const score = state.setupScore as { score?: number } | undefined;

  for (let i = 0; i < result.stepResults.length; i++) {
    const r = result.stepResults[i];
    const meta = STEP_META[i] ?? {
      id: i + 1, name: `Step ${i + 1}`, phase: "UNKNOWN", isGate: false,
    };
    const id = `step-${meta.id}`;

    const node: DecisionNode = {
      id,
      label: meta.name,
      step: meta.id,
      phase: meta.phase,
      isGate: meta.isGate,
      status: r.status as DecisionNodeStatus,
      durationMs: r.duration,
      toolsUsed: r.toolsUsed,
      reason: deriveReason(r),
      // Final score becomes available at step 13; expose it there only.
      scoreAfter: meta.id === 13 ? (score?.score ?? null) : null,
      highlights: pickHighlights(meta.id, r, state),
    };
    nodes.push(node);

    const edgeKind: DecisionEdge["kind"] =
      r.status === "gate_blocked" || r.status === "failed" ? "abort" : "next";
    edges.push({
      from: prevId,
      to: id,
      kind: edgeKind,
      label: meta.isGate ? "gate" : undefined,
    });
    prevId = id;

    stepTraces.push({
      step: meta.id,
      name: meta.name,
      phase: meta.phase,
      isGate: meta.isGate,
      status: r.status as DecisionNodeStatus,
      durationMs: r.duration,
      toolsUsed: r.toolsUsed,
      errors: r.errors,
      gateResult: r.gateResult,
      // Keep results compact — only top-level keys, value sizes capped.
      results: compactResults(r.results),
    });

    if (meta.isGate && r.gateResult) {
      gateLog.push({
        step: meta.id,
        name: meta.name,
        passed: r.gateResult.passed,
        reason: r.gateResult.reason,
      });
    }

    // Pipeline aborts after this node — bail out so we don't fabricate later
    // pseudo-passed nodes.
    if (edgeKind === "abort") break;
  }

  // Synthetic terminal node.
  nodes.push({
    id: "end",
    label: result.finalVerdict,
    step: Number.MAX_SAFE_INTEGER,
    phase: "END",
    isGate: false,
    status: result.finalVerdict === "TRADE" ? "passed"
          : result.finalVerdict === "ABORTED" ? "gate_blocked"
          : "failed",
    durationMs: 0,
    toolsUsed: [],
    reason: result.abortReason,
  });
  edges.push({ from: prevId, to: "end", kind: "next" });

  return {
    symbol: result.symbol,
    entryTimeframe: result.timeframe,
    startTime: result.startTime,
    endTime: result.endTime,
    totalDurationMs: result.totalDuration,
    finalVerdict: result.finalVerdict,
    abortedAt: result.abortedAt,
    abortReason: result.abortReason,
    stepsCompleted: result.stepsCompleted,
    totalSteps: result.totalSteps,
    runId: result.runId,
    nodes,
    edges,
    stepTraces,
    gateLog,
    scores: buildScoreTrail(result),
    summary: result.summary,
  };
}

/** Truncate the per-tool result bag so we don't bloat the JSONB column. */
function compactResults(r: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!r || typeof r !== "object") return undefined;
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(r)) {
    if (n++ >= 12) break;
    if (v == null) { out[k] = v; continue; }
    if (typeof v === "string") out[k] = v.length > 200 ? v.slice(0, 200) + "…" : v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = `array(${v.length})`;
    else if (typeof v === "object") {
      const keys = Object.keys(v as Record<string, unknown>);
      out[k] = `object{${keys.slice(0, 5).join(",")}${keys.length > 5 ? ",…" : ""}}`;
    } else out[k] = String(v);
  }
  return out;
}
