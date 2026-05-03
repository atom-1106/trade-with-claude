/**
 * Phase 4 — drift → counterfactual handoff.
 *
 * When Layer B emits drift findings on a `(metric, bucket)` series, this
 * module schedules a TARGETED Layer-C score-threshold sweep on the same
 * cohort and emits a high-severity, back-linked Layer-C finding when the
 * sweep produces an uplift. The intent is to close the loop between
 * "what changed" (drift) and "would a different gate have prevented it"
 * (counterfactual) without waiting for the next nightly Layer-C scan.
 *
 * Design notes:
 *   - Pure cohort extraction: `cohortsFromDriftRefs(refs)` is a deterministic
 *     map → list. Tested in isolation.
 *   - WAL is streamed exactly once per run; events partitioned by symbol
 *     in memory. A second pass narrows to `setupType` when present.
 *   - Triggered findings get their own rule id (`score_threshold_sweep_triggered`)
 *     and cluster sig (`parameter: score_threshold_triggered:<metric>`) so they
 *     don't collapse with global Layer-C sweep findings.
 *   - Severity is bumped one tier from the underlying sweep (default
 *     "medium" → "high") because a directly-observed drift has elevated
 *     prior over the global periodic sweep.
 *   - `body.triggeredBy` points back at the originating drift finding so
 *     the triage UI can render the chain.
 */
import { streamRange } from "../../wal/reader.js";
import type { WalEvent } from "../../wal/types.js";
import { startRun, endRun } from "../../store/runs.js";
import { insertFinding } from "../../store/findings.js";
import { clusterSigLayerC } from "../../clustering/signature.js";
import { sweepScoreThreshold, buildSweepFinding, type SweepOptions } from "./paramSweep.js";
import type { IssueReport, Severity } from "../../store/issueReport.js";
import type { EmittedDriftRef } from "../drift/runner.js";
import { log } from "../../../utils/log.js";

export interface DriftHandoffOptions {
  /** Per-cohort sweep parameters. Default: `paramSweep` defaults. */
  sweepOptions?: SweepOptions;
  /**
   * Severity floor applied to every triggered finding before insertion.
   * The underlying sweep emits "medium"; we bump to this. Default "high".
   */
  triggeredSeverity?: Severity;
  /**
   * Hard cap on the number of distinct cohorts swept per run, to bound
   * cost when a single bad day produces many drift findings. Default 32.
   */
  maxCohorts?: number;
}

export interface DriftHandoffSummary {
  /** Critic run id allocated for the triggered sweeps. */
  runId: number;
  /** Drift findings considered as triggers. */
  driftFindingsConsidered: number;
  /** Cohorts that had at least one trade event in the WAL window. */
  cohortsScanned: number;
  /** Sweeps that ran without throwing. */
  sweepsCompleted: number;
  /** Triggered Layer-C findings inserted. */
  findingsEmitted: number;
  newParents: number;
  childrenAppended: number;
  absorbedByWontfix: number;
  errors: number;
}

/** Cohort key derived from a drift's bucket. */
export interface Cohort {
  /** Stable string key — used for dedupe. */
  key: string;
  symbol?: string;
  setupType?: string;
  /** Drift refs collapsed into this cohort; first one is the "primary trigger". */
  drifts: EmittedDriftRef[];
}

/**
 * Reduce a list of drift refs to unique cohorts. A cohort is the
 * (symbol, setupType) pair extracted from each drift's bucket; bucket
 * keys other than `symbol` and `setupType` are intentionally ignored
 * because the score-threshold sweep only partitions by those two.
 *
 * Drifts whose bucket lacks `symbol` are dropped (no cohort to sweep).
 */
export function cohortsFromDriftRefs(refs: EmittedDriftRef[]): Cohort[] {
  const byKey = new Map<string, Cohort>();
  for (const r of refs) {
    const symbol = typeof r.bucket.symbol === "string" ? r.bucket.symbol : undefined;
    if (!symbol) continue;
    const setupType = typeof r.bucket.setupType === "string" ? r.bucket.setupType : undefined;
    const key = setupType ? `${symbol}|${setupType}` : symbol;
    let c = byKey.get(key);
    if (!c) {
      c = { key, symbol, setupType, drifts: [] };
      byKey.set(key, c);
    }
    c.drifts.push(r);
  }
  return Array.from(byKey.values());
}

const SEV_RANK: Record<Severity, number> =
  { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

function bumpSeverity(s: Severity, floor: Severity): Severity {
  return SEV_RANK[s] >= SEV_RANK[floor] ? s : floor;
}

function isTradeEvent(ev: WalEvent): boolean {
  return ev.kind === "trade_completed" || ev.kind === "trade_skipped";
}

function setupOf(ev: WalEvent): string | undefined {
  if (ev.kind === "trade_completed") return ev.setupType;
  if (ev.kind === "trade_skipped") return ev.setupType;
  return undefined;
}

/**
 * Sweep every cohort derived from `drifts` and emit triggered Layer-C
 * findings. WAL is streamed once for `[fromDay, toDay]` and bucketed
 * in memory. Each cohort is failure-isolated — a sweep throw on one
 * cohort does not abort the rest.
 */
export async function runDriftTriggeredSweeps(
  drifts: EmittedDriftRef[],
  fromDay: string,
  toDay: string,
  opts: DriftHandoffOptions = {},
): Promise<DriftHandoffSummary> {
  const triggeredSev = opts.triggeredSeverity ?? "high";
  const maxCohorts = opts.maxCohorts ?? 32;

  const runId = await startRun("C");
  const summary: DriftHandoffSummary = {
    runId,
    driftFindingsConsidered: drifts.length,
    cohortsScanned: 0,
    sweepsCompleted: 0,
    findingsEmitted: 0,
    newParents: 0,
    childrenAppended: 0,
    absorbedByWontfix: 0,
    errors: 0,
  };

  try {
    const cohorts = cohortsFromDriftRefs(drifts).slice(0, maxCohorts);
    if (cohorts.length === 0) {
      await endRun(runId, "ok", summary as unknown as Record<string, unknown>);
      return summary;
    }

    // Single WAL pass → partition by symbol.
    const bySymbol = new Map<string, WalEvent[]>();
    const wantedSymbols = new Set(cohorts.map((c) => c.symbol!));
    for await (const ev of streamRange(fromDay, toDay)) {
      const sym = (ev as { symbol?: string }).symbol;
      if (typeof sym !== "string" || !wantedSymbols.has(sym)) continue;
      let arr = bySymbol.get(sym);
      if (!arr) { arr = []; bySymbol.set(sym, arr); }
      arr.push(ev);
    }

    for (const cohort of cohorts) {
      const all = bySymbol.get(cohort.symbol!) ?? [];
      const events = cohort.setupType
        ? all.filter((ev) => isTradeEvent(ev) && setupOf(ev) === cohort.setupType)
        : all;
      if (events.length === 0) continue;
      summary.cohortsScanned += 1;

      let result;
      try {
        result = sweepScoreThreshold(events, opts.sweepOptions);
        summary.sweepsCompleted += 1;
      } catch (err) {
        summary.errors += 1;
        log.error("drift-handoff: sweep failed", {
          cohort: cohort.key, msg: (err as Error).message,
        });
        continue;
      }

      const bucket: Record<string, string> = { symbol: cohort.symbol! };
      if (cohort.setupType) bucket.setupType = cohort.setupType;
      const finding = buildSweepFinding(result, bucket, opts.sweepOptions);
      if (!finding) continue;

      const trigger = cohort.drifts[0];
      const sev = bumpSeverity(finding.severity ?? "medium", triggeredSev);
      const oneLine =
        `Drift→sweep: ${trigger.metric} on [${cohortLabel(cohort)}] — ` +
        finding.oneLine;
      const detailed =
        `Triggered by Layer-B drift finding #${trigger.findingId} ` +
        `(${trigger.ruleId}, ${trigger.detector}). ` +
        finding.detailed;

      const report: IssueReport = {
        oneLineDescription: oneLine,
        detailed,
        rule: {
          id: "score_threshold_sweep_triggered",
          name: "Score-threshold sweep triggered by drift",
          category: "counterfactual",
          baseSeverity: triggeredSev,
          escalates: true,
        },
        layer: "C",
        severity: sev,
        codePointers: finding.codePointers,
        relatedRunIds: [],
        acceptanceCriteria: finding.acceptanceCriteria,
        triggeredBy: {
          findingId: trigger.findingId,
          layer: "B",
          ruleId: trigger.ruleId,
          metric: trigger.metric,
          bucket: trigger.bucket,
        },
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
          ruleId: "score_threshold_sweep_triggered",
          severity: sev,
          baseSeverity: triggeredSev,
          category: "counterfactual",
          title: oneLine,
          body: report,
          codePointers: finding.codePointers,
          relatedRunIds: [],
          clusterId: clusterSigLayerC({
            parameter: `score_threshold_triggered:${trigger.metric}`,
            bucket,
          }),
        });
        summary.findingsEmitted += 1;
        if (ins.isNewParent) summary.newParents += 1;
        else if (ins.absorbedByWontfix) summary.absorbedByWontfix += 1;
        else summary.childrenAppended += 1;
      } catch (err) {
        summary.errors += 1;
        log.error("drift-handoff: insertFinding failed", {
          cohort: cohort.key, msg: (err as Error).message,
        });
      }
    }

    await endRun(
      runId,
      summary.errors > 0 ? "partial" : "ok",
      summary as unknown as Record<string, unknown>,
    );
    return summary;
  } catch (err) {
    await endRun(
      runId, "failed",
      summary as unknown as Record<string, unknown>,
      (err as Error).message,
    );
    throw err;
  }
}

function cohortLabel(c: Cohort): string {
  return c.setupType ? `symbol=${c.symbol} setupType=${c.setupType}` : `symbol=${c.symbol}`;
}
