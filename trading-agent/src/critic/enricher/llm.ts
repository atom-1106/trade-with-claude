/**
 * Layer D — LLM (or heuristic) enrichment of high-severity parent findings.
 *
 * The existing `IssueReport.enrichment` slot is reused; we just supply
 * different content:
 *   - `rewrittenOneLine`              narrative summary
 *   - `proposedFixOptions`            fix sketches (array)
 *   - `riskCallout`                   root-cause hypothesis / risk note
 *   - `refinedAcceptanceCriteria`     LLM-tightened ACs (kept = original
 *                                     when LLM omits them, so we never
 *                                     regress on pre-existing ACs)
 *
 * Two paths:
 *   1. `heuristicEnrich(report)` — deterministic, free, depends only on
 *      rule id + finding fields. Used as default fallback and for offline
 *      daily runs.
 *   2. `llmEnrichFinding(report, provider)` — builds a structured prompt,
 *      calls `provider.complete(prompt)`, parses the JSON response, and
 *      merges it into `report.enrichment`. Falls back to `heuristicEnrich`
 *      on parse failure when `opts.heuristicFallback !== false`.
 *
 * All public functions are PURE over their inputs; only the provider
 * does I/O. The sweep helper wraps both with the existing
 * `updateFindingEnrichment` persistence path.
 */
import type {
  AcceptanceCriterion,
  IssueReport,
} from "../store/issueReport.js";
import {
  updateFindingEnrichment,
  type ParentForEnrichment,
} from "../store/findings.js";
import { log } from "../../utils/log.js";

/** Provider contract — the only piece that does I/O. */
export interface LlmProvider {
  /** Stable name persisted into `enrichment.model`. */
  name: string;
  /** Whatever model identifier should land in `enrichment.model`. */
  modelId?: string;
  complete(prompt: string): Promise<LlmCompletion>;
}

export interface LlmCompletion {
  text: string;
  usdCost?: number;
}

/** Shape parsed from a well-formed LLM response. */
export interface LlmEnrichmentPayload {
  narrative?: string;
  rootCauseHypothesis?: string;
  fixOptions?: string[];
  refinedAcceptanceCriteria?: AcceptanceCriterion[];
}

export interface LlmEnrichOptions {
  /** When true (default), fall back to `heuristicEnrich` on parse failure. */
  heuristicFallback?: boolean;
  /** Override the timestamp written into `enrichment.enrichedAt`. */
  nowISO?: string;
}

export interface LlmEnrichResult {
  /** New report object — input not mutated. */
  report: IssueReport;
  /** Provider name actually used (may be "heuristic" if fallback fired). */
  providerName: string;
  /** Model id stamped into the enrichment block. */
  model: string;
  /** Cost reported by the provider (0 for heuristic / when missing). */
  usdCost: number;
  /** True when the LLM output failed to parse and we used the heuristic. */
  fellBack: boolean;
}

const HEURISTIC_MODEL = "heuristic@v1";

/**
 * Build the prompt sent to the LLM. The shape is intentionally simple JSON
 * in/JSON out so providers can be swapped freely. Keep this pure so it can
 * be snapshot-tested.
 */
export function buildLlmPrompt(report: IssueReport): string {
  const summary = {
    rule: report.rule,
    layer: report.layer,
    severity: report.severity,
    oneLine: report.oneLineDescription,
    detailed: report.detailed,
    codePointers: report.codePointers.slice(0, 6),
    acceptanceCriteria: report.acceptanceCriteria,
    relatedRunIds: report.relatedRunIds.slice(0, 5),
  };
  return [
    "You are a senior trading-system reliability engineer.",
    "Given the finding JSON below, return ONLY a JSON object with these keys:",
    "  narrative              short readable rewrite of the one-liner (<=140 chars)",
    "  rootCauseHypothesis    one-paragraph hypothesis about the underlying cause",
    "  fixOptions             array of 1-3 short fix sketches (strings)",
    "  refinedAcceptanceCriteria  optional array of {label,command,expect}",
    "Do NOT invent code symbols, file paths, or run ids that are not in the input.",
    "Finding:",
    JSON.stringify(summary, null, 2),
  ].join("\n");
}

/**
 * Tolerant JSON extractor. Pulls the first `{...}` block from `text` and
 * `JSON.parse`s it. Returns `null` when no valid object is found.
 */
export function parseLlmJson(text: string): LlmEnrichmentPayload | null {
  if (!text) return null;
  // Find the first balanced `{...}` block (greedy, simple stack walk).
  let depth = 0, start = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice) as LlmEnrichmentPayload;
          if (typeof parsed !== "object" || parsed === null) return null;
          return parsed;
        } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * Deterministic enrichment derived purely from the report. Used as the
 * default for offline runs and as a fallback when LLM parsing fails.
 *
 * Heuristic policy:
 *   - rewrittenOneLine: severity badge + rule name + first symbol pointer.
 *   - riskCallout: short rule-category summary.
 *   - proposedFixOptions: rule-category playbook (no code generation).
 *   - refinedAcceptanceCriteria: kept identical to the original.
 */
export function heuristicEnrich(report: IssueReport): NonNullable<IssueReport["enrichment"]> {
  const sym = report.codePointers[0]?.symbol_name ?? "(unknown)";
  const file = report.codePointers[0]?.file ?? "(unknown)";
  const oneLine = `[${report.severity.toUpperCase()}] ${report.rule.name} — ${sym} (${file})`;
  const riskCallout = riskCalloutForCategory(report.rule.category, report);
  const proposedFixOptions = fixOptionsForCategory(report.rule.category);
  return {
    rewrittenOneLine: oneLine.length > 200 ? oneLine.slice(0, 200) : oneLine,
    proposedFixOptions,
    refinedAcceptanceCriteria: report.acceptanceCriteria,
    riskCallout,
    model: HEURISTIC_MODEL,
    enrichedAt: new Date().toISOString(),
  };
}

function riskCalloutForCategory(category: string, report: IssueReport): string {
  switch (category) {
    case "counterfactual":
      return `Counterfactual evidence suggests current parameter ${report.rule.id} is sub-optimal versus an alternative observed in WAL replay.`;
    case "drift":
      return `Distribution drift detected — recent observations diverge from the rolling baseline.`;
    case "outcome_anomaly":
      return `Outcome shape inconsistent with the assumed entry/management model — risk of mis-attribution.`;
    case "pipeline_integrity":
      return `Pipeline-stage invariant violated; downstream metrics may be unreliable until repaired.`;
    case "risk_hygiene":
      return `Risk-management constraint violated; capital-at-risk may exceed configured limits.`;
    case "data_quality":
      return `Underlying market data does not satisfy expected shape; affected decisions cannot be trusted.`;
    case "lifecycle":
      return `Trade lifecycle ordering violated; subsequent state may be ambiguous.`;
    case "news_post_hoc":
      return `Outcome plausibly explained by exogenous news event; treat as confound, not strategy failure.`;
    case "code_pinpoint":
      return `Static-scan anti-pattern found in source; verify call sites before proposing changes.`;
    default:
      return `Investigate the WAL evidence linked in relatedRunIds before acting on this finding.`;
  }
}

function fixOptionsForCategory(category: string): string[] {
  switch (category) {
    case "counterfactual":
      return [
        "Re-run the parameter sweep on a wider lookback to confirm the uplift is stable.",
        "Promote the alternative threshold behind a feature-flag and shadow-trade it for one cycle.",
      ];
    case "drift":
      return [
        "Re-baseline the metric after confirming the new regime is intentional.",
        "Add a guard that blocks new trades when the metric exceeds the alarm band.",
      ];
    case "outcome_anomaly":
      return [
        "Replay the WAL run with verbose management logs to confirm the timeline.",
        "Tighten the management invariant that should have prevented the anomaly.",
      ];
    case "pipeline_integrity":
      return [
        "Add a hard pre-condition check to the failing stage and abort on violation.",
        "Re-validate the snapshot inputs against the live feed before re-arming the pipeline.",
      ];
    case "risk_hygiene":
      return [
        "Reduce position size or widen stops to bring risk back inside the configured envelope.",
        "Block trade entry when the violated constraint is detected.",
      ];
    case "data_quality":
      return [
        "Quarantine the affected candle range and refuse to issue setups that depend on it.",
        "Add a data-integrity gate upstream of setup detection.",
      ];
    case "lifecycle":
      return [
        "Add a state-machine assertion at the suspect transition.",
        "Re-emit the missing lifecycle event from the management module.",
      ];
    case "news_post_hoc":
      return [
        "Suppress monitor alerts on findings whose window overlaps a high-impact news release.",
        "Add a news-aware gate to skip trade entry around scheduled events.",
      ];
    case "code_pinpoint":
      return [
        "Replace the flagged anti-pattern with the canonical helper from the same module.",
        "Add a lint rule (eslint-plugin-internal) so the pattern cannot regress.",
      ];
    default:
      return ["Investigate the WAL evidence and propose a targeted fix."];
  }
}

/**
 * Enrich a single finding using the supplied LLM provider. Falls back to
 * `heuristicEnrich` on parse failure when `opts.heuristicFallback !== false`.
 */
export async function llmEnrichFinding(
  report: IssueReport,
  provider: LlmProvider,
  opts: LlmEnrichOptions = {},
): Promise<LlmEnrichResult> {
  const heuristicFallback = opts.heuristicFallback !== false;
  const nowISO = opts.nowISO ?? new Date().toISOString();
  const prompt = buildLlmPrompt(report);

  let completion: LlmCompletion;
  try {
    completion = await provider.complete(prompt);
  } catch (err) {
    if (!heuristicFallback) throw err;
    log.warn("llm provider failed; using heuristic", {
      provider: provider.name, msg: (err as Error).message,
    });
    const enrichment = heuristicEnrich(report);
    enrichment.enrichedAt = nowISO;
    return {
      report: { ...report, enrichment },
      providerName: "heuristic",
      model: enrichment.model,
      usdCost: 0,
      fellBack: true,
    };
  }

  const parsed = parseLlmJson(completion.text);
  if (!parsed) {
    if (!heuristicFallback) {
      throw new Error(`llm response was not valid JSON (provider=${provider.name})`);
    }
    const enrichment = heuristicEnrich(report);
    enrichment.enrichedAt = nowISO;
    return {
      report: { ...report, enrichment },
      providerName: "heuristic",
      model: enrichment.model,
      usdCost: completion.usdCost ?? 0,
      fellBack: true,
    };
  }

  const model = provider.modelId ?? provider.name;
  const merged: NonNullable<IssueReport["enrichment"]> = {
    rewrittenOneLine: typeof parsed.narrative === "string" ? parsed.narrative : undefined,
    proposedFixOptions: Array.isArray(parsed.fixOptions)
      ? parsed.fixOptions.filter((s): s is string => typeof s === "string").slice(0, 5)
      : undefined,
    refinedAcceptanceCriteria: Array.isArray(parsed.refinedAcceptanceCriteria)
      ? parsed.refinedAcceptanceCriteria.filter(isAcceptanceCriterion).slice(0, 8)
      : report.acceptanceCriteria,
    riskCallout: typeof parsed.rootCauseHypothesis === "string"
      ? parsed.rootCauseHypothesis : undefined,
    model,
    enrichedAt: nowISO,
  };
  return {
    report: { ...report, enrichment: merged },
    providerName: provider.name,
    model,
    usdCost: completion.usdCost ?? 0,
    fellBack: false,
  };
}

function isAcceptanceCriterion(v: unknown): v is AcceptanceCriterion {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.label === "string"
    && typeof o.command === "string"
    && typeof o.expect === "string";
}

export interface LlmEnrichmentSweepSummary {
  candidates: number;
  enriched: number;
  fellBack: number;
  failed: number;
  totalUsdCost: number;
}

/**
 * Sweep helper — iterates parent findings, runs the LLM enricher (or pure
 * heuristic when `provider === "heuristic"`), and persists via the
 * existing `updateFindingEnrichment` path. Mutates `parent.body` in-place
 * so a downstream sweep (e.g. news) sees the LLM-enriched report.
 */
export async function runLlmEnrichmentSweep(
  parents: ParentForEnrichment[],
  provider: LlmProvider | "heuristic",
  opts: LlmEnrichOptions = {},
): Promise<LlmEnrichmentSweepSummary> {
  const summary: LlmEnrichmentSweepSummary = {
    candidates: parents.length,
    enriched: 0,
    fellBack: 0,
    failed: 0,
    totalUsdCost: 0,
  };
  for (const p of parents) {
    try {
      let result: LlmEnrichResult;
      if (provider === "heuristic") {
        const enrichment = heuristicEnrich(p.body);
        if (opts.nowISO) enrichment.enrichedAt = opts.nowISO;
        result = {
          report: { ...p.body, enrichment },
          providerName: "heuristic",
          model: enrichment.model,
          usdCost: 0,
          fellBack: false,
        };
      } else {
        result = await llmEnrichFinding(p.body, provider, opts);
      }
      await updateFindingEnrichment(p.findingId, "enriched", result.report, result.usdCost);
      // Mutate in-place so a downstream sweep operates on the enriched body.
      p.body = result.report;
      summary.enriched += 1;
      if (result.fellBack) summary.fellBack += 1;
      summary.totalUsdCost += result.usdCost;
    } catch (err) {
      summary.failed += 1;
      log.error("llm enrichment failed", {
        findingId: p.findingId, msg: (err as Error).message,
      });
      try { await updateFindingEnrichment(p.findingId, "enrichment_failed", p.body); }
      catch { /* best-effort */ }
    }
  }
  return summary;
}
