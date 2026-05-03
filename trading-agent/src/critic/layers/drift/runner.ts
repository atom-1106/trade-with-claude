/**
 * Layer B — drift runner.
 *
 * Two entry points:
 *   - `snapshotDayFromWal(day)`: reads WAL for a UTC day, computes
 *     daily metrics, UPSERTs them into `critic_metrics`.
 *   - `runLayerBForDay(day)`: iterates every active (metric, bucket)
 *     series over the last `windowDays`, runs the EWMA drift detector
 *     on it, and emits a Layer B finding per series that drifts.
 *
 * Findings use `clusterSigLayerB({ metric, bucket })` so repeated drift on
 * the same series groups under a single parent.
 */
import { streamRange } from "../../wal/reader.js";
import type { WalEvent } from "../../wal/types.js";
import { startRun, endRun } from "../../store/runs.js";
import { insertFinding } from "../../store/findings.js";
import { clusterSigLayerB } from "../../clustering/signature.js";
import {
  computeDailyMetrics,
  upsertMetrics,
  loadMetricSeries,
  listActiveSeries,
  snapshotRollingMetrics,
  type MetricSnapshot,
} from "./snapshotter.js";
import { detectDrift, type DriftOptions, type DriftResult } from "./ewma.js";
import { psi, ks, cusum, type PsiResult, type KsResult, type CusumResult } from "./detectors.js";
import type { IssueReport, RuleRef, Severity } from "../../store/issueReport.js";
import { log } from "../../../utils/log.js";

export interface EmittedDriftRef {
  findingId: number;
  metric: string;
  bucket: Record<string, string>;
  detector: string;
  ruleId: string;
  severity: Severity;
}

export interface LayerBRunSummary {
  runId: number;
  seriesScanned: number;
  driftsFound: number;
  findingsEmitted: number;
  newParents: number;
  childrenAppended: number;
  absorbedByWontfix: number;
  errors: number;
  /**
   * Drift findings emitted on this run (excludes `baseline_forming`
   * cold-start advisories). Consumed by the drift→counterfactual
   * handoff to schedule targeted sweeps over affected cohorts.
   */
  emittedDrifts: EmittedDriftRef[];
}

export interface LayerBOptions extends DriftOptions {
  /** Days of history to load per series (default 60). */
  windowDays?: number;
  /** Run EWMA detector. Default true. */
  useEwma?: boolean;
  /** Run PSI detector. Default true. */
  usePsi?: boolean;
  /** Run KS two-sample detector. Default true. */
  useKs?: boolean;
  /** Run CUSUM detector. Default true. */
  useCusum?: boolean;
  /** Emit `baseline_forming` low-severity finding while EWMA baseline < minBaselineN. Default true. */
  emitColdStart?: boolean;
  /** Tail size used to split into baseline vs current for PSI/KS. Default 7. */
  recentTail?: number;
  /** PSI band that triggers a finding. Default "drift" (>= 0.25). */
  psiTriggerBand?: "warning" | "drift";
  /** Window for rolling-metrics rollup. Default 30. Set 0 to skip. */
  rollingWindowDays?: number;
}

/** Read WAL for a UTC day, compute + persist daily metrics. */
export async function snapshotDayFromWal(day: string): Promise<number> {
  const events: WalEvent[] = [];
  for await (const ev of streamRange(day, day)) events.push(ev);
  const rows = computeDailyMetrics(day, events);
  await upsertMetrics(rows);
  return rows.length;
}

/** Run Layer B across every active series and emit findings for drifts. */
export async function runLayerBForDay(
  day: string,
  opts: LayerBOptions = {},
): Promise<LayerBRunSummary> {
  const windowDays = opts.windowDays ?? 60;
  const recentTail = opts.recentTail ?? 7;
  const psiTriggerBand = opts.psiTriggerBand ?? "drift";
  const useEwma = opts.useEwma ?? true;
  const usePsi = opts.usePsi ?? true;
  const useKs = opts.useKs ?? true;
  const useCusum = opts.useCusum ?? true;
  const emitColdStart = opts.emitColdStart ?? true;
  const rollingWindowDays = opts.rollingWindowDays ?? 30;
  const minBaselineN = opts.minBaselineN ?? 30;

  const runId = await startRun("B");
  const summary: LayerBRunSummary = {
    runId,
    seriesScanned: 0,
    driftsFound: 0,
    findingsEmitted: 0,
    newParents: 0,
    childrenAppended: 0,
    absorbedByWontfix: 0,
    errors: 0,
    emittedDrifts: [],
  };

  try {
    // Pre-stage: roll up M6 rolling metrics so the next-day series picks them up.
    if (rollingWindowDays > 0) {
      try { await snapshotRollingMetrics(day, rollingWindowDays); }
      catch (err) {
        summary.errors += 1;
        log.error("layer-b: rolling rollup failed", { msg: (err as Error).message });
      }
    }

    const series = await listActiveSeries(windowDays);
    for (const s of series) {
      summary.seriesScanned += 1;
      let points: Array<{ day: string; value: number; n: number }>;
      try {
        points = await loadMetricSeries(s.metric, s.bucket, windowDays);
      } catch (err) {
        summary.errors += 1;
        log.error("layer-b: series load failed", {
          metric: s.metric, bucket: s.bucket, msg: (err as Error).message,
        });
        continue;
      }
      const values = points.map((p) => p.value);

      // ───────── EWMA + cold-start guard
      if (useEwma) {
        try {
          const r = detectDrift(points, opts);
          if (r.drifted) {
            summary.driftsFound += 1;
            await persistB(
              runId, summary, s.metric, s.bucket, "ewma",
              buildEwmaReport(s.metric, s.bucket, r, day),
            );
          } else if (emitColdStart && r.reason === "insufficient-baseline") {
            await persistB(
              runId, summary, s.metric, s.bucket, "baseline_forming",
              buildColdStartReport(s.metric, s.bucket, r.baselineN, minBaselineN, day),
            );
          }
        } catch (err) {
          summary.errors += 1;
          log.error("layer-b: ewma failed", { metric: s.metric, msg: (err as Error).message });
        }
      }

      // ───────── PSI / KS — tail vs prior
      if ((usePsi || useKs) && values.length >= recentTail * 2) {
        const baseline = values.slice(0, values.length - recentTail);
        const recent = values.slice(values.length - recentTail);
        if (usePsi) {
          try {
            const r = psi(baseline, recent);
            const triggers = psiTriggerBand === "warning"
              ? (r.band === "warning" || r.band === "drift")
              : r.band === "drift";
            if (triggers) {
              summary.driftsFound += 1;
              await persistB(
                runId, summary, s.metric, s.bucket, "psi",
                buildPsiReport(s.metric, s.bucket, r, day),
              );
            }
          } catch (err) {
            summary.errors += 1;
            log.error("layer-b: psi failed", { metric: s.metric, msg: (err as Error).message });
          }
        }
        if (useKs) {
          try {
            const r = ks(baseline, recent);
            if (r.significant) {
              summary.driftsFound += 1;
              await persistB(
                runId, summary, s.metric, s.bucket, "ks",
                buildKsReport(s.metric, s.bucket, r, day),
              );
            }
          } catch (err) {
            summary.errors += 1;
            log.error("layer-b: ks failed", { metric: s.metric, msg: (err as Error).message });
          }
        }
      }

      // ───────── CUSUM — slow drift
      if (useCusum && values.length >= 10) {
        try {
          const r = cusum(values);
          if (r.drifted) {
            summary.driftsFound += 1;
            await persistB(
              runId, summary, s.metric, s.bucket, "cusum",
              buildCusumReport(s.metric, s.bucket, r, day),
            );
          }
        } catch (err) {
          summary.errors += 1;
          log.error("layer-b: cusum failed", { metric: s.metric, msg: (err as Error).message });
        }
      }
    }

    await endRun(runId, summary.errors > 0 ? "partial" : "ok", summary as unknown as Record<string, unknown>);
    return summary;
  } catch (err) {
    await endRun(runId, "failed", summary as unknown as Record<string, unknown>, (err as Error).message);
    throw err;
  }
}

/** Insert a Layer B finding and update summary counters. */
async function persistB(
  runId: number,
  summary: LayerBRunSummary,
  metric: string,
  bucket: Record<string, string>,
  detector: string,
  report: IssueReport,
): Promise<void> {
  try {
    const ins = await insertFinding({
      runId,
      layer: "B",
      ruleId: report.rule.id,
      severity: report.severity,
      baseSeverity: report.rule.baseSeverity,
      category: report.rule.category,
      title: report.oneLineDescription,
      body: report,
      codePointers: report.codePointers,
      relatedRunIds: [],
      clusterId: clusterSigLayerB({ metric: `${metric}#${detector}`, bucket }),
    });
    summary.findingsEmitted += 1;
    if (ins.isNewParent) summary.newParents += 1;
    else if (ins.absorbedByWontfix) summary.absorbedByWontfix += 1;
    else summary.childrenAppended += 1;
    // Surface only true drift findings (not cold-start advisories) so the
    // drift→counterfactual handoff doesn't sweep on "baseline forming".
    if (detector !== "baseline_forming" && !ins.absorbedByWontfix) {
      summary.emittedDrifts.push({
        findingId: ins.findingId,
        metric,
        bucket,
        detector,
        ruleId: report.rule.id,
        severity: report.severity,
      });
    }
  } catch (err) {
    summary.errors += 1;
    log.error("layer-b: insertFinding failed", {
      metric, detector, msg: (err as Error).message,
    });
  }
}

/** Build an IssueReport from an EWMA drift detection result. */
export function buildEwmaReport(
  metric: string,
  bucket: Record<string, string>,
  d: DriftResult,
  day: string,
): IssueReport {
  const bucketStr = bucketLabel(bucket);
  const dir = d.direction === "up" ? "rising" : "falling";
  const z = d.zScore.toFixed(2);
  const oneLine =
    `Drift on ${metric} for [${bucketStr}] — ${dir}, z=${z} on ${d.day}`;
  const detailed =
    `Metric \`${metric}\` in bucket {${bucketStr}} reached ${d.latest.toFixed(4)} on ` +
    `${d.day}, compared to a ${d.baselineN}-day EWMA baseline of ${d.baselineMean.toFixed(4)} ` +
    `(std ${d.baselineStd.toFixed(4)}). Z-score ${z} exceeds the configured ` +
    `threshold. Investigate whether the underlying setup, execution stack, ` +
    `or market regime changed around this date; correlate with Layer A ` +
    `findings from the same period.`;

  return {
    oneLineDescription: oneLine,
    detailed,
    rule: ruleRef(`drift/${metric}/ewma`, `Layer B drift (EWMA) — ${metric}`, "medium"),
    layer: "B",
    severity: "medium",
    codePointers: [snapshotterPointer()],
    relatedRunIds: [],
    acceptanceCriteria: [
      {
        label: "Recheck baseline",
        command:
          `SELECT day, value, n FROM critic_metrics ` +
          `WHERE metric='${metric}' AND bucket='${JSON.stringify(bucket)}'::jsonb ` +
          `ORDER BY day DESC LIMIT 30`,
        expect: "z-score drops below threshold after intervention",
      },
    ],
    driftContext: { metric, detector: "ewma", bucket },
  };
}

/** Backwards-compat alias — older code/tests may import buildDriftReport. */
export const buildDriftReport = buildEwmaReport;

export function buildPsiReport(
  metric: string,
  bucket: Record<string, string>,
  r: PsiResult,
  day: string,
): IssueReport {
  const bucketStr = bucketLabel(bucket);
  const oneLine =
    `Distribution shift (PSI) on ${metric} for [${bucketStr}] — psi=${r.psi.toFixed(3)} (${r.band}) on ${day}`;
  const detailed =
    `PSI between the prior baseline and the recent tail of \`${metric}\` is ` +
    `${r.psi.toFixed(3)} across ${r.bins} bins, falling in the **${r.band}** ` +
    `band. Distribution shape changed materially even if the mean did not. ` +
    `Inspect histograms for both windows.`;
  return {
    oneLineDescription: oneLine,
    detailed,
    rule: ruleRef(`drift/${metric}/psi`, `Layer B PSI — ${metric}`, "medium"),
    layer: "B",
    severity: r.band === "drift" ? "medium" : "low",
    codePointers: [snapshotterPointer()],
    relatedRunIds: [],
    acceptanceCriteria: [],
    driftContext: { metric, detector: "psi", bucket },
  };
}

export function buildKsReport(
  metric: string,
  bucket: Record<string, string>,
  r: KsResult,
  day: string,
): IssueReport {
  const bucketStr = bucketLabel(bucket);
  const oneLine =
    `KS shift on ${metric} for [${bucketStr}] — D=${r.d.toFixed(3)} p=${r.pValue.toExponential(2)} on ${day}`;
  const detailed =
    `Two-sample KS supremum statistic D=${r.d.toFixed(3)} for \`${metric}\` ` +
    `(p=${r.pValue.toExponential(2)}) exceeds the asymptotic 0.05 critical ` +
    `value. Either tail or the body of the distribution moved.`;
  return {
    oneLineDescription: oneLine,
    detailed,
    rule: ruleRef(`drift/${metric}/ks`, `Layer B KS — ${metric}`, "medium"),
    layer: "B",
    severity: "medium",
    codePointers: [snapshotterPointer()],
    relatedRunIds: [],
    acceptanceCriteria: [],
    driftContext: { metric, detector: "ks", bucket },
  };
}

export function buildCusumReport(
  metric: string,
  bucket: Record<string, string>,
  r: CusumResult,
  day: string,
): IssueReport {
  const bucketStr = bucketLabel(bucket);
  const side = r.side ?? "up";
  const oneLine =
    `CUSUM drift on ${metric} for [${bucketStr}] — side=${side} runLen=${r.runLength ?? 0} on ${day}`;
  const detailed =
    `CUSUM detector breached its decision interval on the **${side}** side ` +
    `after ${r.runLength ?? 0} observations. S+=${r.sPlus.toFixed(3)}, ` +
    `S-=${r.sMinus.toFixed(3)}. Indicates a small but persistent shift not ` +
    `large enough to trip a z-score detector.`;
  return {
    oneLineDescription: oneLine,
    detailed,
    rule: ruleRef(`drift/${metric}/cusum`, `Layer B CUSUM — ${metric}`, "medium"),
    layer: "B",
    severity: "medium",
    codePointers: [snapshotterPointer()],
    relatedRunIds: [],
    acceptanceCriteria: [],
    driftContext: { metric, detector: "cusum", bucket },
  };
}

export function buildColdStartReport(
  metric: string,
  bucket: Record<string, string>,
  haveN: number,
  targetN: number,
  day: string,
): IssueReport {
  const bucketStr = bucketLabel(bucket);
  const oneLine =
    `Baseline forming on ${metric} for [${bucketStr}] — ${haveN}/${targetN} days on ${day}`;
  const detailed =
    `The drift detector for \`${metric}\` in bucket {${bucketStr}} does not ` +
    `yet have enough history (${haveN} of ${targetN} required days). Drift ` +
    `findings are suppressed for this series until the baseline forms. ` +
    `This finding clusters once and won't re-emit per day until you act.`;
  return {
    oneLineDescription: oneLine,
    detailed,
    rule: ruleRef(`drift/${metric}/baseline_forming`, `Layer B baseline forming — ${metric}`, "low"),
    layer: "B",
    severity: "low",
    codePointers: [snapshotterPointer()],
    relatedRunIds: [],
    acceptanceCriteria: [],
  };
}

// ─────────────────────────────────────────────────────────── helpers

function bucketLabel(bucket: Record<string, string>): string {
  return Object.keys(bucket).sort().map((k) => `${k}=${bucket[k]}`).join(" ");
}

function ruleRef(id: string, name: string, baseSeverity: Severity): RuleRef {
  return { id, name, category: "drift", baseSeverity, escalates: true };
}

function snapshotterPointer() {
  return {
    file: "src/critic/layers/drift/snapshotter.ts",
    symbol_name: "computeDailyMetrics",
    line_start: 1,
    line_end: 1,
  };
}
