/**
 * Atlas v2 Phase 2.5b — Closed-vocab Zod schema for post-mortem output.
 *
 * The post-mortem LLM (`src/agent/postmortem/postmortemJob.ts`) returns
 * structured JSON conforming to this schema. Closed-vocab class enums
 * (mistakes/context_gaps/prompt_issues/tool_gaps/schema_gaps) are
 * enforced HERE rather than in SQL so we can extend the vocab without a
 * migration. Unknown classes are rejected at parse time.
 *
 * Open-vocab classes turn into noisy clusters that break the Phase 2.5b
 * `improvement_candidates` rollup. Expand these enums deliberately.
 *
 * Every claim must cite one or more `evidence` ids OR a `candleIndex`
 * pointing into the post-close candle window. If the LLM cannot
 * attribute a cause, it must mark `unattributed: true` on the item; we
 * never silently invent reasons.
 */

import { z } from "zod";

// ── Closed vocabularies ───────────────────────────────────────────────

export const MISTAKE_CLASSES = [
  "premature_entry",
  "late_entry",
  "stop_too_tight",
  "stop_too_wide",
  "target_too_ambitious",
  "target_too_modest",
  "wrong_direction",
  "ignored_htf_bias",
  "ignored_news_event",
  "ignored_session_close",
  "trigger_misspecified",
  "size_too_large",
  "size_too_small",
  "missed_invalidation_signal",
  "duplicate_setup",
  "other",
] as const;
export type MistakeClass = (typeof MISTAKE_CLASSES)[number];

export const CONTEXT_GAP_CLASSES = [
  "daily_vwap_not_in_bundle",
  "weekly_open_not_in_bundle",
  "session_open_not_in_bundle",
  "news_event_not_surfaced",
  "spread_state_missing",
  "tick_volume_missing",
  "htf_swing_levels_missing",
  "ob_inventory_too_short",
  "fvg_inventory_too_short",
  "ema_stack_missing",
  "atr_missing",
  "regime_label_missing",
  "correlated_symbol_state_missing",
  "other",
] as const;
export type ContextGapClass = (typeof CONTEXT_GAP_CLASSES)[number];

export const PROMPT_ISSUE_CLASSES = [
  "ambiguous_rule",
  "contradicting_rules",
  "missing_rule",
  "rule_too_strict",
  "rule_too_lax",
  "verdict_downgrade_unclear",
  "trigger_type_documentation_unclear",
  "size_hint_documentation_unclear",
  "rationale_format_unclear",
  "other",
] as const;
export type PromptIssueClass = (typeof PROMPT_ISSUE_CLASSES)[number];

export const TOOL_GAP_CLASSES = [
  "missing_indicator_tool",
  "missing_lookback_tool",
  "missing_news_tool",
  "missing_correlation_tool",
  "tool_returned_stale_data",
  "tool_returned_partial_data",
  "tool_too_slow",
  "tool_signature_unclear",
  "other",
] as const;
export type ToolGapClass = (typeof TOOL_GAP_CLASSES)[number];

export const SCHEMA_GAP_CLASSES = [
  "envelope_field_missing",
  "envelope_field_too_loose",
  "envelope_field_too_strict",
  "lineage_payload_missing_field",
  "outcome_field_missing",
  "other",
] as const;
export type SchemaGapClass = (typeof SCHEMA_GAP_CLASSES)[number];

// ── Per-class entry shapes ────────────────────────────────────────────

const evidence = z.union([z.string(), z.number()]);

function makeClassedEntry<T extends readonly [string, ...string[]]>(classes: T) {
  return z.object({
    class: z.enum(classes),
    note: z.string().min(1).max(500),
    /** Evidence ids from the original bundle (`evidence[].id`) the claim cites. */
    evidence: z.array(evidence).default([]),
    /** Candle indexes (post-close window) the claim cites. */
    candleIndexes: z.array(z.number().int().nonnegative()).default([]),
    /** Set true when no evidence supports a definite cause; note still required. */
    unattributed: z.boolean().default(false),
  }).strict();
}

export const MistakeEntry      = makeClassedEntry(MISTAKE_CLASSES);
export const ContextGapEntry   = makeClassedEntry(CONTEXT_GAP_CLASSES);
export const PromptIssueEntry  = makeClassedEntry(PROMPT_ISSUE_CLASSES);
export const ToolGapEntry      = makeClassedEntry(TOOL_GAP_CLASSES);
export const SchemaGapEntry    = makeClassedEntry(SCHEMA_GAP_CLASSES);

export const WhatWentRightEntry = z.object({
  note: z.string().min(1).max(500),
  evidence: z.array(evidence).default([]),
  candleIndexes: z.array(z.number().int().nonnegative()).default([]),
}).strict();

// ── Top-level post-mortem envelope ────────────────────────────────────

export const Outcome = z.enum([
  "tp_hit",
  "sl_hit",
  "expired",
  "manual_close",
  "invalidated",
  // 2026-05-14: trade was trailed to break-even (or locked profit) and
  // the trail itself fired the exit. Distinct from `sl_hit` so dashboards
  // and analytics don't book BE-scratches as full -1R losses.
  "be_stop",
]);
export type Outcome = z.infer<typeof Outcome>;

export const PostMortemEnvelope = z.object({
  outcome: Outcome,
  realizedR: z.number().nullable().default(null),
  holdMinutes: z.number().int().nonnegative().nullable().default(null),
  mfe: z.number().nullable().default(null),
  mae: z.number().nullable().default(null),
  mistakes:       z.array(MistakeEntry).default([]),
  contextGaps:    z.array(ContextGapEntry).default([]),
  promptIssues:   z.array(PromptIssueEntry).default([]),
  toolGaps:       z.array(ToolGapEntry).default([]),
  schemaGaps:     z.array(SchemaGapEntry).default([]),
  whatWentRight:  z.array(WhatWentRightEntry).default([]),
  counterfactual: z.string().min(1).max(2000).nullable().default(null),
  confidence: z.number().min(0).max(1),
}).strict();

export type PostMortemEnvelope = z.infer<typeof PostMortemEnvelope>;

/**
 * Parse + validate raw LLM output. Returns a discriminated union so
 * callers can branch on success vs schema rejection without try/catch.
 */
export function parsePostMortemEnvelope(
  raw: unknown,
):
  | { ok: true; envelope: PostMortemEnvelope }
  | { ok: false; error: string }
{
  const r = PostMortemEnvelope.safeParse(raw);
  if (!r.success) {
    return { ok: false, error: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  return { ok: true, envelope: r.data };
}
