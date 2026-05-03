/**
 * Daily scheduler — the single entry-point that chains every critic stage.
 *
 * Order (intentional):
 *   0.5 runCodePinpoint()             static scan of source for anti-patterns
 *   1. drainWalWriter()               flush in-memory WAL tail
 *   2. snapshotDayFromWal(day)        Layer-B metric rows for `day`
 *   3. runLayerAForRange(day, day)    invariant findings for runs on `day`
 *   4. runLayerBForDay(day)           drift findings (uses accumulated series)
 *   5. runLayerCForRange(…, day)      counterfactual param-sweep findings
 *   6. runEnrichmentSweep(runIdA, …)  news-enrich high+ parents emitted above
 *
 * Everything is idempotent. The scheduler is deterministic given its
 * inputs (a UTC day + an enrichment provider). It owns NO timers itself —
 * the outer process (or a cron entry) calls `runDailyCritic(day)` once
 * per day.
 *
 * All stages are best-effort: a failure in one stage does not abort the
 * rest — we still try to snapshot + score later stages. The returned
 * summary surfaces per-stage errors so the caller can alert appropriately.
 */
import { drainWalWriter } from "../wal/writer.js";
import { snapshotDayFromWal, runLayerBForDay } from "../layers/drift/runner.js";
import { runLayerAForRange, type LayerARunSummary } from "../layers/invariants/runner.js";
import type { LayerBRunSummary } from "../layers/drift/runner.js";
import {
  runCodePinpoint,
  type CodePinpointSummary,
  type CodePinpointOptions,
} from "../layers/invariants/codePinpointRunner.js";
import {
  runLayerCForRange,
  type LayerCRunSummary,
  type LayerCOptions,
} from "../layers/counterfactual/runner.js";
import {
  runDriftTriggeredSweeps,
  type DriftHandoffOptions,
  type DriftHandoffSummary,
} from "../layers/counterfactual/driftHandoff.js";
import {
  listParentsForEnrichment,
  updateFindingEnrichment,
  type ParentForEnrichment,
} from "../store/findings.js";
import { enrichFinding, type NewsProvider } from "../enricher/news.js";
import {
  runLlmEnrichmentSweep,
  type LlmProvider,
  type LlmEnrichmentSweepSummary,
} from "../enricher/llm.js";
import { streamRun } from "../wal/reader.js";
import type { WalEvent, WalTradeCompleted } from "../wal/types.js";
import type { Severity } from "../store/issueReport.js";
import { log } from "../../utils/log.js";

export interface EnrichmentSweepSummary {
  candidates: number;
  enriched: number;
  failed: number;
  skippedNoWindow: number;
}

export interface DailyCriticSummary {
  day: string;
  drainMs: number;
  snapshotRows: number;
  codePinpoint?: CodePinpointSummary;
  layerA?: LayerARunSummary;
  layerB?: LayerBRunSummary;
  layerC?: LayerCRunSummary;
  /** Phase 4 drift→counterfactual handoff summary. */
  driftHandoff?: DriftHandoffSummary;
  /** Layer D narrative-enrichment summary (LLM or heuristic). */
  llmEnrichment?: LlmEnrichmentSweepSummary;
  enrichment?: EnrichmentSweepSummary;
  errors: string[];
}

export interface DailyCriticOptions {
  /** Provider to use for news enrichment. Omit to skip the enrichment stage. */
  newsProvider?: NewsProvider;
  /** Layer B options passed through (alpha, zThreshold, windowDays, etc.). */
  layerB?: Parameters<typeof runLayerBForDay>[1];
  /**
   * Layer C options. Pass `null` to skip Layer C entirely on this run.
   * Default enables Layer C with a 30-day lookback.
   */
  layerC?: LayerCOptions | null;
  /**
   * Phase 4 drift→counterfactual handoff. Pass `null` to skip the
   * targeted sweeps stage. Default runs whenever Layer-B emits drifts.
   */
  driftHandoff?: DriftHandoffOptions | null;
  /**
   * Code-pinpoint options. Pass `null` to skip the static scan stage.
   * Default runs over `config.sourceRoot`.
   */
  codePinpoint?: CodePinpointOptions | null;
  /** Minimum severity to enrich. Default "high". */
  enrichMinSeverity?: Severity;
  /**
   * Layer D narrative enricher. Pass an `LlmProvider` for real LLM
   * narratives, the literal string `"heuristic"` to enable the
   * deterministic offline enricher, or omit to skip Layer D entirely.
   */
  llmProvider?: LlmProvider | "heuristic";
  /** Minimum severity for LLM enrichment. Default = `enrichMinSeverity`. */
  llmMinSeverity?: Severity;
}

/** Main entry point. `day` = UTC yyyy-mm-dd to process. */
export async function runDailyCritic(
  day: string,
  opts: DailyCriticOptions = {},
): Promise<DailyCriticSummary> {
  const out: DailyCriticSummary = {
    day, drainMs: 0, snapshotRows: 0, errors: [],
  };

  // 0.5 Code-pinpoint static scan. Independent of WAL state.
  if (opts.codePinpoint !== null) {
    try { out.codePinpoint = await runCodePinpoint(opts.codePinpoint ?? {}); }
    catch (err) { out.errors.push(`codePinpoint: ${(err as Error).message}`); }
  }

  // 1. Drain the WAL so today's tail is on disk.
  const drainStart = Date.now();
  try { await drainWalWriter(); }
  catch (err) { out.errors.push(`drain: ${(err as Error).message}`); }
  out.drainMs = Date.now() - drainStart;

  // 2. Snapshot Layer B metrics for the day.
  try { out.snapshotRows = await snapshotDayFromWal(day); }
  catch (err) { out.errors.push(`snapshot: ${(err as Error).message}`); }

  // 3. Layer A invariants over the day's runs.
  try { out.layerA = await runLayerAForRange(day, day); }
  catch (err) { out.errors.push(`layerA: ${(err as Error).message}`); }

  // 4. Layer B drift detection.
  try { out.layerB = await runLayerBForDay(day, opts.layerB); }
  catch (err) { out.errors.push(`layerB: ${(err as Error).message}`); }

  // 5. Layer C counterfactual param-sweep. Skipped when caller passes null.
  if (opts.layerC !== null) {
    try {
      const lcOpts = opts.layerC ?? {};
      const windowDays = lcOpts.windowDays ?? 30;
      const fromDay = shiftDay(day, -(windowDays - 1));
      out.layerC = await runLayerCForRange(fromDay, day, lcOpts);
    } catch (err) {
      out.errors.push(`layerC: ${(err as Error).message}`);
    }
  }

  // 5.5 Phase 4 — drift→counterfactual handoff. Runs only when Layer-B
  //     produced drift findings AND the caller hasn't opted out.
  if (opts.driftHandoff !== null && out.layerB?.emittedDrifts?.length) {
    try {
      const lcOpts = opts.layerC ?? {};
      const windowDays = lcOpts.windowDays ?? 30;
      const fromDay = shiftDay(day, -(windowDays - 1));
      out.driftHandoff = await runDriftTriggeredSweeps(
        out.layerB.emittedDrifts, fromDay, day, opts.driftHandoff ?? {},
      );
    } catch (err) {
      out.errors.push(`driftHandoff: ${(err as Error).message}`);
    }
  }

  // 6. Enrichment sweeps. Layer D (LLM/heuristic narrative) runs first
  //    so the news sweep operates on already-narrated bodies; both
  //    sweeps share a single parents fetch to keep DB roundtrips down.
  if (opts.llmProvider || opts.newsProvider) {
    try {
      const minSev = opts.enrichMinSeverity ?? "high";
      const parents: ParentForEnrichment[] = [];
      if (out.layerA) {
        parents.push(...(await listParentsForEnrichment(out.layerA.runId, minSev)));
      }
      if (out.layerB) {
        parents.push(...(await listParentsForEnrichment(out.layerB.runId, minSev)));
      }
      if (out.layerC) {
        parents.push(...(await listParentsForEnrichment(out.layerC.runId, minSev)));
      }
      if (out.driftHandoff) {
        parents.push(...(await listParentsForEnrichment(out.driftHandoff.runId, minSev)));
      }

      // Stage 6a: Layer D narrative enrichment.
      if (opts.llmProvider) {
        const llmSev = opts.llmMinSeverity ?? minSev;
        const llmParents = filterParentsBySeverity(parents, llmSev);
        try {
          out.llmEnrichment = await runLlmEnrichmentSweep(llmParents, opts.llmProvider);
        } catch (err) {
          out.errors.push(`llmEnrichment: ${(err as Error).message}`);
        }
      }

      // Stage 6b: news enrichment.
      if (opts.newsProvider) {
        out.enrichment = await runEnrichmentSweep(parents, opts.newsProvider);
      }
    } catch (err) {
      out.errors.push(`enrichment: ${(err as Error).message}`);
    }
  }

  return out;
}

function filterParentsBySeverity(
  parents: ParentForEnrichment[],
  minSeverity: Severity,
): ParentForEnrichment[] {
  const sevRank: Record<Severity, number> =
    { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
  const min = sevRank[minSeverity];
  return parents.filter((p) => sevRank[p.severity] >= min);
}

/**
 * For each candidate parent, derive a time-window from its related WAL
 * runs, call the news enricher, and persist the updated body.
 *
 * - Parents with no related WAL runs (typical for Layer B drift findings)
 *   use the finding's `day` (passed-through via body — Layer B puts it in
 *   `oneLineDescription`, we extract from `relatedRunIds` when available).
 *   If we can't establish a window, we skip and count as `skippedNoWindow`.
 */
export async function runEnrichmentSweep(
  parents: ParentForEnrichment[],
  provider: NewsProvider,
): Promise<EnrichmentSweepSummary> {
  const summary: EnrichmentSweepSummary = {
    candidates: parents.length, enriched: 0, failed: 0, skippedNoWindow: 0,
  };
  for (const p of parents) {
    try {
      const window = await deriveTimeWindow(p);
      if (!window) {
        summary.skippedNoWindow += 1;
        continue;
      }
      const result = await enrichFinding(
        p.body,
        { fromISO: window.fromISO, toISO: window.toISO, symbol: window.symbol, minImpact: "high" },
        provider,
      );
      // We flag "enriched" even when no events matched: the provider ran
      // successfully and we don't want to retry forever. An empty
      // `newsDuringWindow` simply means no relevant news in-window.
      await updateFindingEnrichment(p.findingId, "enriched", result.report);
      summary.enriched += 1;
    } catch (err) {
      summary.failed += 1;
      log.error("enrichment failed", {
        findingId: p.findingId, msg: (err as Error).message,
      });
      try { await updateFindingEnrichment(p.findingId, "enrichment_failed", p.body); }
      catch { /* best-effort */ }
    }
  }
  return summary;
}

/**
 * Derive a (fromISO, toISO, symbol) window for a finding. Priority:
 *   1. Any trade_completed events in related WAL runs → bracket ±15 min.
 *   2. pipeline_start/pipeline_end bracketing the run.
 *   3. Undefined → caller skips enrichment.
 *
 * Exported for testing.
 */
export async function deriveTimeWindow(
  parent: ParentForEnrichment,
): Promise<{ fromISO: string; toISO: string; symbol?: string } | null> {
  const padMs = 15 * 60 * 1000;
  const runIds = parent.relatedRunIds;
  if (runIds.length === 0) return null;

  let earliest: number | null = null;
  let latest: number | null = null;
  let symbol: string | undefined;

  for (const rid of runIds) {
    try {
      for await (const ev of streamRun(rid)) {
        const ts = Date.parse(ev.ts);
        if (!Number.isFinite(ts)) continue;
        if (earliest === null || ts < earliest) earliest = ts;
        if (latest === null || ts > latest) latest = ts;
        if (!symbol && "symbol" in ev && typeof (ev as { symbol?: string }).symbol === "string") {
          symbol = (ev as { symbol: string }).symbol;
        }
        // For trade-window narrowing prefer the actual trade boundaries.
        if (ev.kind === "trade_completed") {
          const tc = ev as WalTradeCompleted;
          const entry = Date.parse(tc.entryTime);
          const exit = Date.parse(tc.exitTime);
          if (Number.isFinite(entry)) earliest = Math.min(earliest ?? entry, entry);
          if (Number.isFinite(exit)) latest = Math.max(latest ?? exit, exit);
        }
      }
    } catch (err) {
      log.warn("enrichment: streamRun failed", { rid, msg: (err as Error).message });
    }
  }

  if (earliest === null || latest === null) return null;
  return {
    fromISO: new Date(earliest - padMs).toISOString(),
    toISO: new Date(latest + padMs).toISOString(),
    symbol,
  };
}

// Re-exports for convenience.
export type { WalEvent };

/** Shift a yyyy-mm-dd UTC day by `deltaDays` (positive or negative). */
function shiftDay(day: string, deltaDays: number): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(t)) return day;
  return new Date(t + deltaDays * 86_400_000).toISOString().slice(0, 10);
}
