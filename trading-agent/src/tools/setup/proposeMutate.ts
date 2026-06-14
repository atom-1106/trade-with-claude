/**
 * Phase 0 / Stage 0.3 (2026-05-17) — MCP-callable setup proposal and
 * mutation tools.
 *
 * These two functions back the `M8_ProposeSetup` and `M9_MutateSetup` MCP
 * tools registered in `trading-agent/src/index.ts`. They wrap the pure
 * `runGateChain()` extracted in Stage 0.1 plus the existing
 * `insertSetup` / `publish` / `appendSetupLineage` side-effects from
 * `worker/agentSetupPersistence.ts`.
 *
 * Naming note: the original plan called these `M4_ProposeSetup` /
 * `M5_MutateSetup` but slots M4/M5 are already taken by the legacy
 * legacy in-memory M4/M5 state tools (removed in Stage 0.4a — see plan).
 * Promoted to M8/M9 to avoid shadowing during the transition.
 *
 * Response shapes (uniform across both tools, see plan.md Stage 0.3):
 *
 *   accept: { ok: true, setupId, clientSetupId, appliedAdjustments?,
 *             context: { symbol, direction, rr } }
 *   reject: { ok: false, reason, terminal, detail, context, suggestion? }
 *
 * `terminal:true` ⇒ the LLM should not retry this proposal in the
 * current tick (lockout, duplicate, htf_ambiguous, setup_not_mutable).
 * `terminal:false` ⇒ revise inputs and re-call (rr, stop, entry distance).
 *
 * Side-effects on accept (proposeSetup):
 *  1. `insertSetup` row with `payload.atlas:true`, `payload.source:"llm_agent_tool"`.
 *  2. `appendSetupLineage(eventKind:"created", source:"llm_agent_tool")`.
 *  3. `publish(channels.setups, {kind:"armed", ...})`.
 *
 * Side-effects on mutateSetup:
 *  - action="cancel": appendSetupLineage(eventKind:"cancelled").
 *  - action="update": appendSetupLineage(eventKind:"updated", payload:{patch}).
 *
 * Dependency injection: all DB / Redis calls go through a `Deps` object
 * that callers can override via `_setProposeMutateDeps()` so tests run
 * with neither Postgres nor Redis. The runtime defaults wire to the real
 * primitives.
 */

import type { ArmedSetup } from "../../agent/contracts/agentEnvelope.js";
import {
  runGateChain,
  type GateContext,
  type GateReason,
  type AppliedAdjustment,
} from "../../worker/gateChain.js";
import { evaluateSessionLockout } from "../../worker/sessionGuards.js";
import {
  insertSetup as realInsertSetup,
  listActiveAtlasWatchlist as realListActive,
  getSetupSummary as realGetSetupSummary,
  getSessionPnlForSymbol,
  type ActiveWatchlistSetupRow,
  type SetupSummary,
} from "../../db/queries.js";
import {
  publish as realPublish,
  channels,
  getRedis,
  getCandleTail as realGetCandleTail,
  k,
} from "../../db/redis.js";
import { appendSetupLineage as realAppendLineage } from "../../db/setupLineage.js";
import { loadConfig as realLoadConfig } from "../../config/env.js";
import { evaluateOutcome } from "../../agent/postmortem/outcomeJob.js";
import { getPool } from "../../db/timescale.js";
import { log } from "../../utils/log.js";
import {
  buildStretchAndZoneBand,
} from "../../worker/gateShapeContext.js";
import { resolveToolGateShape } from "../../worker/toolGateShapeResolve.js";
import { checkSessionFilter } from "../circuit-breakers/index.js";

// ─────────────────────────────────────────────────────────────────────────
// Dependency injection seam (so tests run without DB / Redis).
// ─────────────────────────────────────────────────────────────────────────

/** Subset of `Config` the propose/mutate tools actually read. Tests can
 *  override `loadConfig` to return this trimmed shape without needing a
 *  real TWELVEDATA_API_KEY in the env. */
export interface ProposeMutateConfig {
  MIN_RR: number;
  BLOCK_HTF_AMBIGUOUS: boolean;
  BLOCK_TREND_MATURITY_LATE_LONGS: boolean;
}

export interface ProposeMutateDeps {
  insertSetup: typeof realInsertSetup;
  listActiveAtlasWatchlist: typeof realListActive;
  getSetupSummary: typeof realGetSetupSummary;
  publish: typeof realPublish;
  appendSetupLineage: typeof realAppendLineage;
  loadConfig: () => ProposeMutateConfig;
  now: () => Date;
  /** Hot-tail OHLC reader used by the early-cancel reconciliation in
   *  `mutateSetup(action:"cancel")`. Returns up to `n` most-recent 1min
   *  candles for `symbol`. Defaults to the Redis ZSET reader. */
  getCandleTail: typeof realGetCandleTail;
  /** Stamp manual-close outcome columns on a setup. Used when an LLM
   *  cancels a `triggered_open` setup before SL/TP was hit so the
   *  loss/breakeven/partial-win is visible in P&L while status remains
   *  `cancelled` (per operator policy). Mirrors the envelope-mode
   *  `recordEarlyCancelOutcome` in `agentSetupMutations.ts`. */
  recordEarlyCancelOutcome: (
    id: number,
    cols: { outcome: "manual_close"; exitPrice: number; exitTs: Date; realizedR: number | null },
  ) => Promise<void>;
  /** Persist column-level changes (stop/target/rr/rr_current) plus a
   *  jsonb payload patch when the agent calls M9 with action='update'.
   *  Before this dep existed (pre-2026-05-18 bug), M9 updates only wrote
   *  a lineage row — the live `setups` columns kept the original arming
   *  values. The reevaluator, outcome_job, and dashboard all read the
   *  stale columns, so widened stops / moved targets were silently lost
   *  (e.g. setup #335: agent widened SL 1.16377 → 1.16405 via M9, DB kept
   *  1.16377). Mirrors the envelope-mode `updateSetup` in
   *  `agentSetupMutations.ts`. Any field passed as `null` is left
   *  unchanged via COALESCE; payload is jsonb-concat-merged. */
  updateSetupColumns: (
    id: number,
    cols: { stop?: number | null; target?: number | null; rr?: number | null },
    payloadPatch: Record<string, unknown>,
  ) => Promise<void>;
}

async function realUpdateSetupColumns(
  id: number,
  cols: { stop?: number | null; target?: number | null; rr?: number | null },
  payloadPatch: Record<string, unknown>,
): Promise<void> {
  await getPool().query(
    `UPDATE setups
        SET stop       = COALESCE($2::double precision, stop),
            target     = COALESCE($3::double precision, target),
            rr         = COALESCE($4::double precision, rr),
            rr_current = COALESCE($4::double precision, rr_current),
            payload    = COALESCE(payload, '{}'::jsonb) || $5::jsonb
      WHERE id = $1`,
    [
      id,
      cols.stop ?? null,
      cols.target ?? null,
      cols.rr ?? null,
      JSON.stringify(payloadPatch),
    ],
  );
}

async function realRecordEarlyCancelOutcome(
  id: number,
  cols: { outcome: "manual_close"; exitPrice: number; exitTs: Date; realizedR: number | null },
): Promise<void> {
  await getPool().query(
    `UPDATE setups
        SET outcome      = $2,
            exit_price   = $3,
            exit_ts      = $4,
            realized_r   = $5,
            close_source = 'manual'
      WHERE id = $1`,
    [id, cols.outcome, cols.exitPrice, cols.exitTs, cols.realizedR],
  );
}

const realDeps: ProposeMutateDeps = {
  insertSetup: realInsertSetup,
  listActiveAtlasWatchlist: realListActive,
  getSetupSummary: realGetSetupSummary,
  publish: realPublish,
  appendSetupLineage: realAppendLineage,
  loadConfig: () => realLoadConfig() as ProposeMutateConfig,
  now: () => new Date(),
  getCandleTail: realGetCandleTail,
  recordEarlyCancelOutcome: realRecordEarlyCancelOutcome,
  updateSetupColumns: realUpdateSetupColumns,
};

let depsOverride: ProposeMutateDeps | null = null;
export function _setProposeMutateDeps(d: Partial<ProposeMutateDeps> | null): void {
  depsOverride = d == null ? null : { ...realDeps, ...d };
}
function getDeps(): ProposeMutateDeps {
  return depsOverride ?? realDeps;
}

// ─────────────────────────────────────────────────────────────────────────
// Rationale / reason validator (II-H, 2026-06-03 last-30 forensic)
//
// Forensic motivation: setup #597 was armed with rationale `"test"` and
// cancelled in 3 seconds; #595 (and several earlier) carried single-word
// reasons like `"cancel"` or `"fix"` that left no audit trail. The Zod
// schema's `min(1)` was accepting these.
//
// Design constraints:
//   • NO keyword whitelist. Vocabulary differs across desks (sweep,
//     reclaim, mitigation, OB tap, displacement, …) and a hard list
//     would reject genuine compact rationales.
//   • Structural rule only: a rationale must be ≥3 distinct word-tokens
//     of length ≥2. Catches "test" (1 token), "ok ok ok" (1 distinct),
//     "tbd" (1), "long entry" (2). Lets through any 3-word phrase that
//     bothers to differentiate its tokens.
//   • Surfaced as `invalid_input, terminal:false` so the model can
//     re-propose with a real rationale rather than being hard-blocked.
//
// Exported for unit tests + reuse by the mutateSetup `reason` validator.
// ─────────────────────────────────────────────────────────────────────────

export function isRationaleStructurallyValid(
  rationale: string | null | undefined,
): { ok: true } | { ok: false; reason: string; context: Record<string, unknown> } {
  if (typeof rationale !== "string") {
    return { ok: false, reason: "not_a_string", context: { type: typeof rationale } };
  }
  const trimmed = rationale.trim();
  if (trimmed.length < 20) {
    return {
      ok: false,
      reason: "below_min_length",
      context: { length: trimmed.length, minLength: 20 },
    };
  }
  // Distinct word tokens (case-folded) of length ≥ 2. Punctuation and
  // single-character tokens (like "a", ".", "-") don't count.
  const tokens = trimmed
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
  const distinct = new Set(tokens);
  if (distinct.size < 3) {
    return {
      ok: false,
      reason: "below_min_distinct_tokens",
      context: { distinctTokens: distinct.size, minDistinct: 3 },
    };
  }
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────
// Input types
// ─────────────────────────────────────────────────────────────────────────

export interface ProposeSetupArgs {
  symbol: string;
  direction: "long" | "short";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskRewardR: number;
  rationale: string;
  /** ISO datetime; setup auto-cancels at this time if entry never touched. */
  expiresAt: string;
  /** Stable client id; defaults to `tool-${symbol}-${ts}` when omitted. */
  clientSetupId?: string;
  sizeHint?: number;
  premiseVerb?: string;
  confluenceCount?: number;
  evidenceIds?: string[];
  /** Two-sided evidence (2026-06-06): the strongest factor(s) arguing
   *  AGAINST this trade — opposing liquidity, conflicting HTF/MTF bias,
   *  momentum against, an unswept pool in the path, a nearby level that
   *  caps the target, etc. Required to arm when REQUIRE_CONTRA_EVIDENCE !==
   *  "false" so the agent commits only after weighing the other side.
   *  Captured in lineage/payload for conviction forensics. */
  contradictingEvidence?: string;
  /** When true, the LLM has reviewed and overridden the htf_ambiguous flag
   *  (e.g. with extra confluence). Mirrors the envelope's `event_window_ok`
   *  pattern. Default false ⇒ the flag still rejects. */
  overrideHtfAmbiguousReason?: string;
  /** Self-flagged HTF ambiguity. Default false. */
  htfAmbiguous?: boolean;
  /** Phase 2.7 (N1, 2026-05-17) — the resolved HTF bias for the symbol
   *  as the agent sees it this tick. When `htfAmbiguous=true` AND
   *  `confluenceCount < 3` AND `direction` contradicts `htfBias`, the
   *  N1 conditional gate fires (terminal). Pass "neutral" when the
   *  bias is genuinely flat; the conditional then requires
   *  confluenceCount >= 3 regardless of direction. */
  htfBias?: "long" | "short" | "neutral";
  /** Self-flagged late-trend. Blocks longs only. Default false. */
  trendMatureLate?: boolean;
  /** Phase 2.8 (N10, 2026-05-17) — evidence id of the fresh HTF FVG that
   *  justifies a late-trend continuation entry. When `trendMatureLate=true`
   *  AND the proposal is a trend-continuation direction (long with
   *  htfBias=long, short with htfBias=short) AND this field is missing or
   *  empty, the N10 conditional gate fires (non-terminal — the agent
   *  can cite the FVG and re-propose). */
  freshHtfFvgId?: string;
  /** Override the wall-clock lockout (e.g. on news days, mirrors
   *  envelope `event_window_ok`). Default false. */
  eventWindowOk?: boolean;
  /** Reserved for A11 (Phase 3) — passed through to lineage payload. */
  ltfMssInsideOb?: boolean;
  /** Reserved for upstream divergence gate. */
  divergenceConfirmed?: boolean;
  /** Optional run id for lineage / analyses cross-reference. When omitted
   *  a synthetic `tool-${Date.now()}` id is used. */
  runId?: string;
  /** Optional analysis row id for forensic linkage. */
  analysisId?: number;
}

export interface MutateSetupArgs {
  /** Setup id as string (DB numeric id). */
  targetId: string;
  action: "update" | "cancel";
  reason: string;
  /** Partial update for action="update". Fields not present are unchanged. */
  patch?: {
    entry?: number;
    stopLoss?: number;
    takeProfit?: number;
    riskRewardR?: number;
    expiresAt?: string;
    sizeHint?: number;
  };
  /** Phase 3 / A6 — trailing-stop anchor timeframe override. Passed through
   *  to the lineage payload; the L3 trail executor reads it. */
  trailAnchorTf?: string;
  runId?: string;
}

// ─────────────────────────────────────────────────────────────────────────
// Response types
// ─────────────────────────────────────────────────────────────────────────

export type ToolReason =
  | GateReason
  | "setup_not_mutable"
  | "setup_not_found"
  | "invalid_input"
  | "insert_failed";

export interface ToolAccept {
  ok: true;
  setupId: number;
  clientSetupId: string;
  appliedAdjustments?: AppliedAdjustment[];
  context: Record<string, unknown>;
}

export interface ToolReject {
  ok: false;
  reason: ToolReason;
  terminal: boolean;
  detail: string;
  context: Record<string, unknown>;
  suggestion?: string;
}

export type ToolResponse = ToolAccept | ToolReject;

// ─────────────────────────────────────────────────────────────────────────
// proposeSetup
// ─────────────────────────────────────────────────────────────────────────

export async function proposeSetup(args: ProposeSetupArgs): Promise<ToolResponse> {
  // Cheap input sanity. Zod schema in index.ts catches most; we re-check
  // numeric invariants the gate chain depends on.
  if (!Number.isFinite(args.entry) || args.entry <= 0
      || !Number.isFinite(args.stopLoss) || args.stopLoss <= 0
      || !Number.isFinite(args.takeProfit) || args.takeProfit <= 0
      || !Number.isFinite(args.riskRewardR) || args.riskRewardR <= 0) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: true,
      detail: "entry/stopLoss/takeProfit/riskRewardR must be positive finite numbers",
      context: { args },
    }, { toolName: "M8_ProposeSetup", symbol: args.symbol, analysisId: args.analysisId ?? null, runId: args.runId });
  }

  // II-H (2026-06-03 last-30 forensic, F21/F22): rationale sanity.
  // The Zod tool schema enforces min(20)/max(280) at registration time
  // but defence-in-depth here so direct callers (tests, scripts) can't
  // bypass. The check is structural, not keyword-based: ≥ 3 distinct
  // word-tokens of length ≥ 2. Catches "test" (1 token), "long entry"
  // (2), "ok ok ok" (1 distinct), "tbd", etc. without overfitting to
  // specific vocabulary.
  const rationaleCheck = isRationaleStructurallyValid(args.rationale);
  if (!rationaleCheck.ok) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: false,
      detail: `rationale_too_thin: ${rationaleCheck.reason}; rationales must describe the setup (price, structure, or mechanism). Got: ${JSON.stringify(args.rationale ?? "")}`,
      context: { rationale: args.rationale, ...rationaleCheck.context },
      suggestion: "Rewrite the rationale to cite at least one zone/level/sweep/imbalance with numeric context (e.g. 'Long limit at 1.0850 OB low after sweep of 1.0840 LOD; target 4h FVG fill at 1.0890').",
    }, { toolName: "M8_ProposeSetup", symbol: args.symbol, analysisId: args.analysisId ?? null, runId: args.runId });
  }

  // I-D (2026-06-03 last-30 forensic, F5): tool proposals must cite at
  // least one evidence id. Pre-fix tools-mode hardcoded grade='A' on
  // every persisted row, so the row would land in the dashboard as
  // A-grade even when the LLM didn't carry any evidence. The structural
  // expectation is that ANY M8 proposal references at least one
  // bundle-derived evidence row (zone, OB, FVG, swing, sweep, vwap, …).
  // Empty array ⇒ revisable rejection so the model can re-call with
  // proper citations rather than a hard terminal block.
  if (!Array.isArray(args.evidenceIds) || args.evidenceIds.length === 0) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: false,
      detail: "evidence_missing: M8_ProposeSetup requires evidenceIds[] with ≥1 bundle row id (zone/OB/FVG/swing/sweep/vwap/...). Empty arrays land as A-grade rows with no audit trail.",
      context: { evidenceIds: args.evidenceIds ?? null },
      suggestion: "Pass evidenceIds: [<id1>, <id2>, ...] referencing the rows in the agent bundle that justify the setup. At minimum cite the zone/level you're trading at and the invalidation level for your stop.",
    }, { toolName: "M8_ProposeSetup", symbol: args.symbol, analysisId: args.analysisId ?? null, runId: args.runId });
  }

  // Two-sided evidence (2026-06-06) — conviction gate. A desk trader names
  // what argues AGAINST the trade and commits only when the supporting case
  // clearly outweighs it. Forensic motivation: the last-60 cohort had ZERO
  // TP hits and a manual_close epidemic partly because entries were
  // one-sided (confluence-only, no opposing-case weighing) — low-conviction
  // fills that then get bailed at the first wobble. Require a structurally
  // real `contradictingEvidence` string to arm (same ≥3-token check as the
  // rationale). Non-terminal so the agent adds it and re-proposes mid-turn.
  // Tunable off via REQUIRE_CONTRA_EVIDENCE=false.
  if (process.env.REQUIRE_CONTRA_EVIDENCE !== "false") {
    const contra = isRationaleStructurallyValid(args.contradictingEvidence ?? "");
    if (!contra.ok) {
      return recordToolRejection({
        ok: false,
        reason: "invalid_input",
        terminal: false,
        detail: `contradicting_evidence_missing: name the strongest factor(s) arguing AGAINST this ${args.direction} (opposing pool/level, conflicting HTF, momentum against, unswept liquidity in the path) and why support outweighs it. ${contra.reason}`,
        context: { contradictingEvidence: args.contradictingEvidence ?? null },
        suggestion: "Pass contradictingEvidence: '<the other side>' — e.g. 'unswept sellside lp_4 ~12 pips below entry could magnet price through the stop first; outweighed by 4h demand z_2 + bullish MSS + London sweep-reclaim'. If contradiction >= support, do NOT arm — add a watch: line instead.",
      }, { toolName: "M8_ProposeSetup", symbol: args.symbol, analysisId: args.analysisId ?? null, runId: args.runId });
    }
  }

  const deps = getDeps();
  const cfg = deps.loadConfig();
  const clientSetupId = args.clientSetupId
    ?? `tool-${args.symbol.replace(/[^A-Za-z0-9]/g, "")}-${deps.now().getTime()}`;
  const runId = args.runId ?? `tool-${deps.now().getTime()}`;

  // Build the ArmedSetup the gate chain consumes.
  const armed: ArmedSetup = {
    clientSetupId,
    symbol: args.symbol,
    direction: args.direction,
    entry: args.entry,
    stopLoss: args.stopLoss,
    takeProfit: args.takeProfit,
    riskRewardR: args.riskRewardR,
    expiresAt: args.expiresAt,
    rationale: args.rationale,
    sizeHint: args.sizeHint,
  };

  // Active-direction snapshot. Best-effort: a DB failure means no guard
  // (matches persistArmedSetups behaviour).
  let active: ActiveWatchlistSetupRow[] = [];
  try {
    active = await deps.listActiveAtlasWatchlist(args.symbol, 50);
  } catch (err) {
    log.warn("proposeSetup: active-watchlist prefetch failed", {
      symbol: args.symbol, error: (err as Error).message,
    });
  }
  const activeDirections = new Set<"long" | "short">();
  const directionLastTsMs: Partial<Record<"long" | "short", number>> = {};
  // Phase 1 (2026-05-17): per-direction id of the most-recent active setup,
  // surfaced in P4 duplicate context so the rejection points at the row
  // the agent should call M9_MutateSetup against.
  const directionActiveSetupId: Partial<Record<"long" | "short", number>> = {};
  for (const r of active) {
    if (r.direction === "long" || r.direction === "short") {
      activeDirections.add(r.direction);
      const tsMs = Date.parse(r.ts);
      if (Number.isFinite(tsMs)) {
        const prev = directionLastTsMs[r.direction] ?? 0;
        if (tsMs > prev) {
          directionLastTsMs[r.direction] = tsMs;
          directionActiveSetupId[r.direction] = r.id;
        }
      } else if (directionActiveSetupId[r.direction] == null) {
        directionActiveSetupId[r.direction] = r.id;
      }
    }
  }

  // Session-open lockout uses current wall-clock. Override flag lets the
  // model bypass on news days (parity with envelope `event_window_ok`).
  const lockout = evaluateSessionLockout(deps.now(), Boolean(args.eventWindowOk));

  // htf_ambiguous handling. If model passes overrideHtfAmbiguousReason,
  // the block is suppressed (recorded in lineage for audit).
  const hasHtfAmbiguous = Boolean(args.htfAmbiguous);
  const blockHtfAmbiguous = cfg.BLOCK_HTF_AMBIGUOUS && !args.overrideHtfAmbiguousReason;

  // T12 (2026-05-21) — load the live tick's gate-shape snapshot written
  // by tick.ts before agent invocation. Hydrates spot / atr1m and the
  // R3/R4 stretch+zone-band helpers so auto-shaping fires the same way
  // it does in envelope mode. A miss (legacy worker, slow Redis, etc.)
  // falls back to the previous empty/null context.
  const shape = await resolveToolGateShape(args.symbol);
  const { stretchCandidates: _stretchCandidates, findZoneBand: _findZoneBand, lookupRef: _lookupRef } =
    shape
      ? buildStretchAndZoneBand(shape.evidence, shape.htfHighs, shape.htfLows)
      : { stretchCandidates: [] as number[], findZoneBand: ((_: number) => null) as (entry: number) => { high: number; low: number } | null, lookupRef: ((_id: string) => null) as (id: string) => { kind: string; role: string; price: number; high: number; low: number } | null };

  const ctx: GateContext = {
    symbol: args.symbol,
    lockout,
    hasHtfAmbiguous,
    hasTrendMatureLate: Boolean(args.trendMatureLate),
    // Phase 2.7/2.8 (2026-05-17): tools-mode supplies these so the N1/N10
    // conditionals fire instead of the legacy P2/P3 flat blocks.
    htfBias: args.htfBias ?? null,
    confluenceCount: typeof args.confluenceCount === "number" ? args.confluenceCount : null,
    freshHtfFvgId: args.freshHtfFvgId ?? null,
    blockHtfAmbiguous,
    blockTrendMatureLateLongs: cfg.BLOCK_TREND_MATURITY_LATE_LONGS,
    activeDirections,
    envelopeDirections: new Set(),
    directionLastTsMs,
    directionActiveSetupId,
    minRr: cfg.MIN_RR,
    configuredMinRr: cfg.MIN_RR,
    minStopDistance: null,
    spot: shape?.spot ?? null,
    atr1m: shape?.atr1m ?? null,
    // T12 (2026-05-21): R3/R4 candidates derived from the same bundle the
    // envelope path uses. Prior to this fix tools-mode hardcoded these
    // to empty/null and R3 auto-stretch / R4 deepen-entry could not fire.
    stretchCandidates: _stretchCandidates,
    findZoneBand: _findZoneBand,
    // I3/I4/I9 (2026-05-30 forensic) — evidence lookup for premise &
    // zone-role checks. Falls back to () => null when no shape snapshot.
    lookupRef: _lookupRef,
    // I12 (2026-05-30 forensic) — soft regime veto when planned RR ≥ 4
    // and stop is tight. Off by default; flip on via env when ready.
    regimeSoftenHighRr: process.env.GATE_REGIME_SOFTEN_HIGH_RR === "true",
    // gateOp defaults to "create" for fresh proposals.
    gateOp: "create",
    // E2 circuit breaker (Phase 6, 2026-05-17). Disabled in tools mode:
    // the M8_ProposeSetup / M9_MutateSetup path is reached only after the
    // agent has deliberated, and tooling tests inject a trimmed config.
    // The envelope/persistArmedSetups path is where the breaker fires.
    recentLossCount: 0,
    circuitBreakerLossThreshold: 0,
    circuitBreakerWindowHours: 2,
    now: () => deps.now().getTime(),
  };

  // ── M2 / L1 (audit-fix-plan-may26): session-level early rejects ─────
  // M2 (realized-R floor) remains behind GATE_STRICT_V1 — it's cohort-
  // disruptive when newly enabled. L1 (dead-session) was upgraded to
  // default-on by I6 (30-setup forensic 2026-05-30): proposals into dead
  // sessions accounted for ~10% of S522-S551 cancels with zero good
  // outcomes. Keeping it strict-flagged created the cluster.
  if (process.env.GATE_STRICT_V1 === "true") {
    try {
      const pnl = await getSessionPnlForSymbol(args.symbol);
      const closedTotal = (pnl?.closedWins ?? 0) + (pnl?.closedLosses ?? 0);
      if (typeof pnl?.realizedR === "number" && pnl.realizedR <= -2 && closedTotal >= 3) {
        return recordToolRejection({
          ok: false,
          reason: "session_realized_r_floor",
          terminal: true,
          detail: `session_realized_r_floor: symbol realizedR=${pnl.realizedR.toFixed(2)}R across ${closedTotal} closed trades today (floor=-2R, n>=3); halting new arms`,
          context: { symbol: args.symbol, realizedR: pnl.realizedR, closedTotal, openCount: pnl.openCount },
          suggestion: "Wait until next UTC day or until the symbol's session pnl recovers above -2R.",
        }, { toolName: "M8_ProposeSetup", symbol: args.symbol, clientSetupId, analysisId: args.analysisId ?? null, runId });
      }
    } catch (err) {
      log.warn("proposeSetup: M2 session-pnl prefetch failed", {
        symbol: args.symbol, error: (err as Error).message,
      });
    }
  }
  // L1 dead-session check: default-on (I6, 2026-05-30). Set
  // GATE_DISABLE_DEAD_SESSION=true to revert.
  if (process.env.GATE_DISABLE_DEAD_SESSION !== "true") {
    try {
      const nowDate = deps.now();
      const dayNames = [
        "sunday", "monday", "tuesday", "wednesday",
        "thursday", "friday", "saturday",
      ];
      const sess = checkSessionFilter({
        symbol: args.symbol,
        currentTimeUTC: nowDate.toISOString(),
        tradingDay: dayNames[nowDate.getUTCDay()],
      });
      if (sess.sessionQuality === "dead") {
        return recordToolRejection({
          ok: false,
          reason: "dead_session_arm_blocked",
          terminal: true,
          detail: `dead_session_arm_blocked: session=${sess.currentSession}, quality=dead; arms paused until acceptable+ session opens`,
          context: { symbol: args.symbol, session: sess.currentSession, sessionQuality: sess.sessionQuality, inKillZone: sess.inKillZone },
          suggestion: "Wait for London or NewYork session liquidity before re-proposing.",
        }, { toolName: "M8_ProposeSetup", symbol: args.symbol, clientSetupId, analysisId: args.analysisId ?? null, runId });
      }
    } catch (err) {
      log.warn("proposeSetup: L1 session-quality check failed", {
        symbol: args.symbol, error: (err as Error).message,
      });
    }
  }

  const result = runGateChain(armed, ctx);

  if (!result.ok) {
    return recordToolRejection({
      ok: false,
      reason: result.reason,
      terminal: result.terminal,
      detail: result.message,
      context: { symbol: args.symbol, direction: args.direction, ...result.context },
      suggestion: suggestionForReason(result.reason),
    }, { toolName: "M8_ProposeSetup", symbol: args.symbol, clientSetupId, analysisId: args.analysisId ?? null, runId });
  }

  // Accept path: persist + publish + lineage.
  const accepted = result.accepted;
  const adjustments = result.appliedAdjustments;
  let setupId: number;
  try {
    setupId = await deps.insertSetup({
      symbol: args.symbol,
      grade: "A", // Tool-proposed setups assume the LLM gated quality upstream.
      direction: accepted.direction,
      entry: accepted.entry,
      stop: accepted.stopLoss,
      target: accepted.takeProfit,
      rr: accepted.riskRewardR,
      trade_class: args.premiseVerb ?? null,
      payload: {
        atlas: true,
        source: "llm_agent_tool",
        toolName: "M8_ProposeSetup",
        clientSetupId,
        rationale: accepted.rationale,
        evidenceIds: args.evidenceIds ?? [],
        contradictingEvidence: args.contradictingEvidence ?? null,
        premiseVerb: args.premiseVerb ?? null,
        confluenceCount: args.confluenceCount ?? null,
        expiresAt: accepted.expiresAt,
        sizeHint: accepted.sizeHint ?? null,
        appliedAdjustments: adjustments,
        ltfMssInsideOb: args.ltfMssInsideOb ?? null,
        divergenceConfirmed: args.divergenceConfirmed ?? null,
        overrideHtfAmbiguousReason: args.overrideHtfAmbiguousReason ?? null,
        runId,
        analysisId: args.analysisId ?? null,
        originalRisk: Math.abs(accepted.entry - accepted.stopLoss),
        initialStop: accepted.stopLoss,
      },
    });
  } catch (err) {
    const detail = (err as Error).message ?? String(err);
    return recordToolRejection({
      ok: false,
      reason: "insert_failed",
      terminal: false,
      detail,
      context: { symbol: args.symbol, clientSetupId },
    }, { toolName: "M8_ProposeSetup", symbol: args.symbol, clientSetupId, analysisId: args.analysisId ?? null, runId });
  }

  // Lineage. Fire-and-forget per existing pattern: helper never throws.
  void deps.appendSetupLineage({
    setupId,
    eventKind: "created",
    runId,
    source: "llm_agent_tool",
    payload: {
      symbol: args.symbol,
      clientSetupId,
      direction: accepted.direction,
      entry: accepted.entry,
      stopLoss: accepted.stopLoss,
      takeProfit: accepted.takeProfit,
      riskRewardR: accepted.riskRewardR,
      expiresAt: accepted.expiresAt,
      rationale: accepted.rationale,
      sizeHint: accepted.sizeHint ?? null,
      appliedAdjustments: adjustments,
      premiseVerb: args.premiseVerb ?? null,
      contradictingEvidence: args.contradictingEvidence ?? null,
      analysisId: args.analysisId ?? null,
      extras: {
        gateChain: {
          adjustmentsApplied: adjustments.map((a) => ({
            kind: a.kind,
            detail: a.detail,
          })),
        },
      },
    },
  });

  void import("../../broker/brokerService.js").then(({ brokerService }) => {
    void brokerService.placeForSetup(setupId).catch(() => {});
  });

  // Publish for dashboard/SSE bridge.
  try {
    await deps.publish(channels.setups, {
      kind: "armed",
      source: "llm_agent_tool",
      id: setupId,
      symbol: args.symbol,
      clientSetupId,
      direction: accepted.direction,
      entry: accepted.entry,
      stop: accepted.stopLoss,
      target: accepted.takeProfit,
      rr: accepted.riskRewardR,
      expiresAt: accepted.expiresAt,
      rationale: accepted.rationale,
      analysisId: args.analysisId ?? null,
      runId,
    });
  } catch (pubErr) {
    // Non-fatal: row is in the DB.
    log.warn("proposeSetup: publish failed", {
      symbol: args.symbol, clientSetupId, error: (pubErr as Error).message,
    });
  }

  return {
    ok: true,
    setupId,
    clientSetupId,
    appliedAdjustments: adjustments.length > 0 ? adjustments : undefined,
    context: {
      symbol: args.symbol,
      direction: accepted.direction,
      rr: accepted.riskRewardR,
      entry: accepted.entry,
      stopLoss: accepted.stopLoss,
      takeProfit: accepted.takeProfit,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// mutateSetup
// ─────────────────────────────────────────────────────────────────────────

export async function mutateSetup(args: MutateSetupArgs): Promise<ToolResponse> {
  const deps = getDeps();
  const runId = args.runId ?? `tool-${deps.now().getTime()}`;
  const setupIdNum = Number(args.targetId);
  if (!Number.isInteger(setupIdNum) || setupIdNum <= 0) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: true,
      detail: `targetId must be a positive integer setup id, got: ${args.targetId}`,
      context: { targetId: args.targetId },
    }, { toolName: "M9_MutateSetup", clientSetupId: String(args.targetId), runId });
  }
  // II-H (2026-06-03): same structural validator the proposeSetup
  // rationale uses. M9 rejection-with-`reason: "fix"` was a recurring
  // postmortem complaint (#605, #611) — the lineage row carries the
  // string verbatim into the dashboard and has zero diagnostic value.
  const reasonCheck = isRationaleStructurallyValid(args.reason);
  if (!reasonCheck.ok) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: false,
      detail: `reason_too_thin: ${reasonCheck.reason}; mutate reasons must describe what changed and why. Got: ${JSON.stringify(args.reason ?? "")}`,
      context: { reason: args.reason, ...reasonCheck.context },
      suggestion: "Rewrite the reason to describe what level/structure invalidated the prior plan and what the patch is meant to achieve (e.g. 'tighten SL to 1.0843 above retest; price reclaimed range high so original 1.0838 SL is no longer protected').",
    }, { toolName: "M9_MutateSetup", clientSetupId: String(setupIdNum), runId });
  }
  let summary: SetupSummary | null = null;
  try {
    summary = await deps.getSetupSummary(setupIdNum);
  } catch (err) {
    return recordToolRejection({
      ok: false,
      reason: "setup_not_found",
      terminal: true,
      detail: `lookup failed: ${(err as Error).message}`,
      context: { targetId: setupIdNum },
    }, { toolName: "M9_MutateSetup", clientSetupId: String(setupIdNum), runId });
  }
  if (!summary) {
    return recordToolRejection({
      ok: false,
      reason: "setup_not_found",
      terminal: true,
      detail: `no setup with id ${setupIdNum}`,
      context: { targetId: setupIdNum },
    }, { toolName: "M9_MutateSetup", clientSetupId: String(setupIdNum), runId });
  }
  // Mutability: only `armed` and `triggered_open` are live. Anything else
  // is terminal — closes the silent-fail audit gap (was issue B1).
  if (summary.status !== "armed" && summary.status !== "triggered_open") {
    return recordToolRejection({
      ok: false,
      reason: "setup_not_mutable",
      terminal: true,
      detail: `setup ${setupIdNum} is in status '${summary.status}', no longer mutable`,
      context: { targetId: setupIdNum, currentStatus: summary.status },
    }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
  }

  if (args.action === "cancel") {
    // Stage 0.4f (2026-05-18): early-cancel reconciliation. When the
    // agent cancels a `triggered_open` setup the row was carrying live
    // exposure — leaving exit_price / realized_r NULL hides the P&L on
    // the dashboard (#315 surfaced this: cancelled-in-loss showed RR='-'
    // instead of a negative value).
    //
    // Schema invariant from migration 012 (`setups_cancelled_no_realized`):
    // a row with status='cancelled' must have realized_r=NULL AND
    // outcome=NULL. So an agent-initiated bail-out on a triggered_open
    // row maps to lineage event_kind='closed' (status→closed,
    // outcome=manual_close, realized_r populated) — NOT 'cancelled'. The
    // dashboard distinguishes via outcome+close_source. Armed setups
    // (no live exposure) still use 'cancelled' since there's no P&L to
    // record.
    //
    // Also mirror the envelope-mode safety check: if SL/TP was already
    // breached after trigger, reject so the outcome_job books the
    // proper closed/sl_hit|tp_hit row at the actual breach price.
    let earlyCancelOutcome: {
      exitPrice: number;
      realizedR: number | null;
      exitCandleTs: string | Date;
      originalRisk: number;
    } | null = null;
    let useClosedEventKind = false;
    if (summary.status === "triggered_open") {
      const dirNorm = summary.direction ? String(summary.direction).toLowerCase() : null;
      const entry = summary.currentEntry ?? summary.entry;
      const stop = summary.currentStop ?? summary.stop;
      const target = summary.currentTarget ?? summary.target;
      const originalRisk =
        entry != null && stop != null ? Math.abs(entry - stop) : null;
      const triggeredAtMs = summary.triggeredAt ? Date.parse(summary.triggeredAt) : NaN;

      if (
        dirNorm != null &&
        (dirNorm === "long" || dirNorm === "short") &&
        entry != null &&
        stop != null &&
        target != null &&
        originalRisk != null &&
        originalRisk > 0 &&
        Number.isFinite(triggeredAtMs)
      ) {
        let candles: Array<{ open: number; high: number; low: number; close: number; timestamp: string | Date }> = [];
        try {
          candles = await deps.getCandleTail(summary.symbol, "1min", 240);
        } catch (e) {
          log.warn("mutateSetup: candle tail fetch failed", {
            setupId: setupIdNum, error: (e as Error).message,
          });
        }

        // Sweep candles strictly AFTER the trigger candle. evaluateOutcome
        // returns the first SL/TP breach for this row+candle, or null.
        let alreadyHit: { outcome: string; exitPrice: number; at: string | Date } | null = null;
        const evalRow = {
          direction: dirNorm as "long" | "short",
          entry,
          stop,
          target,
          payload: null,
        };
        for (const c of candles) {
          const ts = Date.parse(String(c.timestamp));
          if (!Number.isFinite(ts) || ts <= triggeredAtMs) continue;
          const ev = evaluateOutcome(evalRow, c as never, originalRisk);
          if (ev) {
            alreadyHit = { outcome: ev.outcome, exitPrice: ev.exitPrice, at: c.timestamp };
            break;
          }
        }

        if (alreadyHit) {
          return recordToolRejection({
            ok: false,
            reason: "setup_not_mutable",
            terminal: true,
            detail:
              `outcome_already_realized: ${alreadyHit.outcome} at ${String(alreadyHit.at)} ` +
              `(price ${alreadyHit.exitPrice}); outcome_job will close it`,
            context: {
              targetId: setupIdNum,
              currentStatus: summary.status,
              breach: alreadyHit,
            },
          }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
        }

        // Compute manual_close fill at latest candle's close. Direction-aware
        // realised R: long → (exit-entry)/risk; short → (entry-exit)/risk.
        const latest = candles.length ? candles[candles.length - 1] : null;
        if (latest != null) {
          const exitPrice = latest.close;
          const isLong = dirNorm === "long";
          const realizedR = isLong
            ? (exitPrice - entry) / originalRisk
            : (entry - exitPrice) / originalRisk;
          try {
            await deps.recordEarlyCancelOutcome(setupIdNum, {
              outcome: "manual_close",
              exitPrice,
              exitTs: deps.now(),
              realizedR: +realizedR.toFixed(4),
            });
            earlyCancelOutcome = {
              exitPrice,
              realizedR: +realizedR.toFixed(4),
              exitCandleTs: latest.timestamp,
              originalRisk,
            };
            useClosedEventKind = true;
            log.info("mutateSetup.cancel.early_close_recorded", {
              setupId: setupIdNum,
              symbol: summary.symbol,
              exitPrice,
              realizedR: +realizedR.toFixed(4),
            });
          } catch (e) {
            // Non-fatal: still proceed with the cancel so status flips.
            log.warn("mutateSetup.cancel.early_close_record_failed", {
              setupId: setupIdNum, error: (e as Error).message,
            });
          }
        } else {
          log.warn("mutateSetup.cancel.early_close_skipped", {
            setupId: setupIdNum, reason: "no_candle_tail_available",
          });
        }
      } else {
        log.warn("mutateSetup.cancel.early_close_skipped", {
          setupId: setupIdNum,
          reason: "missing_direction_entry_stop_target_or_triggeredAt",
        });
      }
    }

    // I11 (2026-05-30 forensic): wasted_proposal_cycle telemetry. When
    // a setup is cancelled within 60s of arming AND was never triggered,
    // tag the lineage payload so critic/dashboard can aggregate the
    // "agent-flip-flopping" cohort (S533/S540 classes from the 30-setup
    // review).
    let wastedProposalCycle = false;
    let proposalLifespanMs: number | null = null;
    if (
      summary.status === "armed"
      && typeof summary.armedAt === "string"
      && summary.armedAt.length > 0
    ) {
      const armedMs = Date.parse(summary.armedAt);
      if (Number.isFinite(armedMs)) {
        proposalLifespanMs = deps.now().getTime() - armedMs;
        if (proposalLifespanMs >= 0 && proposalLifespanMs < 60_000) {
          wastedProposalCycle = true;
          log.warn("mutateSetup.cancel.wasted_proposal_cycle", {
            setupId: setupIdNum,
            symbol: summary.symbol,
            lifespanMs: proposalLifespanMs,
            reason: args.reason,
          });
        }
      }
    }

    void deps.appendSetupLineage({
      setupId: setupIdNum,
      eventKind: useClosedEventKind ? "closed" : "cancelled",
      runId,
      source: "llm_agent_tool",
      payload: {
        reason: args.reason,
        toolName: "M9_MutateSetup",
        priorStatus: summary.status,
        // When this is a closed-via-manual-bailout lineage row, record
        // the cancel intent + outcome so dashboards/UI can label it
        // "Cancelled (manual close)" while the status column reads "closed".
        cancelIntent: useClosedEventKind ? args.reason : null,
        earlyCancelOutcome,
        wastedProposalCycle,
        proposalLifespanMs,
    },
  });

  void import("../../broker/brokerService.js").then(({ brokerService }) => {
    if (useClosedEventKind) {
      void brokerService.closeForSetup(setupIdNum, args.reason);
    } else {
      void brokerService.cancelForSetup(setupIdNum, args.reason);
    }
  });

  try {
    await deps.publish(channels.setups, {
      kind: useClosedEventKind ? "closed" : "cancelled",
        source: "llm_agent_tool",
        id: setupIdNum,
        symbol: summary.symbol,
        reason: args.reason,
        outcome: useClosedEventKind ? "manual_close" : null,
        realizedR: earlyCancelOutcome?.realizedR ?? null,
        exitPrice: earlyCancelOutcome?.exitPrice ?? null,
        runId,
      });
    } catch (pubErr) {
      log.warn("mutateSetup: cancel publish failed", {
        setupId: setupIdNum, error: (pubErr as Error).message,
      });
    }
    return {
      ok: true,
      setupId: setupIdNum,
      clientSetupId: String(setupIdNum),
      context: {
        action: "cancel",
        symbol: summary.symbol,
        priorStatus: summary.status,
        newStatus: useClosedEventKind ? "closed" : "cancelled",
        reason: args.reason,
        earlyCancelOutcome,
      },
    };
  }

  // action === "update"
  if (!args.patch || Object.keys(args.patch).length === 0) {
    return recordToolRejection({
      ok: false,
      reason: "invalid_input",
      terminal: true,
      detail: "action='update' requires a non-empty patch",
      context: { targetId: setupIdNum },
    }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
  }

  // Stage 0.4d (2026-05-17): re-gate the merged setup so a trailed patch
  // can't silently drop below MIN_RR. Closes the gap noted in the Stage
  // 0.3 deferred list. Re-gating scope is deliberately narrow:
  //  - duplicate/direction-conflict gates are skipped (passing empty
  //    activeDirections/envelopeDirections/directionLastTsMs) because
  //    this setup IS in the active set and would otherwise reject itself.
  //  - lockout/htf_ambiguous/trend_maturity gates are skipped (no clock
  //    or self-flag input on a mutation) — patches don't carry those.
  //  - stop_too_tight / entry_too_far are skipped (no spot/atr context
  //    available on the mutation call site).
  //  - rr_below_threshold IS evaluated against the merged values — this
  //    is the silent-drop case the gate exists to catch.
  const mergedDirection = (summary.direction === "long" || summary.direction === "short")
    ? summary.direction
    : args.patch?.entry !== undefined && args.patch?.stopLoss !== undefined
      ? (args.patch.entry > args.patch.stopLoss ? "long" : "short")
      : "long"; // fallback; RR check uses absolute distances so direction sign is cosmetic.
  const baseEntry = summary.currentEntry ?? summary.entry;
  const baseStop = summary.currentStop ?? summary.stop;
  const baseTarget = summary.currentTarget ?? summary.target;
  const baseRr = summary.currentRR ?? summary.rr;
  const mergedEntry = args.patch.entry ?? baseEntry;
  const mergedStop = args.patch.stopLoss ?? baseStop;
  const mergedTarget = args.patch.takeProfit ?? baseTarget;
  const mergedRr = args.patch.riskRewardR ?? baseRr;
  // Only run the chain when we have enough numeric inputs. Missing
  // entry/stop/target on the DB row (legacy data) → skip re-gate.
  if (
    typeof mergedEntry === "number" && Number.isFinite(mergedEntry) && mergedEntry > 0 &&
    typeof mergedStop === "number" && Number.isFinite(mergedStop) && mergedStop > 0 &&
    typeof mergedTarget === "number" && Number.isFinite(mergedTarget) && mergedTarget > 0 &&
    typeof mergedRr === "number" && Number.isFinite(mergedRr) && mergedRr > 0
  ) {
    const cfg = deps.loadConfig();
    const mergedArmed: ArmedSetup = {
      clientSetupId: String(setupIdNum),
      symbol: summary.symbol,
      direction: mergedDirection,
      entry: mergedEntry,
      stopLoss: mergedStop,
      takeProfit: mergedTarget,
      riskRewardR: mergedRr,
      expiresAt: args.patch.expiresAt ?? summary.expiresAt ?? new Date(deps.now().getTime() + 60 * 60_000).toISOString(),
      rationale: `mutate:${args.reason}`,
      sizeHint: args.patch.sizeHint ?? undefined,
    };
    // T12 (2026-05-21) — also hydrate auto-shaping context on the
    // re-gate path so M9 patches can benefit from R3/R4/R8 the same
    // way M8 proposals do.
    const mutateShape = await resolveToolGateShape(summary.symbol);
    const { stretchCandidates: _mutateStretch, findZoneBand: _mutateFindZoneBand, lookupRef: _mutateLookupRef } =
      mutateShape
        ? buildStretchAndZoneBand(mutateShape.evidence, mutateShape.htfHighs, mutateShape.htfLows)
        : { stretchCandidates: [] as number[], findZoneBand: ((_: number) => null) as (entry: number) => { high: number; low: number } | null, lookupRef: ((_id: string) => null) as (id: string) => { kind: string; role: string; price: number; high: number; low: number } | null };
    // II-F / F-5 (2026-06-05 fix-effectiveness) — patch-scope re-gating.
    // The entry-distance gates (P7 entry_too_far, I3 entry_wrong_side)
    // judge the limit against the CURRENT spot. On a patch that does not
    // move `entry` — a TP nudge, an expiry shift, or ANY change to an
    // already-filled (`triggered_open`) row — the entry geometry is
    // historical, so re-checking it against a since-moved spot is
    // definitionally wrong. #620/#621 were valid TP-only patches
    // false-rejected as entry_wrong_side / target_runaway and stranded
    // at their arming TP. Feed spot/atr1m (the only inputs those gates
    // read) ONLY when the agent is actively MOVING the entry on a
    // not-yet-filled armed row; otherwise null them so the entry-side
    // gates no-op while P5 (RR floor) and P6 (stop_too_tight, via
    // minStopDistance) still run on the fields that DID change.
    const entryBeingMoved = args.patch.entry !== undefined && summary.status !== "triggered_open";
    const mutateCtx: GateContext = {
      symbol: summary.symbol,
      lockout: { blocked: false, window: null, message: "", minutesUntilUnlock: null },
      hasHtfAmbiguous: false,
      hasTrendMatureLate: false,
      htfBias: null,
      confluenceCount: null,
      freshHtfFvgId: null,
      blockHtfAmbiguous: false,
      blockTrendMatureLateLongs: false,
      activeDirections: new Set(),       // self-exclusion (would self-reject otherwise)
      envelopeDirections: new Set(),
      directionLastTsMs: {},
      directionActiveSetupId: {},
      minRr: cfg.MIN_RR,
      configuredMinRr: cfg.MIN_RR,
      // T12 (2026-06-01) — populate from snapshot so P6 stop_too_tight
      // fires on SL-tighten patches that drop below the noise floor.
      // S563 failure mode: agent tightened SL to 86pts above sweep,
      // got stopped on routine volatility, lost +1.50R MFE for −0.57R.
      // Pre-T12 this was hardcoded null (gate silently no-op'd).
      minStopDistance: mutateShape?.minStopDistance ?? null,
      spot: entryBeingMoved ? (mutateShape?.spot ?? null) : null,
      atr1m: entryBeingMoved ? (mutateShape?.atr1m ?? null) : null,
      // T12 (2026-05-21) — same bundle-derived auto-shaping context the
      // propose path uses; lets R3/R4/R8 fire on patches as well.
      stretchCandidates: _mutateStretch,
      findZoneBand: _mutateFindZoneBand,
      // I3/I4/I9 (2026-05-30) — wired on the re-gate path too.
      lookupRef: _mutateLookupRef,
      regimeSoftenHighRr: process.env.GATE_REGIME_SOFTEN_HIGH_RR === "true",
      // I8 (2026-05-30 forensic) — when re-gating an in-flight setup,
      // skip RR-floor enforcement so expiry shifts/TP nudges aren't
      // forced to inflate TP and produce `rule_too_strict` PM findings.
      gateOp: summary.status === "triggered_open" ? "update_in_profit" : "create",
      recentLossCount: 0,
      circuitBreakerLossThreshold: 0,
      circuitBreakerWindowHours: 2,
      now: () => deps.now().getTime(),
    };
    const reGateResult = runGateChain(mergedArmed, mutateCtx);
    if (!reGateResult.ok) {
      return recordToolRejection({
        ok: false,
        reason: reGateResult.reason,
        terminal: reGateResult.terminal,
        detail: reGateResult.message,
        context: {
          targetId: setupIdNum,
          symbol: summary.symbol,
          direction: mergedDirection,
          merged: { entry: mergedEntry, stopLoss: mergedStop, takeProfit: mergedTarget, riskRewardR: mergedRr },
          priorRr: baseRr,
          ...reGateResult.context,
        },
        suggestion: suggestionForReason(reGateResult.reason),
      }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
    }
  }

  // Bug-fix 2026-05-18: persist the patch to the `setups` columns so the
  // reevaluator / outcome_job / dashboard see the agent's actual current
  // risk parameters. Previously only a lineage row was written and the
  // columns kept their arming values (silent drift; see #335).
  //
  // Mirrors envelope-mode logic in `worker/agentSetupMutations.ts`:
  //  1. SL-widen guard — reject patches that move the stop *away* from
  //     entry on a `triggered_open` setup (long: lower stop; short:
  //     higher stop). Widening live risk is forbidden.
  //  2. BE-stamp — when the patched stop lands within 1bp of entry,
  //     stamp `payload.beTrailedAt + slLocked:true` so the outcome
  //     evaluator books it as `be_stop` not `sl_hit`.
  //  3. RR recompute — sign-aware. When the new stop has crossed entry
  //     (locked-profit), surface rr=0 + payload.slLocked=true +
  //     payload.lockedR relative to original planned risk.
  //  4. Payload patch — flat `stopLoss/takeProfit/expiresAt/riskRewardR`
  //     fields are mirrored so legacy readers see the live values.
  const cols: { stop?: number | null; target?: number | null; rr?: number | null } = {};
  const payloadPatch: Record<string, unknown> = {};
  const nowIso = deps.now().toISOString();

  if (args.patch.stopLoss !== undefined) {
    const dir = (summary.direction === "long" || summary.direction === "short")
      ? summary.direction
      : null;
    const baselineStop = summary.currentStop ?? summary.stop;
    const entry = summary.entry;
    // T19 (2026-05-22) — armed-row guard: an unfilled order has no
    // position to BE-trail or lock. Reject any SL patch that crosses
    // entry on an armed row (long: stop >= entry; short: stop <= entry).
    // Before T19 this slipped through and produced phantom
    // `slLocked/lockedR` rows like #432, where price never reached entry
    // but the LLM (reading lying liveStatus metrics) "trailed to BE+".
    if (summary.status === "armed" && dir && entry != null) {
      const crossesEntry = dir === "long"
        ? args.patch.stopLoss >= entry
        : args.patch.stopLoss <= entry;
      if (crossesEntry) {
        return recordToolRejection({
          ok: false,
          reason: "invalid_input",
          terminal: true,
          detail: `armed_sl_cross_entry: cannot trail stop ${dir === "long" ? "to/above" : "to/below"} entry ${entry} on an UNFILLED ${dir} (proposed stop=${args.patch.stopLoss}). The order has not triggered; there is no position to break-even.`,
          context: { targetId: setupIdNum, status: "armed", direction: dir, entry, proposedStop: args.patch.stopLoss },
          suggestion: "On an armed (pending) order, only tighten/widen the stop on the correct side of entry, or cancel the setup.",
        }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
      }
    }
    // Only guard against widening on a live (triggered_open) setup.
    if (summary.status === "triggered_open" && dir && entry != null && baselineStop != null) {
      const widensRisk = dir === "long"
        ? args.patch.stopLoss < baselineStop
        : args.patch.stopLoss > baselineStop;
      if (widensRisk) {
        return recordToolRejection({
          ok: false,
          reason: "invalid_input",
          terminal: true,
          detail: `SL widen rejected: cannot move stop ${dir === "long" ? "below" : "above"} baseline ${baselineStop} on a triggered_open ${dir} (entry=${entry}, proposed=${args.patch.stopLoss}).`,
          context: { targetId: setupIdNum, direction: dir, entry, baselineStop, proposedStop: args.patch.stopLoss },
          suggestion: "On an open position, only tighten the stop or cancel the setup.",
        }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
      }
      // BE-stamp: stop trailed to within 1bp of entry.
      const beEpsilon = Math.max(Math.abs(entry) * 1e-4, 1e-9);
      if (Math.abs(args.patch.stopLoss - entry) <= beEpsilon) {
        payloadPatch.beTrailedAt = nowIso;
        payloadPatch.slLocked = true;
      }
      // M1 (audit-fix-plan-may26): excessive single-shot SL tightening.
      // Reject manual tightens that either (a) close stop-distance by
      // >40% in one mutation or (b) move below max(0.7 × originalRisk,
      // current min stop distance). Trail mutations carry a `trailKind`
      // in the patch and bypass this guard; BE-stamps (handled above)
      // also bypass since they're effectively no-risk locks. Gated by
      // GATE_STRICT_V1 to allow rollback.
      const isBeStamp = Math.abs(args.patch.stopLoss - entry) <= beEpsilon;
      const isTrailPatch =
        typeof (args.patch as Record<string, unknown>).trailKind === "string";
      if (
        process.env.GATE_STRICT_V1 === "true" &&
        !isBeStamp &&
        !isTrailPatch
      ) {
        const newRisk = dir === "long"
          ? entry - args.patch.stopLoss
          : args.patch.stopLoss - entry;
        const baselineRisk = dir === "long"
          ? entry - baselineStop
          : baselineStop - entry;
        const originalRisk = (() => {
          // SetupSummary doesn't expose payload, so fall back to the
          // baseline stop distance (which IS the current planned risk
          // if no widening has happened, and we already block widening
          // above). This is a conservative approximation.
          return baselineRisk;
        })();
        // Only guard *tightens* (newRisk < baselineRisk) on the live side.
        if (
          newRisk > 0 &&
          baselineRisk > 0 &&
          newRisk < baselineRisk
        ) {
          const shrinkPct = (baselineRisk - newRisk) / baselineRisk;
          const minByOriginal = 0.7 * originalRisk;
          if (shrinkPct > 0.40) {
            return recordToolRejection({
              ok: false,
              reason: "invalid_input",
              terminal: false,
              detail: `sl_tighten_excessive: stop-distance closing by ${(shrinkPct * 100).toFixed(0)}% in one mutation (>40%); tighten gradually or use auto-trail.`,
              context: { targetId: setupIdNum, baselineRisk, newRisk, shrinkPct, originalRisk },
              suggestion: "Tighten in multiple smaller increments, each ≤40% of remaining stop-distance.",
            }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
          }
          if (newRisk < minByOriginal) {
            return recordToolRejection({
              ok: false,
              reason: "invalid_input",
              terminal: false,
              detail: `sl_tighten_excessive: proposed risk ${newRisk.toFixed(5)} < 0.7×originalRisk ${minByOriginal.toFixed(5)}; below the floor where SL noise dominates.`,
              context: { targetId: setupIdNum, newRisk, originalRisk, floor: minByOriginal },
              suggestion: "Keep stop-distance at least 0.7× the original (entry-stop) span.",
            }, { toolName: "M9_MutateSetup", symbol: summary.symbol, clientSetupId: String(setupIdNum), runId });
          }
        }
      }
    }
    cols.stop = args.patch.stopLoss;
    payloadPatch.stopLoss = args.patch.stopLoss;
  }
  if (args.patch.takeProfit !== undefined) {
    cols.target = args.patch.takeProfit;
    payloadPatch.takeProfit = args.patch.takeProfit;
  }
  if (args.patch.expiresAt !== undefined) {
    payloadPatch.expiresAt = args.patch.expiresAt;
  }

  // Recompute rr from the resulting (post-patch) stop/target against the
  // original entry. Sign-aware: when the new stop has crossed entry,
  // surface rr=0 and stamp lockedR. Skip if we don't have all three
  // numbers + a direction.
  const newStop = cols.stop ?? summary.currentStop ?? summary.stop;
  const newTarget = cols.target ?? summary.currentTarget ?? summary.target;
  if (
    summary.entry != null &&
    newStop != null &&
    newTarget != null &&
    (summary.direction === "long" || summary.direction === "short")
  ) {
    const isLong = summary.direction === "long";
    const reward = Math.abs(newTarget - summary.entry);
    const rawRisk = isLong ? summary.entry - newStop : newStop - summary.entry;
    if (rawRisk > 0) {
      cols.rr = +(reward / rawRisk).toFixed(2);
      payloadPatch.riskRewardR = cols.rr;
      payloadPatch.slLocked = false;
    } else {
      // SL crossed entry → locked-profit / break-even.
      const origPlannedRisk = summary.stop != null && summary.entry != null
        ? Math.abs(summary.entry - summary.stop)
        : null;
      const lockedDist = isLong ? newStop - summary.entry : summary.entry - newStop;
      cols.rr = 0;
      payloadPatch.riskRewardR = 0;
      payloadPatch.slLocked = true;
      payloadPatch.lockedR = origPlannedRisk && origPlannedRisk > 0
        ? +((lockedDist / origPlannedRisk).toFixed(2))
        : null;
    }
  } else if (args.patch.riskRewardR !== undefined) {
    // Caller-supplied rr override when we can't recompute (e.g. missing entry).
    cols.rr = args.patch.riskRewardR;
    payloadPatch.riskRewardR = args.patch.riskRewardR;
  }

  try {
    await deps.updateSetupColumns(setupIdNum, cols, payloadPatch);
  } catch (dbErr) {
    log.warn("mutateSetup: column update failed", {
      setupId: setupIdNum, error: (dbErr as Error).message,
    });
    // Fall through to lineage write — audit trail still recorded.
  }

  void deps.appendSetupLineage({
    setupId: setupIdNum,
    eventKind: "updated",
    runId,
    source: "llm_agent_tool",
    payload: {
      reason: args.reason,
      toolName: "M9_MutateSetup",
      patch: args.patch,
      trailAnchorTf: args.trailAnchorTf ?? null,
      priorStatus: summary.status,
      priorEntry: summary.entry,
      priorStop: summary.stop,
      priorTarget: summary.target,
      priorRr: summary.rr,
      appliedCols: cols,
      appliedPayloadPatch: payloadPatch,
    },
  });

  void import("../../broker/brokerService.js").then(({ brokerService }) => {
    void brokerService.modifyForSetup(setupIdNum);
  });

  try {
    await deps.publish(channels.setups, {
      kind: "updated",
      source: "llm_agent_tool",
      id: setupIdNum,
      symbol: summary.symbol,
      patch: args.patch,
      trailAnchorTf: args.trailAnchorTf ?? null,
      reason: args.reason,
      runId,
    });
  } catch (pubErr) {
    log.warn("mutateSetup: update publish failed", {
      setupId: setupIdNum, error: (pubErr as Error).message,
    });
  }
  return {
    ok: true,
    setupId: setupIdNum,
    clientSetupId: String(setupIdNum),
    context: {
      action: "update",
      symbol: summary.symbol,
      patch: args.patch,
      trailAnchorTf: args.trailAnchorTf ?? null,
      priorStatus: summary.status,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

/** Cap on the recent-rejections ring buffer (LIST). Mirrors the cap in
 *  worker/agentSetupPersistence.ts so the dashboard sees a unified view
 *  regardless of which interface produced the rejection. */
const REJECTIONS_RING_CAP = 200;

/**
 * Stage 0.4b: push tool-mode rejections to the same Redis LIST the
 * envelope path uses (`setup_rejections:recent`), so the dashboard's
 * rejection feed shows both interfaces side-by-side. Best-effort: any
 * Redis error is swallowed so the tool response is never blocked by
 * observability. Returns the reject payload unchanged so callers can
 * `return recordToolRejection({...}, {...})` inline.
 */
function recordToolRejection(
  reject: ToolReject,
  meta: {
    toolName: "M8_ProposeSetup" | "M9_MutateSetup";
    symbol?: string;
    clientSetupId?: string;
    analysisId?: number | null;
    runId?: string;
  },
): ToolReject {
  void (async () => {
    try {
      const r = getRedis();
      const payload = JSON.stringify({
        ts: new Date().toISOString(),
        source: "llm_agent_tool",
        toolName: meta.toolName,
        symbol: meta.symbol ?? null,
        clientSetupId: meta.clientSetupId ?? null,
        analysisId: meta.analysisId ?? null,
        runId: meta.runId ?? null,
        reason: reject.reason,
        terminal: reject.terminal,
        message: reject.detail,
        context: reject.context,
      });
      await r.lpush(k.setupRejectionsRecent, payload);
      await r.ltrim(k.setupRejectionsRecent, 0, REJECTIONS_RING_CAP - 1);
    } catch (err) {
      log.warn("proposeMutate: rejection ring push failed", {
        toolName: meta.toolName,
        symbol: meta.symbol,
        msg: (err as Error).message,
      });
    }
  })();
  return reject;
}

function suggestionForReason(reason: GateReason): string | undefined {
  switch (reason) {
    case "duplicate_same_direction":
      return "An active setup in this direction already exists for the symbol. Call M9_MutateSetup to update it instead of proposing a new one.";
    case "direction_conflict":
      return "An opposing-direction setup was recently armed. Cancel that one via M9_MutateSetup (action='cancel') first.";
    case "rr_below_threshold":
      return "Tighten the stop, widen the target to the next structural level, or pull the entry closer to the zone edge to clear MIN_RR.";
    case "stop_too_tight":
      return "Move the stop beyond the immediate liquidity pool; the current gap is below the volatility floor.";
    case "entry_too_far":
      return "Entry is too far from spot. Chase side (entry past spot): cap is max(1.5×ATR, stopDistance) — pull the entry closer. Pullback side (entry behind spot): cap is max(2×ATR, 2×stopDistance) — the limit is too deep into the zone and likely won't fill before TP/SL. Re-propose closer to current price or shallower into the zone. See context.side.";
    case "session_open_lockout":
      return "Within the ±2 min lockout around a session open. Wait for the window to clear (see context.minutesUntilUnlock) or pass eventWindowOk=true if you have explicit news context.";
    case "htf_ambiguous":
      return "HTF bias is self-flagged ambiguous AND confluence<3 AND direction contradicts htfBias. Either add a third confluence factor (and pass confluenceCount), or wait for the bias to resolve, or pass overrideHtfAmbiguousReason with extra evidence.";
    case "trend_maturity_late_long":
      return "Trend self-flagged as late/exhausted. Reconsider the long bias or wait for a fresh impulse.";
    case "trend_continuation_no_fresh_fvg":
      return "Late-trend continuation needs a fresh HTF FVG citation. Identify the FVG by its evidence id and pass it as freshHtfFvgId in the M8_ProposeSetup args.";
    // ── audit-fix-plan-may26 reason codes ─────────────────────────────
    case "rr_ceiling_floor_gamed":
      return "Adaptive ceiling dropped >15% below configured MIN_RR and the planned RR is still under MIN_RR. Re-anchor entry/stop on stronger structure or skip this setup.";
    case "htf_range_polarity":
      return "Long in HTF premium or short in HTF discount without a qualifying mitigation FVG. Wait for a pullback to the discount/premium half of the 4h range, or cite a discount-side FVG mitigation (longs) / premium-side (shorts).";
    case "entry_too_far_from_spot":
      return "Limit entry is implausibly far from spot relative to ltfAtr / cited-zone distance. Pull the entry closer to spot (cap = min(2×ltfAtr, 0.8×distToZone)).";
    case "sl_tighten_excessive":
      return "SL tighten is too aggressive in one step. Tighten in smaller increments and keep stop-distance ≥ 0.7× the original (entry-stop) span.";
    case "session_realized_r_floor":
      return "Symbol is ≤ -2R today across ≥3 closed trades. Stop arming until the next UTC day or until session R recovers.";
    case "zone_polarity_drift":
      return "The cited zone recently flipped polarity contrary to the intended direction. Pick a different zone or wait for the polarity to confirm.";
    case "dead_session_arm_blocked":
      return "Current session quality is dead. Wait for London or New York liquidity before re-proposing.";
    // ── F-3/F-6 (2026-06-05 fix-effectiveness) ──────────────────────────
    case "stop_inside_liquidity_layer":
      return "Your stop is parked flush against the very level your entry fades, inside the sweep buffer. A routine liquidity sweep of that level would take you out before the thesis plays. Move the stop to the FAR side of the cited liquidity (beyond it by max(0.5×ATR, 0.15×stopDistance)).";
    case "unswept_pool_magnet":
      return "An unswept liquidity pool sits just beyond your stop in the adverse direction. Price is likely to run that pool first, taking your stop before any reversal. Wait for the sweep and enter AFTER it, or place the stop beyond the pool.";
    default:
      return undefined;
  }
}
