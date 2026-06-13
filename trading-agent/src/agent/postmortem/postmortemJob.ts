/**
 * Atlas v2 Phase 2.5b — Post-mortem LLM worker.
 *
 * For each `status='closed'` setup that doesn't yet have a post_mortem
 * lineage row:
 *   1. Build a compact prompt from (a) setup snapshot, (b) full lineage
 *      history, (c) outcome (TP/SL/realized R), (d) original bundle if
 *      stored in payload. The prompt asks for a strict JSON envelope
 *      conforming to PostMortemEnvelope.
 *   2. Call Vertex Gemini Flash via the shared single-shot provider.
 *   3. Parse with `parsePostMortemEnvelope`. On schema rejection: log,
 *      DO NOT write a post-mortem row, DO NOT write lineage. (We retry
 *      next tick — silent failure is the right move because a bad
 *      envelope means the LLM mis-formatted, not that the setup is
 *      analyzed.)
 *   4. On success: insert into setup_postmortems + appendSetupLineage
 *      with eventKind:'post_mortem' source:'post_mortem_job'. The
 *      lineage append is fire-and-forget; the postmortem row is the
 *      authoritative record + the watchlist filter already excludes by
 *      EITHER lineage row OR postmortem row presence.
 *
 * Daily cap: bucketed in-memory (single replica today; same pattern as
 * worker/agentTick.ts). When the cap is reached we skip silently for the
 * rest of the UTC day; closed setups stay queued and the next day picks
 * up where we left off.
 *
 * Per-setup try/catch — one bad row never blocks the batch.
 */

import { loadConfig } from "../../config/env.js";
import {
  listClosedSetupsAwaitingPostmortem,
  getSetupLineage,
  insertSetupPostmortem,
  type ClosedSetupRow,
  type SetupLineageRow,
} from "../../db/queries.js";
import { appendSetupLineage } from "../../db/setupLineage.js";
import { getCandlesBetween } from "../../db/timescale.js";
import { log } from "../../utils/log.js";
import { parsePostMortemEnvelope, type PostMortemEnvelope } from "./postmortemSchema.js";
import { computeMfeMae } from "./computeMfeMae.js";
import { createVertexGeminiProvider } from "../../critic/enricher/llmGemini.js";
import type { LlmProvider } from "../../critic/enricher/llm.js";

/** Bumped when prompt or schema changes; written to the postmortem row. */
export const POSTMORTEM_PROMPT_VERSION = "1.0.0";

export interface PostmortemDeps {
  /** Closed setups awaiting post-mortem. */
  listCandidates: (limit: number) => Promise<ClosedSetupRow[]>;
  /** Lineage history for a setup (oldest-first). */
  loadLineage: (setupId: number) => Promise<SetupLineageRow[]>;
  /** Insert post-mortem row. Returns true if inserted, false on conflict. */
  insertPostmortem: typeof insertSetupPostmortem;
  /** LLM provider (single-shot Gemini). */
  llm: LlmProvider;
  /** Cost guard: returns USD spent today + cap. Allows multi-replica share later. */
  budget: () => { spentUsdToday: number; capUsd: number; today: string };
  /** Mutate today's spend after a call. */
  recordSpend: (today: string, addUsd: number) => void;
  /** Now() injection for tests. */
  now: () => Date;
  /** Deterministic MFE/MAE candle fetch (Phase 5 C3, 2026-05-17). When
   *  candles cover the setup window, the computed values override the
   *  LLM estimate. Injected for tests; production uses getCandlesBetween. */
  fetchCandlesBetween?: (
    symbol: string,
    startInclusive: Date,
    endInclusive: Date,
  ) => Promise<Array<{ high: number; low: number }>>;
}

let depsOverride: PostmortemDeps | null = null;
export function _setPostmortemDeps(d: PostmortemDeps | null): void {
  depsOverride = d;
}

// ── Daily-cost bucket (in-memory; UTC day key) ───────────────────────

interface CostBucket { dayKey: string; usd: number }
const bucket: CostBucket = { dayKey: "", usd: 0 };
function currentDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}
function realBudget(): { spentUsdToday: number; capUsd: number; today: string } {
  const cfg = loadConfig();
  const today = currentDayKey();
  return {
    spentUsdToday: bucket.dayKey === today ? bucket.usd : 0,
    capUsd: cfg.LLM_POSTMORTEM_DAILY_USD_CAP,
    today,
  };
}
function realRecordSpend(today: string, addUsd: number): void {
  if (bucket.dayKey !== today) {
    bucket.dayKey = today;
    bucket.usd = 0;
  }
  bucket.usd += addUsd;
}

// ── LLM lazy-init ─────────────────────────────────────────────────────

let cachedProvider: LlmProvider | null = null;
function realLlm(): LlmProvider {
  if (cachedProvider) return cachedProvider;
  const cfg = loadConfig();
  if (!cfg.VERTEX_PROJECT_ID) {
    throw new Error("postmortem: VERTEX_PROJECT_ID not configured");
  }
  cachedProvider = createVertexGeminiProvider({
    projectId: cfg.VERTEX_PROJECT_ID,
    location: cfg.VERTEX_LOCATION,
    model: cfg.LLM_POSTMORTEM_MODEL,
    timeoutMs: cfg.LLM_POSTMORTEM_TIMEOUT_MS,
    keyFile: cfg.GOOGLE_APPLICATION_CREDENTIALS,
    maxTokens: 4096,
  });
  return cachedProvider;
}

function getDeps(): PostmortemDeps {
  if (depsOverride) return depsOverride;
  return {
    listCandidates: listClosedSetupsAwaitingPostmortem,
    loadLineage: getSetupLineage,
    insertPostmortem: insertSetupPostmortem,
    get llm(): LlmProvider {
      return realLlm();
    },
    budget: realBudget,
    recordSpend: realRecordSpend,
    now: () => new Date(),
    fetchCandlesBetween: async (symbol, start, end) => {
      const rows = await getCandlesBetween(symbol, "1min", start, end, 5000);
      return rows.map((r) => ({ high: r.high, low: r.low }));
    },
  } as PostmortemDeps;
}

// ── Prompt builder (exported for tests) ──────────────────────────────

/**
 * Compact, deterministic prompt. Order of fields kept stable so prompt
 * diffs in `prompt_version` are easy to spot.
 *
 * The prompt embeds the closed-vocab class lists inline so the model
 * never has to "remember" them. Anything outside the vocab is rejected
 * by the parser, so the worst case is a parse failure (which we retry).
 */
export function buildPostmortemPrompt(input: {
  setup: ClosedSetupRow;
  lineage: SetupLineageRow[];
}): string {
  const { setup, lineage } = input;
  const compact = (obj: unknown): string => JSON.stringify(obj);
  const lineageBrief = lineage.map((l) => ({
    v: l.version,
    kind: l.event_kind,
    at: l.at,
    src: l.source,
    payload: l.payload_json,
  }));
  return [
    "You are a trading post-mortem analyst.",
    "Given the closed setup below, produce a STRICT JSON object conforming to the PostMortemEnvelope schema.",
    "Closed-vocab class enums (any other value is rejected):",
    "  mistakes.class       ∈ premature_entry|late_entry|stop_too_tight|stop_too_wide|target_too_ambitious|target_too_modest|wrong_direction|ignored_htf_bias|ignored_news_event|ignored_session_close|trigger_misspecified|size_too_large|size_too_small|missed_invalidation_signal|duplicate_setup|other",
    "  contextGaps.class    ∈ daily_vwap_not_in_bundle|weekly_open_not_in_bundle|session_open_not_in_bundle|news_event_not_surfaced|spread_state_missing|tick_volume_missing|htf_swing_levels_missing|ob_inventory_too_short|fvg_inventory_too_short|ema_stack_missing|atr_missing|regime_label_missing|correlated_symbol_state_missing|other",
    "  promptIssues.class   ∈ ambiguous_rule|contradicting_rules|missing_rule|rule_too_strict|rule_too_lax|verdict_downgrade_unclear|trigger_type_documentation_unclear|size_hint_documentation_unclear|rationale_format_unclear|other",
    "  toolGaps.class       ∈ missing_indicator_tool|missing_lookback_tool|missing_news_tool|missing_correlation_tool|tool_returned_stale_data|tool_returned_partial_data|tool_too_slow|tool_signature_unclear|other",
    "  schemaGaps.class     ∈ envelope_field_missing|envelope_field_too_loose|envelope_field_too_strict|lineage_payload_missing_field|outcome_field_missing|other",
    "Rules:",
    "  - Every claim must cite `evidence` (lineage payload field ids/strings/numbers) or `candleIndexes`. If you cannot attribute, set `unattributed: true` and still write a brief `note`. NEVER invent reasons.",
    "  - `note` ≤ 500 chars. `counterfactual` ≤ 2000 chars. `confidence` ∈ [0,1] (TOP-LEVEL ONLY — NEVER inside individual mistakes/contextGaps/promptIssues/toolGaps/schemaGaps entries).",
    "  - REQUIRED top-level fields: outcome, confidence. Other fields default to null/[] if omitted.",
    "  - Each entry inside mistakes/contextGaps/promptIssues/toolGaps/schemaGaps has EXACTLY these keys: class, note, evidence, candleIndexes, unattributed. NO other keys allowed (extra keys cause rejection).",
    "  - Each entry inside whatWentRight is an OBJECT (not a string) with keys: note, evidence, candleIndexes.",
    "  - Output ONLY the JSON object, no markdown, no commentary.",
    "",
    "EXAMPLE shape (values illustrative only):",
    '  {"outcome":"sl_hit","realizedR":-1.0,"holdMinutes":42,"mfe":0.3,"mae":-1.0,"mistakes":[{"class":"stop_too_tight","note":"...","evidence":["bar_idx_3"],"candleIndexes":[3],"unattributed":false}],"contextGaps":[],"promptIssues":[],"toolGaps":[],"schemaGaps":[],"whatWentRight":[{"note":"clean entry trigger","evidence":["bar_idx_1"],"candleIndexes":[1]}],"counterfactual":null,"confidence":0.7}',
    "",
    "SETUP:",
    compact({
      id: setup.id,
      symbol: setup.symbol,
      ts: setup.ts,
      direction: setup.direction,
      entry: setup.entry,
      stop: setup.stop,
      target: setup.target,
      rr: setup.rr,
      outcome: setup.outcome,
      exit_price: setup.exit_price,
      exit_ts: setup.exit_ts,
      realized_r: setup.realized_r,
      payload: setup.payload,
    }),
    "",
    "LINEAGE (oldest → newest):",
    compact(lineageBrief),
  ].join("\n");
}

// ── Public entry ─────────────────────────────────────────────────────

export interface RunPostmortemBatchInput {
  /** Cap on rows scanned this call. Defaults to env LLM_POSTMORTEM_BATCH_LIMIT. */
  limit?: number;
}

export interface RunPostmortemBatchResult {
  scanned: number;
  written: number;
  skipped: Array<{ setupId: number; reason: string }>;
  failed: Array<{ setupId: number; error: string }>;
  spentUsd: number;
}

/**
 * Runs one post-mortem batch. Idempotent — partial failures leave the
 * row queued for the next tick. Returns immediately with
 * `kind: 'disabled'` style result if the master flag is off.
 */
export async function runPostmortemBatch(
  input: RunPostmortemBatchInput = {},
): Promise<RunPostmortemBatchResult> {
  const cfg = loadConfig();
  const result: RunPostmortemBatchResult = { scanned: 0, written: 0, skipped: [], failed: [], spentUsd: 0 };
  if (!cfg.LLM_POSTMORTEM_ENABLED) return result;

  const deps = getDeps();
  const limit = input.limit ?? cfg.LLM_POSTMORTEM_BATCH_LIMIT;

  const budget0 = deps.budget();
  if (budget0.spentUsdToday >= budget0.capUsd) {
    log.warn("postmortem: daily cap reached", { spentUsd: budget0.spentUsdToday, capUsd: budget0.capUsd });
    return result;
  }

  let candidates: ClosedSetupRow[];
  try {
    candidates = await deps.listCandidates(limit);
  } catch (err) {
    log.warn("postmortem: listCandidates failed", { error: (err as Error).message });
    return result;
  }
  result.scanned = candidates.length;
  if (candidates.length === 0) return result;

  for (const setup of candidates) {
    // Re-check cap mid-batch so a single expensive call doesn't blow the budget.
    const b = deps.budget();
    if (b.spentUsdToday >= b.capUsd) {
      result.skipped.push({ setupId: setup.id, reason: "daily_cap_reached" });
      break;
    }

    try {
      const lineage = await deps.loadLineage(setup.id);
      const prompt = buildPostmortemPrompt({ setup, lineage });
      const completion = await deps.llm.complete(prompt);
      const usdCost = completion.usdCost ?? 0;
      result.spentUsd += usdCost;
      deps.recordSpend(b.today, usdCost);

      // The model is asked to return JSON only; defensively strip
      // ```json fences if it slips up.
      const text = completion.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        result.skipped.push({ setupId: setup.id, reason: "invalid_json" });
        log.warn("postmortem: model returned non-JSON", { setupId: setup.id, sample: text.slice(0, 120) });
        continue;
      }

      const r = parsePostMortemEnvelope(parsed);
      if (!r.ok) {
        result.skipped.push({ setupId: setup.id, reason: "schema_rejected" });
        log.warn("postmortem: schema rejected", { setupId: setup.id, error: r.error });
        continue;
      }

      const env: PostMortemEnvelope = r.envelope;
      const now = deps.now();

      // Phase 5 C3 (2026-05-17): deterministic MFE/MAE from m1 candles
      // between entry (setup.ts) and exit (setup.exit_ts). Overrides the
      // LLM estimate when candles are available; falls back to env.mfe/mae
      // when compute returns null (no candles / missing fields).
      //
      // I-C (2026-06-03 last-30 forensic, F12/F18): when the setup was
      // triggered, scan from `payload.triggeredAt` rather than `setup.ts`.
      // Pre-fix the LLM saw e.g. mfe=7.42R for #595 because the m1 sweep
      // started 90 min before the limit filled, capturing favorable
      // excursion that the trade NEVER had after entry. Same fix applies
      // to `holdMinutes`: compute from trigger→exit (or arm→exit when
      // never triggered) instead of trusting the LLM's value, which
      // anchored to arm. `mfeMaeWindow` is persisted in lineage so the
      // dashboard / critic can label which window was used.
      let resolvedMfe = env.mfe;
      let resolvedMae = env.mae;
      let resolvedHoldMinutes = env.holdMinutes;
      let mfeMaeSource: "computed" | "llm" | "none" = env.mfe != null || env.mae != null ? "llm" : "none";
      let holdSource: "computed" | "llm" | "none" = env.holdMinutes != null ? "llm" : "none";
      let mfeMaeSkippedReason: string | null = null;
      let mfeMaeWindow: "from_trigger" | "from_arm" | "unknown" = "unknown";
      try {
        if (deps.fetchCandlesBetween && setup.exit_ts) {
          const armMs = Date.parse(setup.ts);
          const triggeredAtRaw = setup.payload != null
            && typeof setup.payload === "object"
            && typeof (setup.payload as Record<string, unknown>).triggeredAt === "string"
              ? ((setup.payload as Record<string, unknown>).triggeredAt as string)
              : null;
          const triggeredMs = triggeredAtRaw ? Date.parse(triggeredAtRaw) : NaN;
          // Use trigger time when present and sensible (>= arm time, <= exit time);
          // otherwise fall back to arm time. Setups that were never triggered
          // (cancelled / expired) have no triggeredAt and stay arm-anchored —
          // which is the correct semantic since they never had a fill.
          const endMs = Date.parse(setup.exit_ts);
          const useTrigger = Number.isFinite(triggeredMs)
            && Number.isFinite(armMs)
            && Number.isFinite(endMs)
            && triggeredMs >= armMs
            && triggeredMs <= endMs;
          const startMs = useTrigger ? triggeredMs : armMs;
          mfeMaeWindow = useTrigger ? "from_trigger" : "from_arm";
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
            const candles = await deps.fetchCandlesBetween(
              setup.symbol,
              new Date(startMs),
              new Date(endMs),
            );
            const direction = setup.direction === "long" || setup.direction === "short"
              ? setup.direction
              : null;
            const computed = computeMfeMae({
              direction,
              entry: setup.entry,
              stop: setup.stop,
              candles,
            });
            if (computed.skippedReason == null) {
              resolvedMfe = computed.mfe;
              resolvedMae = computed.mae;
              mfeMaeSource = "computed";
              mfeMaeSkippedReason = null;
            } else {
              mfeMaeSkippedReason = computed.skippedReason;
            }
            // Hold-minutes computed from the same window. Always overrides
            // the LLM value when we have valid timestamps — the LLM has
            // historically anchored to arm even when trigger was hours
            // later (#595 reported 14m hold for a 95m armed trade).
            const holdMinutesComputed = Math.max(
              0,
              Math.round((endMs - startMs) / 60_000),
            );
            if (Number.isFinite(holdMinutesComputed)) {
              resolvedHoldMinutes = holdMinutesComputed;
              holdSource = "computed";
            }
          } else {
            mfeMaeSkippedReason = "invalid_window";
          }
        }
      } catch (err) {
        log.warn("postmortem: MFE/MAE compute failed", {
          setupId: setup.id,
          error: (err as Error).message,
        });
        mfeMaeSkippedReason = "compute_error";
      }

      const inserted = await deps.insertPostmortem({
        setup_id: setup.id,
        outcome: env.outcome,
        realized_r: env.realizedR,
        hold_minutes: resolvedHoldMinutes,
        mfe: resolvedMfe,
        mae: resolvedMae,
        mistakes: env.mistakes,
        context_gaps: env.contextGaps,
        prompt_issues: env.promptIssues,
        tool_gaps: env.toolGaps,
        schema_gaps: env.schemaGaps,
        what_went_right: env.whatWentRight,
        counterfactual: env.counterfactual,
        confidence: env.confidence,
        generated_by_model: cfg.LLM_POSTMORTEM_MODEL,
        prompt_version: POSTMORTEM_PROMPT_VERSION,
        generated_at: now,
      });

      if (!inserted) {
        // Race with another worker — already done. Skip lineage append
        // because the prior writer already emitted it.
        result.skipped.push({ setupId: setup.id, reason: "already_present" });
        continue;
      }

      log.info("postmortem: inserted", {
        setupId: setup.id,
        mfeMaeSource,
        mfeMaeSkippedReason,
        mfeMaeWindow,
        holdSource,
        mfe: resolvedMfe,
        mae: resolvedMae,
        holdMinutes: resolvedHoldMinutes,
      });

      void appendSetupLineage({
        setupId: setup.id,
        eventKind: "post_mortem",
        runId: `postmortem-${now.toISOString().slice(0, 19)}`,
        source: "post_mortem_job",
        at: now,
        payload: {
          symbol: setup.symbol,
          outcome: env.outcome,
          confidence: env.confidence,
          mistakes_count: env.mistakes.length,
          context_gaps_count: env.contextGaps.length,
          prompt_issues_count: env.promptIssues.length,
          tool_gaps_count: env.toolGaps.length,
          schema_gaps_count: env.schemaGaps.length,
          generated_by_model: cfg.LLM_POSTMORTEM_MODEL,
          prompt_version: POSTMORTEM_PROMPT_VERSION,
          // I-C (2026-06-03 last-30 forensic): traceability for
          // mfe/mae/hold_minutes provenance. `from_trigger` means the
          // window started at payload.triggeredAt (operationally correct
          // for filled trades); `from_arm` means the window started at
          // setup.ts (correct only for never-triggered setups). Critic
          // uses these to filter postmortems that pre-date the fix.
          mfe_mae_window: mfeMaeWindow,
          mfe_mae_source: mfeMaeSource,
          hold_minutes_source: holdSource,
          // P2-2 (2026-05-14): pipe the counterfactual narrative through
          // lineage so the graphiti projector spins it off as a text
          // episode. Result: future Atlas runs can semantically retrieve
          // "last time you faded {symbol} at {pattern} with a {N}-pip stop
          // in {session}, you got stopped" instead of the dead text in
          // setup_postmortems.counterfactual that nobody reads.
          // Composed prefix gives the LLM extractor a fighting chance at
          // pulling out symbol/pattern/session entities even from a
          // terse counterfactual string.
          narrative: env.counterfactual
            ? [
                `Symbol: ${setup.symbol}.`,
                `Outcome: ${env.outcome} (realisedR=${env.realizedR ?? "n/a"}).`,
                env.mistakes.length > 0
                  ? `Primary mistakes: ${env.mistakes.map((m) => m.class).join(", ")}.`
                  : "",
                env.contextGaps.length > 0
                  ? `Context gaps: ${env.contextGaps.map((g) => g.class).join(", ")}.`
                  : "",
                `Counterfactual: ${env.counterfactual}`,
              ]
                .filter((s) => s.length > 0)
                .join(" ")
            : undefined,
        },
      });

      result.written += 1;
    } catch (err) {
      result.failed.push({ setupId: setup.id, error: (err as Error).message });
      log.warn("postmortem: setup failed", { setupId: setup.id, error: (err as Error).message });
    }
  }

  return result;
}

/** Test seam: reset the in-memory cost bucket. */
export function _resetPostmortemBucket(): void {
  bucket.dayKey = "";
  bucket.usd = 0;
}
