/**
 * Atlas v2 — agent envelope contract.
 *
 * The single JSON object the LLM-led agent (`runner.ts`) returns at the
 * end of a multi-turn loop. The deterministic 15-step pipeline still
 * runs to populate the initial bundle, but it no longer dictates the
 * verdict — the LLM is the trader.
 *
 * Shape goals:
 *   - Forward-looking: `armedSetups[]` are price-triggered conditions,
 *     not "enter now" instructions. `immediateAction` is the rare
 *     escape hatch when the model wants to act this bar.
 *   - Self-managed: the model can mutate or cancel its previously-armed
 *     setups via `setupMutations[]` rather than only producing fresh
 *     ones every tick.
 *   - Auditable: every claim should reference an evidence id from the
 *     initial bundle. Free-form `analysis` is allowed but should be
 *     short — the LLM's "thinking" is captured by the trace, not here.
 *   - Closed vocabularies for trigger types and uncertainty flags so
 *     the dashboard, critic, and lineage layer can group reliably.
 *
 * Versioned via `schemaVersion` so the parser can refuse anything
 * unexpected (and so prompt v2.x can evolve without silent breakage).
 */
import { z } from "zod";

// ── Closed vocabularies ────────────────────────────────────────────────

/** Direction for any setup — long or short. */
export const DIRECTION_VALUES = ["long", "short"] as const;
export type Direction = typeof DIRECTION_VALUES[number];

/**
 * Trigger types the price-watcher (Phase 2 evaluator) understands.
 * `price_touch`  — price prints at or beyond the level (wick counts).
 * `price_break`  — price trades through the level by an epsilon.
 * `close_above`  — last candle closes above the level on entry-TF.
 * `close_below`  — last candle closes below the level on entry-TF.
 */
export const TRIGGER_TYPES = [
  "price_touch",
  "price_break",
  "close_above",
  "close_below",
] as const;
export type TriggerType = typeof TRIGGER_TYPES[number];

/** Uncertainty flags the model may raise without blocking a decision. */
export const UNCERTAINTY_FLAGS = [
  "htf_ambiguous",
  "low_sample_zone",
  "late_session",
  "trend_maturity_late",
  "unusual_spread",
  "data_edge_stale",
  "low_volume_confirmation",
  "news_window_proximate",
  "regime_transition",
  // P0-5 (2026-05-14 forensics) — explicit override for the session-open
  // lockout. The agent sets this when it has independent evidence the
  // open spike is benign (e.g. macro news already digested, no pending
  // event in the window). Persistence layer honours it as a bypass.
  "event_window_ok",
] as const;
export type UncertaintyFlag = typeof UNCERTAINTY_FLAGS[number];

/** Action codes for `setupMutations[]`. */
export const MUTATION_ACTIONS = ["update", "cancel"] as const;
export type MutationAction = typeof MUTATION_ACTIONS[number];

// ── Sub-shapes ─────────────────────────────────────────────────────────

const Trigger = z.object({
  type: z.enum(TRIGGER_TYPES),
  /** Price level the trigger watches. Must be > 0. */
  level: z.number().finite().positive(),
  /**
   * Optional cushion for `price_break` to avoid wick-only triggers
   * (in price units, NOT pips). Ignored for the other types.
   */
  epsilon: z.number().finite().nonnegative().optional(),
});
export type Trigger = z.infer<typeof Trigger>;

const ArmedSetup = z.object({
  /**
   * Stable client-side id the model assigns. Reused across ticks so
   * `setupMutations[]` can target it. Format: free-form string, ≤ 40 chars,
   * MUST be unique within a single envelope.
   */
  clientSetupId: z.string().min(1).max(40),
  symbol: z.string().min(1),
  direction: z.enum(DIRECTION_VALUES),
  /**
   * @deprecated No longer used by the execution engine. Entry price IS the
   * activation level — a setup activates when a candle's range contains it:
   * candle.low <= entry <= candle.high. Works for all order types
   * (Sell Limit, Sell Stop, Buy Limit, Buy Stop). Kept optional for
   * backward compatibility with in-flight DB rows.
   */
  trigger: Trigger.optional(),
  /** Entry price. Also the activation level — setup activates when price touches this. */
  entry: z.number().finite().positive(),
  stopLoss: z.number().finite().positive(),
  takeProfit: z.number().finite().positive(),
  /** TP/SL ratio in R units. Surfaced for dashboard display + sanity. */
  riskRewardR: z.number().finite().positive(),
  /** Setup auto-cancels at this ISO timestamp if entry is never touched. */
  expiresAt: z.string().datetime(),
  /** Concise rationale ≥20 chars, ≤ 280. Cite evidence ids from the bundle.
   *  II-H (2026-06-03 forensic): floor bumped from min(1) to min(20) after
   *  one-word/dummy rationales ("test", "ok") armed real risk in #597. */
  rationale: z.string().min(20).max(280),
  /** Position sizing — lots, units, or contracts depending on instrument. */
  sizeHint: z.number().finite().positive().optional(),
});
export type ArmedSetup = z.infer<typeof ArmedSetup>;

const SetupMutation = z.object({
  /** References an existing setup (either prior `clientSetupId` or DB id as string). */
  targetId: z.string().min(1).max(64),
  action: z.enum(MUTATION_ACTIONS),
  /** Required when action="update"; ignored for "cancel".
   *  Note: `entry` cannot be changed once a setup is created. */
  patch: z
    .object({
      stopLoss: z.number().finite().positive().optional(),
      takeProfit: z.number().finite().positive().optional(),
      expiresAt: z.string().datetime().optional(),
    })
    .optional(),
  /** II-H (2026-06-03 forensic): min(20) — was min(1). */
  reason: z.string().min(20).max(280),
});
export type SetupMutation = z.infer<typeof SetupMutation>;

const ImmediateAction = z.object({
  symbol: z.string().min(1),
  direction: z.enum(DIRECTION_VALUES),
  entry: z.number().finite().positive(),
  stopLoss: z.number().finite().positive(),
  takeProfit: z.number().finite().positive(),
  riskRewardR: z.number().finite().positive(),
  /** II-H: min(20) for the same reason ArmedSetup.rationale was bumped. */
  rationale: z.string().min(20).max(280),
  sizeHint: z.number().finite().positive().optional(),
});
export type ImmediateAction = z.infer<typeof ImmediateAction>;

// ── AgentEnvelope ──────────────────────────────────────────────────────

export const AgentEnvelopeSchema = z.object({
  /** Schema version — bump on breaking change. Parser refuses unknown values. */
  schemaVersion: z.literal("atlas.v2"),

  /** Short narrative paragraph, ≤ 600 chars. */
  analysis: z.string().min(1).max(600),

  /** Rare — agent wants to enter THIS bar. Nullable / undefined when not. */
  immediateAction: ImmediateAction.nullable().optional(),

  /** Forward-looking conditional setups armed for future ticks. */
  armedSetups: z.array(ArmedSetup).max(10).default([]),

  /** Updates / cancels of previously-armed setups. */
  setupMutations: z.array(SetupMutation).max(20).default([]),

  /** Free-form short notes for the dashboard / operator. */
  managementNotes: z.array(z.string().min(1).max(200)).max(10).default([]),

  /** Closed-vocab uncertainty flags. */
  uncertaintyFlags: z.array(z.enum(UNCERTAINTY_FLAGS)).max(8).default([]),
});

export type AgentEnvelope = z.infer<typeof AgentEnvelopeSchema>;

// ── Parsing ────────────────────────────────────────────────────────────

export interface ParseSuccess {
  ok: true;
  envelope: AgentEnvelope;
}
export interface ParseFailure {
  ok: false;
  errors: string[];
  /** First-pass JSON object pre-Zod, when extraction succeeded. */
  raw?: unknown;
}
export type ParseResult = ParseSuccess | ParseFailure;

/**
 * Tolerant extractor. Pulls the first balanced `{...}` block from `text`
 * and `JSON.parse`s it. Returns null on failure — never throws.
 *
 * The LLM may surround its JSON with prose, code fences, or thinking;
 * we don't care as long as exactly one valid object exists.
 */
export function extractJsonObject(text: string): unknown | null {
  if (!text) return null;
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inStr) {
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          return JSON.parse(slice);
        } catch {
          // Keep scanning — there might be a later balanced block.
          start = -1;
        }
      }
    }
  }
  return null;
}

/**
 * Parse an LLM completion into a validated AgentEnvelope.
 *
 * Strategy:
 *   1. Extract the first balanced JSON object from `text`.
 *   2. Validate against `AgentEnvelopeSchema`.
 *   3. Enforce extra invariants Zod can't express (unique client ids).
 *
 * Returns a typed result — never throws.
 */
export function parseAgentEnvelope(text: string): ParseResult {
  const raw = extractJsonObject(text);
  if (raw === null) {
    return { ok: false, errors: ["no_json_object_found"] };
  }
  const result = AgentEnvelopeSchema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
      ),
      raw,
    };
  }
  // Enforce uniqueness of clientSetupId within the envelope.
  const seen = new Set<string>();
  for (const s of result.data.armedSetups) {
    if (seen.has(s.clientSetupId)) {
      return {
        ok: false,
        errors: [`armedSetups: duplicate clientSetupId "${s.clientSetupId}"`],
        raw,
      };
    }
    seen.add(s.clientSetupId);
  }
  return { ok: true, envelope: result.data };
}
