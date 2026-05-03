/**
 * Layer C runner — counterfactual driver.
 *
 * Two counterfactual analyses run back-to-back over the same WAL window:
 *   1. Score-threshold sweep (`sweepScoreThreshold`) — would a different
 *      score_threshold have produced better aggregate expectancy?
 *   2. Gate ablation (H5, `sweepGateAblation`) — for every tool tagged as
 *      `skip-pass-through` or `skip-bypass-gate` in `tool_ablation_metadata`,
 *      simulate outcomes for trades the gate skipped and emit a finding
 *      when the bypass would have been profitable.
 *
 * v3 knobs:
 *   - `perSetupCohorts` partitions each symbol bucket further by
 *     `setupType` for sharper findings.
 *   - `replay` lets callers inject a higher-fidelity outcome resolver
 *     (real trading-pipeline replay) in place of the built-in candle walk.
 */
import { streamRange } from "../../wal/reader.js";
import type { WalEvent } from "../../wal/types.js";
import { startRun, endRun } from "../../store/runs.js";
import { insertFinding } from "../../store/findings.js";
import {
  sweepScoreThreshold,
  buildSweepFinding,
  type SweepOptions,
} from "./paramSweep.js";
import {
  sweepGateAblation,
  buildAblationFinding,
  type AblationMode,
  type AblationOptions,
} from "./gateAblation.js";
import { listToolAblations } from "../../store/toolAblation.js";
import { clusterSigLayerC } from "../../clustering/signature.js";
import type { IssueReport } from "../../store/issueReport.js";
import { log } from "../../../utils/log.js";

export interface LayerCRunSummary {
  runId: number;
  bucketsScanned: number;
  sweepsCompleted: number;
  findingsEmitted: number;
  newParents: number;
  childrenAppended: number;
  absorbedByWontfix: number;
  errors: number;
  /** Number of tools processed by the gate-ablation sweep. */
  ablationsScanned: number;
  /** Findings emitted specifically by the gate-ablation sweep. */
  ablationFindings: number;
  /** True when an H6 budget cap was hit and the run exited early. */
  budgetExceeded?: boolean;
  /** Which cap tripped first, when `budgetExceeded` is true. */
  budgetReason?: "runtime" | "buckets" | "ablation_tools";
  /** Wall-clock duration of the run in ms. */
  elapsedMs?: number;
}

export interface LayerCBudget {
  /** Hard wall-clock cap for the whole run in ms. Default Infinity. */
  maxRuntimeMs?: number;
  /** Maximum cohorts (after `perSetupCohorts` expansion) processed. Default Infinity. */
  maxBuckets?: number;
  /** Maximum tool ablations processed. Default Infinity. */
  maxAblationTools?: number;
}

export interface LayerCOptions extends SweepOptions, AblationOptions {
  /** Lookback in days. Default 30. */
  windowDays?: number;
  /**
   * Pre-loaded tool_id → mode map. When omitted the runner loads from
   * `tool_ablation_metadata`. Passing an empty Map disables gate ablation.
   */
  ablationByTool?: Map<string, AblationMode>;
  /** Skip gate ablation entirely. Default false. */
  disableGateAblation?: boolean;
  /**
   * Partition each symbol bucket by `setupType` before running the
   * score-threshold sweep. Ablation still buckets by `{symbol, toolId}`.
   * Default false.
   */
  perSetupCohorts?: boolean;
  /** H6 budget caps. Omit fields to leave each uncapped. */
  budget?: LayerCBudget;
}

/** Extract a best-effort setupType from either a completed or skipped event. */
function setupKey(ev: WalEvent): string {
  if (ev.kind === "trade_completed") return ev.setupType || "unknown";
  if (ev.kind === "trade_skipped") return ev.setupType || "unknown";
  return "unknown";
}

/** Only trade events are interesting for cohort partitioning. */
function isTradeEvent(ev: WalEvent): boolean {
  return ev.kind === "trade_completed" || ev.kind === "trade_skipped";
}

/** Run Layer C across an inclusive day range. */
export async function runLayerCForRange(
  fromDay: string,
  toDay: string,
  opts: LayerCOptions = {},
): Promise<LayerCRunSummary> {
  const startedAt = Date.now();
  const budget = opts.budget ?? {};
  const maxRuntime = budget.maxRuntimeMs ?? Infinity;
  const maxBuckets = budget.maxBuckets ?? Infinity;
  const maxAblationTools = budget.maxAblationTools ?? Infinity;

  const runId = await startRun("C");
  const summary: LayerCRunSummary = {
    runId,
    bucketsScanned: 0,
    sweepsCompleted: 0,
    findingsEmitted: 0,
    newParents: 0,
    childrenAppended: 0,
    absorbedByWontfix: 0,
    errors: 0,
    ablationsScanned: 0,
    ablationFindings: 0,
  };

  const tripBudget = (reason: NonNullable<LayerCRunSummary["budgetReason"]>): boolean => {
    if (summary.budgetExceeded) return true;
    summary.budgetExceeded = true;
    summary.budgetReason = reason;
    return true;
  };
  const overRuntime = (): boolean => Date.now() - startedAt >= maxRuntime;

  try {
    // Partition events by symbol bucket.
    const bySymbol = new Map<string, WalEvent[]>();
    for await (const ev of streamRange(fromDay, toDay)) {
      if (!("symbol" in ev) || typeof (ev as { symbol?: string }).symbol !== "string") continue;
      const sym = (ev as { symbol: string }).symbol;
      let arr = bySymbol.get(sym);
      if (!arr) { arr = []; bySymbol.set(sym, arr); }
      arr.push(ev);
    }

    for (const [symbol, events] of bySymbol) {
      if (overRuntime()) { tripBudget("runtime"); break; }
      if (summary.bucketsScanned >= maxBuckets) { tripBudget("buckets"); break; }
      // Build the cohort partition: either one cohort per symbol (legacy)
      // or one per {symbol, setupType} when perSetupCohorts is enabled.
      const cohorts: Array<{ bucket: Record<string, string>; events: WalEvent[] }> = [];
      if (opts.perSetupCohorts) {
        const bySetup = new Map<string, WalEvent[]>();
        for (const ev of events) {
          if (!isTradeEvent(ev)) continue;
          const k = setupKey(ev);
          let arr = bySetup.get(k);
          if (!arr) { arr = []; bySetup.set(k, arr); }
          arr.push(ev);
        }
        for (const [setupType, evs] of bySetup) {
          cohorts.push({ bucket: { symbol, setupType }, events: evs });
        }
      } else {
        cohorts.push({ bucket: { symbol }, events });
      }

      for (const { bucket, events: cohortEvents } of cohorts) {
        if (overRuntime()) { tripBudget("runtime"); break; }
        if (summary.bucketsScanned >= maxBuckets) { tripBudget("buckets"); break; }
        summary.bucketsScanned += 1;
        let result: ReturnType<typeof sweepScoreThreshold>;
        try {
          result = sweepScoreThreshold(cohortEvents, opts);
          summary.sweepsCompleted += 1;
        } catch (err) {
          summary.errors += 1;
          log.error("layer-c sweep failed", { bucket, msg: (err as Error).message });
          continue;
        }

        const finding = buildSweepFinding(result, bucket, opts);
        if (!finding) continue;

        const report: IssueReport = {
          oneLineDescription: finding.oneLine,
          detailed: finding.detailed,
          rule: {
            id: "score_threshold_sweep",
            name: "Score-threshold sweep — alternative beats current",
            category: "counterfactual",
            baseSeverity: "medium",
            escalates: true,
          },
          layer: "C",
          severity: "medium",
          codePointers: finding.codePointers,
          relatedRunIds: [],
          acceptanceCriteria: finding.acceptanceCriteria,
          sweepData: {
            current: result.current,
            bestThreshold: result.bestAltByExpectancy?.threshold,
            upliftPips: result.upliftPips,
            points: result.candidates.map((c) => ({
              threshold: c.threshold,
              expectancyPips: c.expectancyPips,
              trades: c.trades,
            })),
          },
        };

        try {
          const ins = await insertFinding({
            runId,
            layer: "C",
            ruleId: "score_threshold_sweep",
            severity: "medium",
            baseSeverity: "medium",
            category: "counterfactual",
            title: finding.title,
            body: report,
            codePointers: finding.codePointers,
            relatedRunIds: [],
            clusterId: finding.clusterSig,
          });
          summary.findingsEmitted += 1;
          if (ins.isNewParent) summary.newParents += 1;
          else if (ins.absorbedByWontfix) summary.absorbedByWontfix += 1;
          else summary.childrenAppended += 1;
        } catch (err) {
          summary.errors += 1;
          log.error("layer-c insertFinding failed", { bucket, msg: (err as Error).message });
        }
      }
    }

    // Gate ablation sweep — uses the same (per-symbol) partition.
    if (!opts.disableGateAblation && !summary.budgetExceeded) {
      let ablationByTool = opts.ablationByTool;
      if (!ablationByTool) {
        try { ablationByTool = await listToolAblations(); }
        catch (err) {
          summary.errors += 1;
          log.error("layer-c listToolAblations failed", { msg: (err as Error).message });
          ablationByTool = new Map();
        }
      }
      if (ablationByTool.size > 0) {
        symbolLoop:
        for (const [symbol, events] of bySymbol) {
          if (overRuntime()) { tripBudget("runtime"); break; }
          let results;
          try {
            results = sweepGateAblation(events, ablationByTool, opts);
          } catch (err) {
            summary.errors += 1;
            log.error("layer-c ablation sweep failed", { symbol, msg: (err as Error).message });
            continue;
          }
          for (const r of results) {
            if (overRuntime()) { tripBudget("runtime"); break symbolLoop; }
            if (summary.ablationsScanned >= maxAblationTools) {
              tripBudget("ablation_tools"); break symbolLoop;
            }
            summary.ablationsScanned += 1;
            const af = buildAblationFinding(r, { symbol, toolId: r.toolId }, opts);
            if (!af) continue;
            const report: IssueReport = {
              oneLineDescription: af.oneLine,
              detailed: af.detailed,
              rule: {
                id: "gate_ablation_uplift",
                name: "Gate ablation — bypass yields better expectancy",
                category: "counterfactual",
                baseSeverity: "medium",
                escalates: true,
              },
              layer: "C",
              severity: "medium",
              codePointers: af.codePointers,
              relatedRunIds: [],
              acceptanceCriteria: af.acceptanceCriteria,
            };
            try {
              const ins = await insertFinding({
                runId,
                layer: "C",
                ruleId: "gate_ablation_uplift",
                severity: "medium",
                baseSeverity: "medium",
                category: "counterfactual",
                title: af.title,
                body: report,
                codePointers: af.codePointers,
                relatedRunIds: [],
                clusterId: af.clusterSig,
              });
              summary.findingsEmitted += 1;
              summary.ablationFindings += 1;
              if (ins.isNewParent) summary.newParents += 1;
              else if (ins.absorbedByWontfix) summary.absorbedByWontfix += 1;
              else summary.childrenAppended += 1;
            } catch (err) {
              summary.errors += 1;
              log.error("layer-c ablation insertFinding failed",
                { symbol, toolId: r.toolId, msg: (err as Error).message });
            }
          }
        }
      }
    }

    // H6: emit a low-severity advisory finding when a budget cap tripped,
    // so the dashboard surfaces under-coverage runs.
    if (summary.budgetExceeded) {
      try {
        const reason = summary.budgetReason ?? "runtime";
        const body: IssueReport = {
          oneLineDescription:
            `Layer C exited early under budget cap (${reason}) on ${fromDay}..${toDay}`,
          detailed:
            `Layer C run ${summary.runId} exited early because the H6 budget ` +
            `cap (${reason}) was reached. Buckets scanned: ${summary.bucketsScanned}, ` +
            `ablations scanned: ${summary.ablationsScanned}, elapsed ` +
            `${Date.now() - startedAt}ms. Some counterfactual coverage was skipped ` +
            `for this window. Either raise the relevant budget cap or split the ` +
            `analysis range into smaller days.`,
          rule: {
            id: "layer_c_budget_exceeded",
            name: "Layer C budget cap reached",
            category: "counterfactual",
            baseSeverity: "low",
            escalates: false,
          },
          layer: "C",
          severity: "low",
          codePointers: [{
            file: "src/critic/layers/counterfactual/runner.ts",
            symbol_name: "runLayerCForRange",
            line_start: 1,
            line_end: 1,
          }],
          relatedRunIds: [],
          acceptanceCriteria: [],
        };
        const ins = await insertFinding({
          runId,
          layer: "C",
          ruleId: "layer_c_budget_exceeded",
          severity: "low",
          baseSeverity: "low",
          category: "counterfactual",
          title: body.oneLineDescription,
          body,
          codePointers: body.codePointers,
          relatedRunIds: [],
          clusterId: clusterSigLayerC({
            parameter: `budget_exceeded:${reason}`,
            bucket: { range: `${fromDay}..${toDay}` },
          }),
        });
        summary.findingsEmitted += 1;
        if (ins.isNewParent) summary.newParents += 1;
        else if (ins.absorbedByWontfix) summary.absorbedByWontfix += 1;
        else summary.childrenAppended += 1;
      } catch (err) {
        summary.errors += 1;
        log.error("layer-c budget-finding emit failed", { msg: (err as Error).message });
      }
    }

    summary.elapsedMs = Date.now() - startedAt;
    await endRun(
      runId,
      summary.errors > 0 ? "partial" : "ok",
      summary as unknown as Record<string, unknown>,
    );
    return summary;
  } catch (err) {
    summary.elapsedMs = Date.now() - startedAt;
    await endRun(runId, "failed", summary as unknown as Record<string, unknown>, (err as Error).message);
    throw err;
  }
}
