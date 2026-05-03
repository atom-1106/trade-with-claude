/**
 * Layer A runner.
 *
 * Drains WAL events for a runId (or a date range), groups by runId, runs
 * every rule in INVARIANT_CATALOG, and writes findings through the
 * single-writer queue.
 *
 * Invocation:
 *   await runLayerAForRun(runId)              // single run
 *   await runLayerAForRange("2025-01-01", "2025-01-02")  // backfill
 */
import { streamRun, streamRange } from "../../wal/reader.js";
import { groupEvents, type RunBundle, type RuleFinding } from "./rule.js";
import { INVARIANT_CATALOG } from "./catalog.js";
import { startRun, endRun, type RunStatus } from "../../store/runs.js";
import { insertFinding, type InsertFindingResult } from "../../store/findings.js";
import type { WalEvent } from "../../wal/types.js";
import type { IssueReport, RuleRef } from "../../store/issueReport.js";
import { canonicalRuleId } from "../../clustering/signature.js";
import { bundleEvidence } from "../../evidence/bundler.js";
import { maybeSendAlert } from "../../alerting/webhook.js";
import { log } from "../../../utils/log.js";

export interface LayerARunSummary {
  runId: number;
  runsScanned: number;
  rulesEvaluated: number;
  findingsEmitted: number;
  newParents: number;
  childrenAppended: number;
  absorbedByWontfix: number;
  bundlesCreated: number;
  alertsSent: number;
  errors: number;
}

/** Run Layer A across a single pipeline runId. */
export async function runLayerAForRun(walRunId: string): Promise<LayerARunSummary> {
  const events: WalEvent[] = [];
  for await (const ev of streamRun(walRunId)) events.push(ev);
  return runLayerAOverEvents([events], { walRunIds: [walRunId] });
}

/** Run Layer A across a UTC day range (inclusive). */
export async function runLayerAForRange(fromDay: string, toDay: string): Promise<LayerARunSummary> {
  const byRun = new Map<string, WalEvent[]>();
  for await (const ev of streamRange(fromDay, toDay)) {
    let arr = byRun.get(ev.runId);
    if (!arr) { arr = []; byRun.set(ev.runId, arr); }
    arr.push(ev);
  }
  return runLayerAOverEvents(Array.from(byRun.values()), { walRunIds: Array.from(byRun.keys()) });
}

/** Internal: takes already-grouped event arrays (one per runId). */
async function runLayerAOverEvents(
  groupedEvents: WalEvent[][],
  meta: { walRunIds: string[] },
): Promise<LayerARunSummary> {
  const runId = await startRun("A");
  const summary: LayerARunSummary = {
    runId,
    runsScanned: 0,
    rulesEvaluated: 0,
    findingsEmitted: 0,
    newParents: 0,
    childrenAppended: 0,
    absorbedByWontfix: 0,
    bundlesCreated: 0,
    alertsSent: 0,
    errors: 0,
  };

  try {
    for (const evs of groupedEvents) {
      if (evs.length === 0) continue;
      summary.runsScanned += 1;
      const walRunId = evs[0].runId;
      let bundle: RunBundle;
      try {
        bundle = groupEvents(walRunId, evs);
      } catch (err) {
        summary.errors += 1;
        log.error("groupEvents failed", { walRunId, msg: (err as Error).message });
        continue;
      }

      for (const rule of INVARIANT_CATALOG) {
        summary.rulesEvaluated += 1;
        let findings: RuleFinding[] = [];
        try {
          findings = rule.detect(bundle);
        } catch (err) {
          summary.errors += 1;
          log.error("rule detect threw", { ruleId: rule.id, walRunId, msg: (err as Error).message });
          continue;
        }
        for (const f of findings) {
          try {
            const result = await persistFinding(runId, rule, f, walRunId);
            summary.findingsEmitted += 1;
            if (result.isNewParent) summary.newParents += 1;
            else if (result.absorbedByWontfix) summary.absorbedByWontfix += 1;
            else summary.childrenAppended += 1;

            // Evidence bundle on new parents only (children are duplicates).
            if (result.isNewParent) {
              try {
                await bundleEvidence({
                  findingId: result.findingId,
                  clusterId: f.clusterSig,
                  ruleId: rule.id,
                  report: buildReport(rule, f, walRunId),
                });
                summary.bundlesCreated += 1;
              } catch (err) {
                summary.errors += 1;
                log.error("bundleEvidence failed", { findingId: result.findingId, msg: (err as Error).message });
              }
            }

            // Critical-only webhook alert on new parents.
            try {
              const alert = await maybeSendAlert({
                findingId: result.findingId,
                clusterId: f.clusterSig,
                ruleId: rule.id,
                report: buildReport(rule, f, walRunId),
                isNewParent: result.isNewParent,
                absorbedByWontfix: result.absorbedByWontfix,
              });
              if (alert.sent) summary.alertsSent += 1;
            } catch (err) {
              summary.errors += 1;
              log.error("maybeSendAlert failed", { findingId: result.findingId, msg: (err as Error).message });
            }
          } catch (err) {
            summary.errors += 1;
            log.error("persistFinding failed", { ruleId: rule.id, walRunId, msg: (err as Error).message });
          }
        }
      }
    }

    const status: RunStatus = summary.errors === 0 ? "ok" : "partial";
    await endRun(runId, status, {
      runsScanned: summary.runsScanned,
      findingsEmitted: summary.findingsEmitted,
      newParents: summary.newParents,
      childrenAppended: summary.childrenAppended,
      absorbedByWontfix: summary.absorbedByWontfix,
      bundlesCreated: summary.bundlesCreated,
      alertsSent: summary.alertsSent,
      errors: summary.errors,
      walRunIdSample: meta.walRunIds.slice(0, 10),
    });
  } catch (err) {
    await endRun(runId, "failed", { runsScanned: summary.runsScanned }, (err as Error).message);
    throw err;
  }

  return summary;
}

async function persistFinding(
  monitorRunId: number,
  rule: { id: string; name: string; category: string; baseSeverity: import("../../store/issueReport.js").Severity },
  f: RuleFinding,
  walRunId: string,
): Promise<InsertFindingResult> {
  const body = buildReport(rule, f, walRunId);
  return insertFinding({
    runId: monitorRunId,
    layer: "A",
    ruleId: body.rule.id,
    severity: f.severity,
    baseSeverity: rule.baseSeverity,
    category: rule.category,
    title: f.title,
    body,
    codePointers: f.codePointers,
    relatedRunIds: [walRunId],
    clusterId: f.clusterSig,
  });
}

function buildReport(
  rule: { id: string; name: string; category: string; baseSeverity: import("../../store/issueReport.js").Severity },
  f: RuleFinding,
  walRunId: string,
): IssueReport {
  const ruleRef: RuleRef = {
    id: canonicalRuleId(rule.id),
    name: rule.name,
    category: rule.category,
    baseSeverity: rule.baseSeverity,
    escalates: false,
  };
  return {
    oneLineDescription: f.oneLine,
    detailed: f.detailed,
    rule: ruleRef,
    layer: "A",
    severity: f.severity,
    codePointers: f.codePointers,
    relatedRunIds: [walRunId],
    acceptanceCriteria: f.acceptanceCriteria,
  };
}
