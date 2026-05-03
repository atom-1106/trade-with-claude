/**
 * Pipeline-integrity rules.
 *
 * These detect bugs in the pipeline machinery itself — gates being
 * bypassed, steps running out of order, contracts violated. Findings here
 * are usually CRITICAL because they invalidate the trading verdict.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_ORCHESTRATOR = "src/workflow/orchestrator.ts";

/** PI-01: A gate step reported "passed" but a later step shows the gate condition was actually false. */
export const stepOrderingViolation: InvariantRule = {
  id: "step_ordering_violation",
  name: "Pipeline steps executed out of declared order",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: false,
  detect(bundle): RuleFinding[] {
    // Use raw event order (groupEvents sorts steps by id, which would mask the bug).
    const ids: number[] = [];
    for (const ev of bundle.events) {
      if (ev.kind === "step_start") ids.push(ev.stepId);
    }
    for (let i = 1; i < ids.length; i += 1) {
      if (ids[i] <= ids[i - 1]) {
        return [{
          ruleId: this.id,
          title: "Pipeline steps executed out of declared order",
          oneLine: `Step ${ids[i]} ran after step ${ids[i - 1]} in run ${bundle.runId}`,
          detailed:
            `Pipeline steps must execute in monotonically increasing id order. ` +
            `Observed sequence: ${ids.join(" → ")}. This indicates a bug in the ` +
            `orchestrator's step iteration or a mutation of PIPELINE_STEPS at runtime.`,
          severity: "critical",
          codePointers: [
            { file: FILE_ORCHESTRATOR, symbol_name: "runPipeline", line_start: 1, line_end: 1 },
          ],
          acceptanceCriteria: [
            {
              label: "Vitest regression test",
              command: "npx vitest run tests/workflow.orchestrator.order.test.ts",
              expect: "all assertions pass — no out-of-order steps observed",
            },
          ],
          clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_ORCHESTRATOR, symbolName: "runPipeline" }),
          extra: { stepIdsObserved: ids },
        }];
      }
    }
    return [];
  },
};

/** PI-02: A gate step is missing from the pipeline (e.g. someone skipped step 12 in a code path). */
export const missingGateExecution: InvariantRule = {
  id: "missing_gate_execution",
  name: "Required gate step did not execute before TRADE verdict",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: false,
  detect(bundle): RuleFinding[] {
    if (bundle.pipelineEnd?.finalVerdict !== "TRADE") return [];
    const REQUIRED_GATES = [1, 2, 10, 11, 12, 13];
    const observed = new Set(bundle.steps.map((s) => s.start?.stepId ?? s.end?.stepId));
    const missing = REQUIRED_GATES.filter((g) => !observed.has(g));
    if (missing.length === 0) return [];
    return [{
      ruleId: this.id,
      title: "TRADE verdict reached without all required gates",
      oneLine: `Run ${bundle.runId} produced TRADE but skipped gates: ${missing.join(", ")}`,
      detailed:
        `A TRADE verdict requires every gate (steps 1, 2, 10, 11, 12, 13) to ` +
        `execute and pass. The following gates were absent: ${missing.join(", ")}. ` +
        `This is a hard correctness violation — the trade should not have been emitted.`,
      severity: "critical",
      codePointers: [
        { file: FILE_ORCHESTRATOR, symbol_name: "runPipeline", line_start: 1, line_end: 1 },
      ],
      acceptanceCriteria: [
        {
          label: "Reproducer",
          command: "npx tsx evidence/<bundle>/reproduce.ts",
          expect: "exit code 0 — replay yields BLOCK or full gate set on TRADE",
        },
      ],
      clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_ORCHESTRATOR, symbolName: "runPipeline" }),
      extra: { missing, finalVerdict: bundle.pipelineEnd.finalVerdict },
    }];
  },
};

/** PI-03: A step reported "gate_blocked" yet later steps still ran. */
export const gateBlockedYetContinued: InvariantRule = {
  id: "gate_blocked_yet_continued",
  name: "Pipeline continued past a gate_blocked step",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: false,
  detect(bundle): RuleFinding[] {
    let blockedAt: number | null = null;
    for (const s of bundle.steps) {
      const id = s.end?.stepId ?? s.start?.stepId;
      if (id == null) continue;
      if (blockedAt != null && id > blockedAt) {
        return [{
          ruleId: this.id,
          title: "Pipeline continued past a gate_blocked step",
          oneLine: `Step ${id} executed after step ${blockedAt} reported gate_blocked`,
          detailed:
            `When a gate step blocks, the orchestrator MUST abort. Observed step ${id} ` +
            `executing after step ${blockedAt} reported gate_blocked. Either the gate flag ` +
            `propagation is broken or PIPELINE_STEPS branch logic was bypassed.`,
          severity: "critical",
          codePointers: [
            { file: FILE_ORCHESTRATOR, symbol_name: "runPipeline", line_start: 1, line_end: 1 },
          ],
          acceptanceCriteria: [
            {
              label: "Vitest gate-abort test",
              command: "npx vitest run tests/workflow.gate-abort.test.ts",
              expect: "no step executes after first gate_blocked",
            },
          ],
          clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_ORCHESTRATOR, symbolName: "runPipeline" }),
          extra: { blockedStep: blockedAt, continuedStep: id },
        }];
      }
      if (s.end?.status === "gate_blocked") blockedAt = id;
    }
    return [];
  },
};

/** PI-04: Pipeline ended without an explicit pipeline_end event (worker crashed mid-run). */
export const pipelineEndMissing: InvariantRule = {
  id: "pipeline_end_missing",
  name: "Pipeline started but never emitted pipeline_end",
  category: "pipeline_integrity",
  baseSeverity: "high",
  escalates: true,
  detect(bundle): RuleFinding[] {
    if (!bundle.pipelineStart) return [];
    if (bundle.pipelineEnd) return [];
    return [{
      ruleId: this.id,
      title: "Pipeline started but never emitted pipeline_end",
      oneLine: `Run ${bundle.runId} on ${bundle.symbol} has start but no end`,
      detailed:
        `pipeline_start was emitted but pipeline_end was not. The worker process ` +
        `likely crashed, was killed, or threw an unhandled exception before ` +
        `completing. Investigate worker logs for ${bundle.symbol} around the ` +
        `start time of this run.`,
      severity: "high",
      codePointers: [
        { file: "src/worker/tick.ts", symbol_name: "runSymbolTick", line_start: 1, line_end: 1 },
        { file: FILE_ORCHESTRATOR, symbol_name: "runPipeline", line_start: 1, line_end: 1 },
      ],
      acceptanceCriteria: [
        {
          label: "Recurrence check",
          command: "tail worker logs around ${this.runId}",
          expect: "no unhandled exception, all subsequent runs emit pipeline_end",
        },
      ],
      clusterSig: clusterSigLayerA({ ruleId: this.id, file: "src/worker/tick.ts", symbolName: "runSymbolTick" }),
      extra: { startedAt: bundle.pipelineStart.ts },
    }];
  },
};

/**
 * PI-05: Frozen feed — last candle observed is older than the run's start
 * by more than 5 minutes. Conventional emit: candle-source tools include
 * `lastCandleTs` (ISO) in `outputSummary`.
 */
export const frozenFeed: InvariantRule = {
  id: "frozen_feed",
  name: "Candle feed appears frozen (last candle stale at pipeline start)",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: true,
  detect(bundle): RuleFinding[] {
    if (!bundle.pipelineStart) return [];
    const startMs = Date.parse(bundle.pipelineStart.ts);
    if (Number.isNaN(startMs)) return [];
    const STALE_MS = 5 * 60 * 1000;
    let worst: { toolId: string; lastCandleTs: string; ageMs: number } | null = null;
    for (const tc of bundle.toolCalls) {
      const out = tc.outputSummary ?? {};
      const last = out["lastCandleTs"];
      if (typeof last !== "string") continue;
      const lastMs = Date.parse(last);
      if (Number.isNaN(lastMs)) continue;
      const ageMs = startMs - lastMs;
      if (ageMs <= STALE_MS) continue;
      if (!worst || ageMs > worst.ageMs) worst = { toolId: tc.toolId, lastCandleTs: last, ageMs };
    }
    if (!worst) return [];
    return [{
      ruleId: this.id,
      title: "Candle feed appears frozen (last candle stale at pipeline start)",
      oneLine: `Tool ${worst.toolId} returned last candle ${(worst.ageMs / 60000).toFixed(1)} min before run start`,
      detailed:
        `At pipeline start (${bundle.pipelineStart.ts}) the most-recent candle reported by ` +
        `${worst.toolId} was ${worst.lastCandleTs} — ${(worst.ageMs / 60000).toFixed(1)} minutes ` +
        `stale. Trading on a frozen feed reuses old prices as if live; the trade is invalid. ` +
        `Investigate the data source / websocket / cache TTL upstream of this tool.`,
      severity: "critical",
      codePointers: [
        { file: "src/worker/tick.ts", symbol_name: "runSymbolTick", line_start: 1, line_end: 1 },
      ],
      acceptanceCriteria: [
        { label: "Feed health", command: "monitor lastCandleTs vs now over 1h", expect: "delta < 60s p99" },
      ],
      clusterSig: clusterSigLayerA({ ruleId: this.id, file: "src/worker/tick.ts", symbolName: "runSymbolTick" }),
      extra: { toolId: worst.toolId, lastCandleTs: worst.lastCandleTs, ageMs: worst.ageMs },
    }];
  },
};

/**
 * PI-06: A tool produced ATR = 0 (degenerate input) and downstream still ran.
 * Conventional emit: ATR tools have `atr` in outputSummary.
 */
export const atrZeroUsed: InvariantRule = {
  id: "atr_zero_used",
  name: "ATR computed as zero yet pipeline continued",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const offenders = bundle.toolCalls.filter((tc) => {
      if (!/atr/i.test(tc.toolId)) return false;
      const v = tc.outputSummary?.["atr"];
      return typeof v === "number" && v === 0;
    });
    if (offenders.length === 0) return [];
    // Only fire if pipeline didn't abort right after — i.e., something downstream consumed it.
    const lastOffenderId = offenders[offenders.length - 1].eventId;
    const idx = bundle.events.findIndex((e) => e.eventId === lastOffenderId);
    const hasDownstream = idx >= 0 && bundle.events.slice(idx + 1).some(
      (e) => e.kind === "tool_call" || e.kind === "trade_event" || e.kind === "trade_completed",
    );
    if (!hasDownstream) return [];
    const tc = offenders[0];
    return [{
      ruleId: this.id,
      title: "ATR computed as zero yet pipeline continued",
      oneLine: `Tool ${tc.toolId} returned atr=0 in run ${bundle.runId}`,
      detailed:
        `${tc.toolId} returned atr=0 and a downstream step still executed. ATR=0 means stop ` +
        `distances and TP projections will collapse, producing nonsense risk. Either guard ` +
        `against atr=0 at source or abort the pipeline when it occurs.`,
      severity: "critical",
      codePointers: [
        { file: "src/tools/atr/index.ts", symbol_name: tc.toolId, line_start: 1, line_end: 1 },
      ],
      acceptanceCriteria: [
        { label: "Guard test", command: "vitest run tests/tools.atr-zero.test.ts", expect: "pipeline aborts on atr=0" },
      ],
      clusterSig: clusterSigLayerA({ ruleId: this.id, file: "src/tools/atr/index.ts", symbolName: tc.toolId }),
      extra: { toolId: tc.toolId, occurrences: offenders.length },
    }];
  },
};

/**
 * PI-07: Snapshot mismatch — pipeline_end declares a snapshotPath that
 * doesn't match any emitted `snapshot` event, OR two snapshot events for
 * the same run disagree on `contentSha`.
 */
export const snapshotMismatch: InvariantRule = {
  id: "snapshot_mismatch",
  name: "Snapshot integrity violation",
  category: "pipeline_integrity",
  baseSeverity: "critical",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    const declared = bundle.pipelineEnd?.snapshotPath;
    if (declared && !bundle.snapshots.some((s) => s.path === declared)) {
      findings.push({
        ruleId: this.id,
        title: "Snapshot integrity violation",
        oneLine: `pipeline_end declared snapshot ${declared} but no snapshot event emitted it`,
        detailed:
          `pipeline_end claims snapshotPath=${declared} but no snapshot WAL event referenced ` +
          `that file. Either the snapshotter failed silently or the path is wrong; replays for ` +
          `this run will be impossible.`,
        severity: "critical",
        codePointers: [
          { file: "src/critic/snapshot.ts", symbol_name: "writeSnapshot", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Replay", command: "open snapshotPath", expect: "file exists with matching sha" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: "src/critic/snapshot.ts", symbolName: "writeSnapshot" }),
        extra: { declared },
      });
    }
    // Differ-by-sha check across multiple snapshot events for the same path.
    const byPath = new Map<string, Set<string>>();
    for (const s of bundle.snapshots) {
      if (!s.contentSha) continue;
      let set = byPath.get(s.path);
      if (!set) { set = new Set(); byPath.set(s.path, set); }
      set.add(s.contentSha);
    }
    for (const [path, shas] of byPath) {
      if (shas.size <= 1) continue;
      findings.push({
        ruleId: this.id,
        title: "Snapshot integrity violation",
        oneLine: `Snapshot ${path} emitted with ${shas.size} different contentSha values`,
        detailed:
          `Two snapshot events for ${path} report different contentSha. Either the file was ` +
          `overwritten between events or contentSha is being computed inconsistently. Replay ` +
          `is non-deterministic until resolved.`,
        severity: "critical",
        codePointers: [
          { file: "src/critic/snapshot.ts", symbol_name: "writeSnapshot", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Determinism", command: "rerun snapshot writer 10x on same input", expect: "identical sha" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: "src/critic/snapshot.ts", symbolName: "writeSnapshot" }),
        extra: { path, distinctShas: shas.size },
      });
    }
    return findings;
  },
};

export const PIPELINE_INTEGRITY_RULES: InvariantRule[] = [
  stepOrderingViolation,
  missingGateExecution,
  gateBlockedYetContinued,
  pipelineEndMissing,
  frozenFeed,
  atrZeroUsed,
  snapshotMismatch,
];
