/**
 * Pure gate chain for atlas armed-setup proposals.
 *
 * Extracted from `persistArmedSetups` (Phase 0 / Stage 0.1, 2026-05-17). This
 * module owns the *decision* logic only — it never touches Postgres, Redis,
 * or any other side-effecting subsystem. It takes a single `ArmedSetup` and
 * a per-envelope `GateContext`, runs the chain in the same order as the
 * original implementation, and returns a structured `GateResult`:
 *
 *  - `{ ok: true, accepted, appliedAdjustments }` — caller persists the
 *    (possibly mutated) setup.
 *  - `{ ok: false, reason, terminal, message, context }` — caller records
 *    a rejection. `terminal:true` means "don't retry this idea this tick"
 *    (lockout, htf_ambiguous, duplicate, direction conflict). `false`
 *    means "the model can revise and re-propose" (RR, stop, entry distance).
 *
 * Re-entrancy note: the chain mutates two caller-owned sets on accept
 * (`activeDirections`, `envelopeDirections`) and one map (`directionLastTsMs`)
 * is read-only. Caller does NOT need to update these between calls if it
 * relies on the helpers exported here; see `applyAcceptToContext`.
 *
 * Behaviour parity: the order of gates, rejection messages, and rationale
 * decorations match `persistArmedSetups` exactly so the existing test
 * suite (tests/worker.agentSetupPersistence.test.ts) continues to pass
 * without modification.
 */

import type { ArmedSetup } from "../agent/contracts/agentEnvelope.js";
import type { SessionLockoutDecision } from "./sessionGuards.js";
import {
  tryStretchTakeProfit,
  tryDeepenEntry,
  proportionalSize,
} from "./rrSupport.js";

/** Closed enum of reasons the chain can emit on reject. */
export type GateReason =
  | "session_open_lockout"
  | "symbol_circuit_breaker"
  | "htf_ambiguous"
  | "trend_maturity_late_long"
  | "trend_continuation_no_fresh_fvg"
  | "duplicate_same_direction"
  | "rr_below_threshold"
  | "rr_ceiling_floor_gamed"     // H1 (audit-fix-plan-may26)
  | "htf_range_polarity"         // H2
  | "entry_too_far_from_spot"    // H3 (distinct from existing entry_too_far)
  | "sl_tighten_excessive"       // M1 (used by proposeMutate; declared here for shared type)
  | "session_realized_r_floor"   // M2 (declared here for shared type, fires from B5)
  | "zone_polarity_drift"        // M3
  | "dead_session_arm_blocked"   // L1 (declared here for shared type)
  | "stop_too_tight"
  | "entry_too_far"
  | "direction_conflict"
  // I3/I4/I9 (2026-05-30, 30-setup forensic review)
  | "entry_wrong_side"             // I3 — limit on chase side for fade rationale
  | "premise_geometry_mismatch"    // I4 — sweep/reclaim premise vs entry side
  | "zone_role_mismatch"           // I9 — rationale role contradicts evidence
  // F-3/F-6 (2026-06-05 fix-effectiveness review)
  | "stop_inside_liquidity_layer"  // F-3 — protective stop flush against cited level
  | "unswept_pool_magnet";         // F-6 — unswept pool sits just beyond the stop

/** Kinds of in-place adjustment applied on accept. Surfaced to the caller
 *  so the LLM-facing tool response can echo them back (Phase 2 item 6). */
export type AdjustmentKind =
  | "auto_stretched_tp"
  | "auto_deepened_entry"
  | "size_scaled"
  | "regime_softened";

export interface AppliedAdjustment {
  kind: AdjustmentKind;
  /** Free-form per-adjustment payload (old vs new values, reason code). */
  detail: Record<string, unknown>;
}

/** Per-envelope context. Built ONCE by the caller before iterating
 *  armedSetups[]; never re-derived inside the chain. */
export interface GateContext {
  symbol: string;
  /** Pre-computed session-open lockout decision (cached per envelope). */
  lockout: SessionLockoutDecision;
  /** Envelope `uncertaintyFlags` mirror; the chain reads booleans below. */
  hasHtfAmbiguous: boolean;
  hasTrendMatureLate: boolean;
  /** Phase 2.7 (N1, 2026-05-17) — resolved HTF bias direction. When
   *  `hasHtfAmbiguous && (confluenceCount ?? 0) < 3 && bias ≠ armed.direction`,
   *  the N1 conditional fires. Null ⇒ not provided, falls back to the
   *  legacy P2 flat block when `blockHtfAmbiguous && hasHtfAmbiguous`. */
  htfBias: "long" | "short" | "neutral" | null;
  /** Phase 2.7 — number of cited confluence factors in the rationale.
   *  Used by the N1 conditional. Null ⇒ unknown (treated as 0). */
  confluenceCount: number | null;
  /** Phase 2.8 (N10, 2026-05-17) — evidence id of fresh HTF FVG that
   *  justifies a late-trend continuation. When `hasTrendMatureLate &&
   *  direction is trend-continuation && !freshHtfFvgId`, N10 fires
   *  (non-terminal). Null/empty string ⇒ not provided. */
  freshHtfFvgId: string | null;
  /** Feature flags (default ON in production; tests can pass false). */
  blockHtfAmbiguous: boolean;
  blockTrendMatureLateLongs: boolean;
  /** Symbol-level directions that are already armed in the DB (from
   *  `listActiveAtlasWatchlist`). Mutated by `applyAcceptToContext`. */
  activeDirections: Set<"long" | "short">;
  /** Directions already armed *within this envelope* by a prior accept. */
  envelopeDirections: Set<"long" | "short">;
  /** Most-recent armed/triggered_open epoch-ms per direction, used by P8. */
  directionLastTsMs: Partial<Record<"long" | "short", number>>;
  /** Phase 1 (2026-05-17): setup id of the currently-armed setup per
   *  direction. Surfaced in P4 reject context as `activeSetupId` so the
   *  M8_ProposeSetup tool response points the agent directly at the row
   *  it should call M9_MutateSetup against. Null/undefined when not known
   *  (e.g. duplicate detected via the in-envelope set rather than the DB). */
  directionActiveSetupId: Partial<Record<"long" | "short", number>>;
  /** Adaptive RR floor (cfg.MIN_RR after session/yield adjustments). */
  minRr: number | null;
  /** Configured (non-adaptive) MIN_RR; if > minRr the R8 size-scale path
   *  may engage. */
  configuredMinRr: number | null;
  /** Minimum |entry-stop| in price units (P6 stop_too_tight gate). */
  minStopDistance: number | null;
  /** Current spot + 1m ATR for the P7 entry-distance gate. */
  spot: number | null;
  atr1m: number | null;
  /** Candidate price levels used by R3 auto_stretch_tp. */
  stretchCandidates: number[];
  /** Resolves the zone band an entry falls inside, for R4 deepen-entry
   *  clamping. Caller pre-computes from evidence. */
  findZoneBand: (entry: number) => { high: number; low: number } | null;
  /** E2 symbol circuit breaker (Phase 6, 2026-05-17): number of `sl_hit`
   *  outcomes for this symbol within `circuitBreakerWindowHours`. When
   *  `>= circuitBreakerLossThreshold` (and threshold > 0), the P1.5 gate
   *  blocks arming. Null/undefined ⇒ caller didn't pre-fetch (treated as
   *  0; gate is effectively disabled). */
  recentLossCount: number | null;
  /** Loss-count threshold. 0 disables the circuit breaker. */
  circuitBreakerLossThreshold: number;
  /** Window over which `recentLossCount` was measured (hours). Surfaced
   *  in the rejection message for the LLM. */
  circuitBreakerWindowHours: number;
  /** Wall-clock for the P8 direction-conflict 5-min window. Injected so
   *  tests can pin it without mocking `Date.now()`. */
  now: () => number;

  // ── audit-fix-plan-may26 additions ─────────────────────────────────

  /** H2: HTF range position (0..1) — 0 = at range low, 1 = at range high.
   *  Null/undefined ⇒ gate skipped. Computed by caller from the same
   *  4h-range that `marketContextBlock.calculatePremiumDiscount` uses. */
  htfRangePositionPct?: number | null;
  /** H2: long with positionPct above this rejects; short below 1 - this
   *  rejects. Default 0.70 (so longs blocked > 70%, shorts blocked < 30%).
   *  Disable by setting to 1. */
  htfRangePolarityThreshold?: number;
  /** H2 override: when the rationale cites a discount-FVG mitigation,
   *  the agent passes the FVG's bucket position (0..1). If the bucket
   *  sits on the discount side for longs (≤ 0.5), the gate permits the
   *  setup despite the global polarity. Null/undefined ⇒ no override. */
  htfRangeOverrideBucketPct?: number | null;

  /** H3: current spot at create-time (price units). Used to evaluate
   *  whether the limit entry is implausibly far from spot. */
  spotAtCreate?: number | null;
  /** H3: distance from entry to the cited zone (price units). Used to
   *  cap "far entries" relative to the zone they target. Null ⇒ uses
   *  only the absolute ATR multiple cap. */
  distanceToCitedZone?: number | null;
  /** H3: ltf ATR in price units (same as `atr1m` but explicitly named
   *  for the H3 gate so changes here don't affect P7's existing math). */
  ltfAtr?: number | null;

  /** M3: list of zone-band buckets that have flipped polarity within
   *  the last `polarityWindowMinutes` minutes. Each entry: {low, high,
   *  recordedPolarity, flippedAtIso}. The cited entry zone is checked
   *  for an opposing polarity record. Empty ⇒ gate inactive. */
  recentPolarityFlips?: Array<{
    low: number;
    high: number;
    recordedPolarity: "support" | "resistance";
    flippedAtIso: string;
  }>;
  /** M3: how recent a polarity flip must be to count (default 240 min). */
  polarityWindowMinutes?: number;

  // ── 30-setup forensic review additions (2026-05-30) ──────────────────

  /** I4/I9: id-keyed evidence lookup so the chain can resolve
   *  rationale references like `z_5` / `lp_1` to their kind, role,
   *  price, and zone band. Returns null when the id isn't in evidence.
   *  Built by `gateShapeContext.buildStretchAndZoneBand`. */
  lookupRef?: (id: string) => {
    kind: string;
    role: string | null;
    price: number | null;
    high: number | null;
    low: number | null;
  } | null;
  /** I8: gate operation type. `"create"` runs the full RR floor;
   *  `"update_in_profit"` skips the RR floor (the trade is already
   *  in flight; floors are for fresh proposals). Default `"create"`. */
  gateOp?: "create" | "update_in_profit";
  /** I12: feature flag. When true, regime hard-veto becomes a soft
   *  confidence penalty for high-RR contra-trend setups (`rrTarget≥4`
   *  AND tight stop). Default false (preserves existing behaviour). */
  regimeSoftenHighRr?: boolean;
}

export interface AcceptResult {
  ok: true;
  accepted: ArmedSetup;
  appliedAdjustments: AppliedAdjustment[];
}

export interface RejectResult {
  ok: false;
  reason: GateReason;
  /** true ⇒ the LLM should not retry this same idea in the current tick. */
  terminal: boolean;
  message: string;
  context: Record<string, unknown>;
}

export type GateResult = AcceptResult | RejectResult;

/** Run the full gate chain against a single armed setup. PURE. */
export function runGateChain(armed: ArmedSetup, ctx: GateContext): GateResult {
  const adjustments: AppliedAdjustment[] = [];

  // ---- P1 session-open lockout (terminal) ------------------------------
  if (ctx.lockout.blocked) {
    return {
      ok: false,
      reason: "session_open_lockout",
      terminal: true,
      message: ctx.lockout.message,
      context: {
        window: ctx.lockout.window,
        minutesUntilUnlock: ctx.lockout.minutesUntilUnlock,
      },
    };
  }

  // ---- P1.5 symbol circuit breaker (E2, Phase 6 2026-05-17) -----------
  // Pause arming on a symbol after N stop-outs in the trailing window.
  // Terminal for the tick (the agent shouldn't keep retrying), but the
  // breaker auto-clears as older losses age out of the window — no manual
  // reset needed. Disabled when threshold = 0.
  if (
    ctx.circuitBreakerLossThreshold > 0 &&
    typeof ctx.recentLossCount === "number" &&
    ctx.recentLossCount >= ctx.circuitBreakerLossThreshold
  ) {
    const msg = `symbol_circuit_breaker: ${ctx.symbol} hit ${ctx.recentLossCount} sl_hit in last ${ctx.circuitBreakerWindowHours}h (>= ${ctx.circuitBreakerLossThreshold}); arming paused until older losses age out (set CIRCUIT_BREAKER_LOSSES=0 to disable)`;
    return {
      ok: false,
      reason: "symbol_circuit_breaker",
      terminal: true,
      message: msg,
      context: {
        symbol: ctx.symbol,
        recentLossCount: ctx.recentLossCount,
        threshold: ctx.circuitBreakerLossThreshold,
        windowHours: ctx.circuitBreakerWindowHours,
      },
    };
  }

  // ---- P2 / N1 htf_ambiguous (Phase 2.7, 2026-05-17) ------------------
  // Backtest finding: flat `htf_ambiguous` block had no edge
  // (44.4% win rate, ~baseline). Replaced by N1 conditional: reject ONLY
  // when ambiguous AND confluence<3 AND direction contradicts htfBias.
  // The legacy flat block remains the fallback when callers don't pass
  // htfBias (envelope path doesn't have it; tools path does).
  if (ctx.blockHtfAmbiguous && ctx.hasHtfAmbiguous) {
    const conf = ctx.confluenceCount ?? 0;
    let conditionalBlock = false;
    let detail = "";
    if (ctx.htfBias === null) {
      // Legacy: no bias passed → keep the flat block (envelope mode parity).
      conditionalBlock = true;
      detail = "flat-block (no htfBias supplied)";
    } else if (ctx.htfBias === "neutral") {
      // Neutral bias → require confluence>=3 regardless of direction.
      if (conf < 3) {
        conditionalBlock = true;
        detail = `neutral htf + confluence=${conf} < 3`;
      }
    } else if (ctx.htfBias !== armed.direction && conf < 3) {
      // Against-bias entry with thin evidence → block.
      conditionalBlock = true;
      detail = `against-htf (${armed.direction} vs htf=${ctx.htfBias}) + confluence=${conf} < 3`;
    }
    if (conditionalBlock) {
      // I12 (2026-05-30 forensic) — regime soften for high-RR tight-stop
      // setups. Several S522-S551 cancelled-by-htf_ambiguous setups had
      // RR≥4 with stops at <1.2× minStopDistance: structurally compact
      // setups whose payoff covers the regime risk. When the env flag
      // is on, soften the veto by letting these through with a tagged
      // rationale.
      const rrPlanned = typeof armed.riskRewardR === "number" ? armed.riskRewardR : 0;
      const stopDist = Math.abs(armed.entry - armed.stopLoss);
      const tightStop = typeof ctx.minStopDistance === "number"
        && Number.isFinite(ctx.minStopDistance)
        && ctx.minStopDistance > 0
        && stopDist <= ctx.minStopDistance * 1.2;
      if (ctx.regimeSoftenHighRr && rrPlanned >= 4 && tightStop) {
        adjustments.push({
          kind: "regime_softened",
          detail: {
            gate: "htf_ambiguous",
            rrPlanned,
            stopDistance: stopDist,
            minStopDistance: ctx.minStopDistance,
            originalDetail: detail,
          },
        });
      } else {
      const msg = `htf_ambiguous: ${detail}; setup not armed (set BLOCK_HTF_AMBIGUOUS=false to disable)`;
      return {
        ok: false,
        reason: "htf_ambiguous",
        terminal: true,
        message: msg,
        context: {
          flag: "htf_ambiguous",
          htfBias: ctx.htfBias,
          confluenceCount: conf,
          direction: armed.direction,
        },
      };
      }
    }
  }

  // ---- P3 / N10 trend_maturity_late (Phase 2.8, 2026-05-17) -----------
  // Backtest finding: flat trend_maturity_late_long block was a weak
  // signal (42.9% wr, n=14). Replaced by N10 conditional: reject ONLY
  // when continuation direction AND no fresh HTF FVG cited. Non-terminal
  // so the agent can re-propose with `freshHtfFvgId` if one exists.
  // Legacy flat block remains the fallback when callers don't pass htfBias.
  if (
    ctx.blockTrendMatureLateLongs &&
    ctx.hasTrendMatureLate &&
    armed.direction === "long"
  ) {
    if (ctx.htfBias === null) {
      // Legacy flat block (envelope mode parity).
      const msg = `trend_maturity_late_long: agent flagged trend as late/exhausted; long entries blocked (set BLOCK_TREND_MATURITY_LATE_LONGS=false to disable)`;
      return {
        ok: false,
        reason: "trend_maturity_late_long",
        terminal: true,
        message: msg,
        context: { flag: "trend_maturity_late", direction: armed.direction },
      };
    }
    // tools-mode (htfBias supplied): only block when continuation + no fresh FVG.
    const isContinuation = ctx.htfBias === armed.direction;
    const hasFreshFvg = typeof ctx.freshHtfFvgId === "string" && ctx.freshHtfFvgId.trim().length > 0;
    if (isContinuation && !hasFreshFvg) {
      const msg = `trend_continuation_no_fresh_fvg: late-trend long continuation requires a fresh HTF FVG citation; pass freshHtfFvgId in M8_ProposeSetup args`;
      return {
        ok: false,
        reason: "trend_continuation_no_fresh_fvg",
        terminal: false,
        message: msg,
        context: {
          flag: "trend_maturity_late",
          direction: armed.direction,
          htfBias: ctx.htfBias,
          freshHtfFvgId: null,
        },
      };
    }
  }

  // ---- H2 (audit-fix-plan-may26): premium-long / discount-short polarity
  // Block longs near range high and shorts near range low, unless the
  // rationale cites an FVG mitigation on the correct side of the range.
  // Gated behind GATE_STRICT_V1 for wave-1 rollout safety.
  if (
    process.env.GATE_STRICT_V1 === "true" &&
    typeof ctx.htfRangePositionPct === "number" &&
    Number.isFinite(ctx.htfRangePositionPct) &&
    ctx.htfRangePositionPct >= 0 &&
    ctx.htfRangePositionPct <= 1
  ) {
    const threshold = typeof ctx.htfRangePolarityThreshold === "number" &&
      Number.isFinite(ctx.htfRangePolarityThreshold) &&
      ctx.htfRangePolarityThreshold > 0.5 &&
      ctx.htfRangePolarityThreshold < 1
      ? ctx.htfRangePolarityThreshold
      : 0.70;
    const pos = ctx.htfRangePositionPct;
    const overrideBucket = ctx.htfRangeOverrideBucketPct;
    const overrideOk =
      typeof overrideBucket === "number" && Number.isFinite(overrideBucket) &&
      ((armed.direction === "long" && overrideBucket <= 0.5) ||
        (armed.direction === "short" && overrideBucket >= 0.5));
    const longPremium = armed.direction === "long" && pos > threshold;
    const shortDiscount = armed.direction === "short" && pos < (1 - threshold);
    if ((longPremium || shortDiscount) && !overrideOk) {
      const side = longPremium ? "long in premium" : "short in discount";
      const msg = `htf_range_polarity: ${side} (positionPct=${pos.toFixed(2)}, threshold=${threshold.toFixed(2)}); no qualifying FVG mitigation cited`;
      return {
        ok: false,
        reason: "htf_range_polarity",
        terminal: true,
        message: msg,
        context: {
          direction: armed.direction,
          positionPct: pos,
          threshold,
          overrideBucketPct: overrideBucket ?? null,
        },
      };
    }
  }

  // ---- M3 (audit-fix-plan-may26): zone polarity drift -----------------
  // The cited entry zone recently flipped polarity (support→resistance
  // or vice-versa). Reject when the recorded polarity contradicts the
  // intended direction (e.g. long into a zone that just flipped to
  // resistance). Gated behind GATE_STRICT_V1.
  if (
    process.env.GATE_STRICT_V1 === "true" &&
    Array.isArray(ctx.recentPolarityFlips) &&
    ctx.recentPolarityFlips.length > 0
  ) {
    const windowMin = typeof ctx.polarityWindowMinutes === "number" &&
      ctx.polarityWindowMinutes > 0
      ? ctx.polarityWindowMinutes
      : 240;
    const nowMs = ctx.now();
    const cutoff = nowMs - windowMin * 60_000;
    for (const flip of ctx.recentPolarityFlips) {
      const flipMs = Date.parse(flip.flippedAtIso);
      if (!Number.isFinite(flipMs) || flipMs < cutoff) continue;
      if (armed.entry < flip.low || armed.entry > flip.high) continue;
      const contradicts =
        (armed.direction === "long" && flip.recordedPolarity === "resistance") ||
        (armed.direction === "short" && flip.recordedPolarity === "support");
      if (contradicts) {
        const ageMin = ((nowMs - flipMs) / 60_000).toFixed(0);
        const msg = `zone_polarity_drift: cited zone [${flip.low},${flip.high}] flipped to ${flip.recordedPolarity} ${ageMin}m ago; contradicts ${armed.direction}`;
        return {
          ok: false,
          reason: "zone_polarity_drift",
          terminal: true,
          message: msg,
          context: {
            zone: { low: flip.low, high: flip.high },
            recordedPolarity: flip.recordedPolarity,
            flippedAtIso: flip.flippedAtIso,
            ageMinutes: Number(ageMin),
            direction: armed.direction,
          },
        };
      }
    }
  }

  // ---- P4 same-direction duplicate (terminal) -------------------------
  if (
    ctx.activeDirections.has(armed.direction) ||
    ctx.envelopeDirections.has(armed.direction)
  ) {
    const fromDb = ctx.activeDirections.has(armed.direction);
    const msg = `duplicate_same_direction: ${ctx.symbol} already has an active ${armed.direction} setup; mutate the existing one instead of stacking`;
    return {
      ok: false,
      reason: "duplicate_same_direction",
      terminal: true,
      message: msg,
      context: {
        symbol: ctx.symbol,
        direction: armed.direction,
        source: fromDb ? "db" : "envelope",
        // Phase 1: surface the active setup id so the agent can call
        // M9_MutateSetup against it without a separate lookup.
        activeSetupId: fromDb ? (ctx.directionActiveSetupId[armed.direction] ?? null) : null,
      },
    };
  }

  // ---- P5 RR floor with R3/R4 auto-adjust (non-terminal on reject) ----
  // I8 (2026-05-30): when `gateOp === "update_in_profit"`, the trade is
  // already in flight. The RR floor is for fresh proposals; enforcing it
  // on in-profit updates created the S533 `rule_too_strict` PM finding
  // (agent forced to inflate TP to keep the trade alive on expiry-shift,
  // then price reversed). Skip the floor entirely on in-profit updates.
  let working: ArmedSetup = armed;
  const skipRrFloor = ctx.gateOp === "update_in_profit";
  if (
    !skipRrFloor &&
    typeof ctx.minRr === "number" &&
    Number.isFinite(ctx.minRr) &&
    ctx.minRr > 0 &&
    Number.isFinite(working.riskRewardR) &&
    working.riskRewardR < ctx.minRr
  ) {
    // R3 — auto-stretch TP.
    const stretch = tryStretchTakeProfit({
      direction: working.direction,
      entry: working.entry,
      stopLoss: working.stopLoss,
      takeProfit: working.takeProfit,
      rr: working.riskRewardR,
      minRr: ctx.minRr,
      atr: typeof ctx.atr1m === "number" ? ctx.atr1m : null,
      candidates: ctx.stretchCandidates,
    });
    if (stretch.applied) {
      working = {
        ...working,
        takeProfit: stretch.newTakeProfit,
        riskRewardR: stretch.newRr,
        rationale: `${working.rationale ?? ""} [auto-stretched: ${stretch.reason}]`.trim(),
      };
      adjustments.push({
        kind: "auto_stretched_tp",
        detail: {
          oldTp: armed.takeProfit,
          newTp: stretch.newTakeProfit,
          oldRr: armed.riskRewardR,
          newRr: stretch.newRr,
          reason: stretch.reason,
        },
      });
    } else {
      // R4 — auto-deepen entry.
      const band = ctx.findZoneBand(working.entry);
      const deepen = tryDeepenEntry({
        direction: working.direction,
        entry: working.entry,
        stopLoss: working.stopLoss,
        takeProfit: working.takeProfit,
        rr: working.riskRewardR,
        minRr: ctx.minRr,
        atr: typeof ctx.atr1m === "number" ? ctx.atr1m : null,
        zoneHigh: band?.high ?? null,
        zoneLow: band?.low ?? null,
        // I1 (2026-05-30) — striking-distance guard. Skip cosmetic RR
        // round-up when price is already too far from the deepened entry.
        currentSpot: typeof ctx.spot === "number" ? ctx.spot : null,
      });
      if (deepen.applied) {
        working = {
          ...working,
          entry: deepen.newEntry,
          riskRewardR: deepen.newRr,
          rationale: `${working.rationale ?? ""} [auto-deepened: ${deepen.reason}]`.trim(),
        };
        adjustments.push({
          kind: "auto_deepened_entry",
          detail: {
            oldEntry: armed.entry,
            newEntry: deepen.newEntry,
            oldRr: armed.riskRewardR,
            newRr: deepen.newRr,
            reason: deepen.reason,
          },
        });
      }
    }
    if (working.riskRewardR < ctx.minRr) {
      const msg = `rr_below_threshold: planned R=${working.riskRewardR.toFixed(2)} < MIN_RR=${ctx.minRr.toFixed(2)}`;
      return {
        ok: false,
        reason: "rr_below_threshold",
        terminal: false,
        message: msg,
        context: {
          rr: working.riskRewardR,
          minRr: ctx.minRr,
          triedAdjustments: adjustments.map((a) => a.kind),
        },
      };
    }
  }

  // ---- H1 (audit-fix-plan-may26): reject ceiling-gamed RR --------------
  // When the adaptive RR ceiling has been pulled down close to the
  // absolute floor AND the planned RR is still well below the *configured*
  // minimum, the setup is squeezing through math rather than structure.
  // Gated behind GATE_STRICT_V1 so wave-1 can be reverted via env flag.
  if (
    process.env.GATE_STRICT_V1 === "true" &&
    typeof ctx.configuredMinRr === "number" &&
    Number.isFinite(ctx.configuredMinRr) &&
    ctx.configuredMinRr > 0 &&
    typeof ctx.minRr === "number" &&
    Number.isFinite(ctx.minRr) &&
    ctx.minRr > 0 &&
    ctx.minRr < ctx.configuredMinRr * 0.85 &&
    Number.isFinite(working.riskRewardR) &&
    working.riskRewardR < ctx.configuredMinRr
  ) {
    const msg = `rr_ceiling_floor_gamed: adaptive minRr=${ctx.minRr.toFixed(2)} dropped >15% below configured=${ctx.configuredMinRr.toFixed(2)}; planned RR=${working.riskRewardR.toFixed(2)} would be ceiling-gamed`;
    return {
      ok: false,
      reason: "rr_ceiling_floor_gamed",
      terminal: true,
      message: msg,
      context: {
        rr: working.riskRewardR,
        adaptiveMinRr: ctx.minRr,
        configuredMinRr: ctx.configuredMinRr,
        adjustmentsApplied: adjustments.map((a) => a.kind),
      },
    };
  }

  // ---- R8 proportional size scaling (accept-path adjustment) ----------
  if (
    typeof ctx.configuredMinRr === "number" &&
    Number.isFinite(ctx.configuredMinRr) &&
    ctx.configuredMinRr > 0 &&
    typeof ctx.minRr === "number" &&
    ctx.minRr > 0 &&
    ctx.configuredMinRr > ctx.minRr &&
    Number.isFinite(working.riskRewardR) &&
    working.riskRewardR < ctx.configuredMinRr &&
    typeof working.sizeHint === "number" &&
    working.sizeHint > 0
  ) {
    const scaled = proportionalSize(
      working.sizeHint,
      working.riskRewardR,
      ctx.configuredMinRr,
    );
    if (scaled !== working.sizeHint) {
      const oldSize = working.sizeHint;
      working = {
        ...working,
        sizeHint: scaled,
        rationale: `${working.rationale ?? ""} [R8 size×${(scaled / oldSize).toFixed(2)} for RR ${working.riskRewardR.toFixed(2)}<${ctx.configuredMinRr.toFixed(2)}]`.trim(),
      };
      adjustments.push({
        kind: "size_scaled",
        detail: {
          oldSize,
          newSize: scaled,
          rr: working.riskRewardR,
          configuredMinRr: ctx.configuredMinRr,
          adaptiveMinRr: ctx.minRr,
        },
      });
    }
  }

  // ---- P6 stop_too_tight (non-terminal — reshape and retry) -----------
  if (
    typeof ctx.minStopDistance === "number" &&
    Number.isFinite(ctx.minStopDistance) &&
    ctx.minStopDistance > 0
  ) {
    const gap = Math.abs(working.entry - working.stopLoss);
    if (gap < ctx.minStopDistance) {
      const msg = `stop_too_tight: gap=${gap.toFixed(5)} < minStopDistance=${ctx.minStopDistance.toFixed(5)} (entry=${working.entry}, stop=${working.stopLoss})`;
      return {
        ok: false,
        reason: "stop_too_tight",
        terminal: false,
        message: msg,
        context: {
          gap,
          currentGap: gap,
          minStopDistance: ctx.minStopDistance,
          suggestedStop:
            working.direction === "long"
              ? working.entry - ctx.minStopDistance
              : working.entry + ctx.minStopDistance,
        },
      };
    }
  }

  // ---- P7 entry-distance gate (non-terminal) --------------------------
  // Chase side: entry is past spot in direction of trade (e.g. long with
  //   entry > spot). Limit = max(1.5×atr1m, stopDistance). Tight cap.
  // Pullback side (T1, 2026-05-19): entry is back inside the zone behind
  //   spot. Pullbacks legitimately need room so the cap is wider:
  //   limit = max(2×atr1m, 2×stopDistance). Catches the "deep limit, price
  //   already past entry" arm-then-cancel pattern observed in the 2026-05-18
  //   tools-mode review (7+ same-tick cancellations citing depth).
  if (
    typeof ctx.spot === "number" && Number.isFinite(ctx.spot) && ctx.spot > 0 &&
    typeof ctx.atr1m === "number" && Number.isFinite(ctx.atr1m) && ctx.atr1m > 0
  ) {
    const isChase =
      (working.direction === "long" && working.entry > ctx.spot) ||
      (working.direction === "short" && working.entry < ctx.spot);
    const distance = Math.abs(working.entry - ctx.spot);
    const stopDistance = Math.abs(working.entry - working.stopLoss);
    if (isChase) {
      const atrLimit = ctx.atr1m * 1.5;
      const limit = Math.max(atrLimit, stopDistance);
      if (distance > limit) {
        const which = stopDistance > atrLimit ? "stopDistance" : "1.5*atr";
        const msg = `entry_too_far: |entry-spot|=${distance.toFixed(5)} > limit=${limit.toFixed(5)} (chase side; ${which}; atr=${ctx.atr1m.toFixed(5)}, stopDist=${stopDistance.toFixed(5)}, entry=${working.entry}, spot=${ctx.spot}, dir=${working.direction})`;
        return {
          ok: false,
          reason: "entry_too_far",
          terminal: false,
          message: msg,
          context: {
            distance,
            limit,
            side: "chase",
            spot: ctx.spot,
            entry: working.entry,
          },
        };
      }
    } else {
      // Pullback side: wider cap.
      const atrLimit = ctx.atr1m * 2.0;
      const stopLimit = stopDistance * 2.0;
      const limit = Math.max(atrLimit, stopLimit);
      if (distance > limit) {
        const which = stopLimit > atrLimit ? "2*stopDistance" : "2*atr";
        const msg = `entry_too_far: |entry-spot|=${distance.toFixed(5)} > limit=${limit.toFixed(5)} (pullback side; ${which}; atr=${ctx.atr1m.toFixed(5)}, stopDist=${stopDistance.toFixed(5)}, entry=${working.entry}, spot=${ctx.spot}, dir=${working.direction})`;
        return {
          ok: false,
          reason: "entry_too_far",
          terminal: false,
          message: msg,
          context: {
            distance,
            limit,
            side: "pullback",
            spot: ctx.spot,
            entry: working.entry,
          },
        };
      }
      // T6 (2026-05-20, tightened 2026-06-01, re-tightened 2026-06-03 I-A) —
      // target-runaway guard. Pullback entries fail when price has already
      // moved most of the way toward TP: round-trip back to entry costs
      // more than the direct path to target, so the model fills late or
      // not at all.
      //
      // 2026-05-20 Day-3 review: 22/53 cancels = 42% were target front-runs
      //   even with the original 1.5× threshold.
      // 2026-06-01 (last-15 walkthrough): tightened to 1.0× — geometric
      //   symmetry between cost-to-fill and cost-to-target.
      // 2026-06-03 (last-30 walkthrough I-A, F15): #616/#609/#606/#603/#598
      //   left ≈+12.6R on the table because the gate used only |spot-tp|.
      //   That metric loosens AS spot drifts toward tp (numerator shrinks
      //   along with denominator), so a setup whose pullback was always
      //   too deep relative to its planned reward could still pass at
      //   propose time. Switch to min(plannedReward, |spot-tp|): at
      //   propose time it can't be looser than the original |entry-tp|;
      //   as spot drifts toward tp the cap tightens monotonically.
      // Only fires on the pullback side (chase side already capped tightly).
      const spotTp = Math.abs(ctx.spot - working.takeProfit);
      const plannedReward = Math.abs(working.entry - working.takeProfit);
      const tpDistance = (spotTp > 0 && plannedReward > 0)
        ? Math.min(plannedReward, spotTp)
        : (spotTp > 0 ? spotTp : plannedReward);
      if (tpDistance > 0 && distance > tpDistance) {
        const which = plannedReward < spotTp ? "plannedReward" : "spot-tp";
        const msg = `entry_too_far: target_runaway |entry-spot|=${distance.toFixed(5)} > limit=${tpDistance.toFixed(5)} (pullback side; min(${which}); plannedReward=${plannedReward.toFixed(5)}, spot-tp=${spotTp.toFixed(5)}, entry=${working.entry}, spot=${ctx.spot}, tp=${working.takeProfit}, dir=${working.direction})`;
        return {
          ok: false,
          reason: "entry_too_far",
          terminal: false,
          message: msg,
          context: {
            distance,
            limit: tpDistance,
            side: "target_runaway",
            spot: ctx.spot,
            entry: working.entry,
            takeProfit: working.takeProfit,
            tpDistance,
            plannedReward,
            spotTp,
            which,
          },
        };
      }
    }
  }

  // ---- I3 (2026-05-31 forensic refactor): entry_wrong_side -----------
  // Rationale-agnostic, purely geometric chase-side cap. Replaces the
  // 2026-05-30 keyword-gated form (which depended on rationale matching
  // /fade|reversal|premium|discount|rejection/ — missed S555 "Entry on
  // reclaim" and S560 "FVG rejection" because the regex didn't cover
  // every counter-momentum verb). Per the BTC/USD post-fix walkthrough,
  // chase-side LIMIT entries beyond ~0.2×stopDistance are fragile
  // regardless of premise: by the time the limit fills, the candle has
  // already proven the next bar against the trade.
  //
  // Universal rule: chase-side distance must be ≤ 0.2 × stopDistance.
  // Continuation/breakout setups should arm at-or-near spot or wait for
  // spot to come closer; the tighter discipline is intentional. P7
  // entry_too_far still runs first as the coarser backstop
  // (max(1.5×ATR, stopDistance)); I3 fires on subtler chase entries
  // P7 lets through.
  {
    const spot = typeof ctx.spot === "number" && Number.isFinite(ctx.spot) ? ctx.spot : null;
    const stopDist = Math.abs(working.entry - working.stopLoss);
    if (spot != null && stopDist > 0) {
      const tol = 0.2 * stopDist;
      const isLong = working.entry > working.stopLoss;
      const chaseDistance = isLong ? working.entry - spot : spot - working.entry;
      if (chaseDistance > tol) {
        const msg = `entry_wrong_side: chase-side limit entry=${working.entry} beyond tolerance vs spot=${spot} (chase=${chaseDistance.toFixed(5)}, tol=${tol.toFixed(5)}=0.2×stopDist, stopDist=${stopDist.toFixed(5)})`;
        return {
          ok: false,
          reason: "entry_wrong_side",
          terminal: true,
          message: msg,
          context: {
            entry: working.entry,
            spot,
            stopLoss: working.stopLoss,
            tolerance: tol,
            stopDistance: stopDist,
            chaseDistance,
            isLong,
          },
        };
      }
    }
  }

  // ---- I4 (2026-05-30 forensic): premise_geometry_mismatch -----------
  // When rationale claims "sweep of lp_X" or "reclaim of z_X", the entry
  // side must be consistent with that level's price. Whitelist
  // anticipatory language ("anticipating", "before sweep", "front-running").
  if (typeof ctx.lookupRef === "function") {
    const rationale = (working.rationale ?? "").toString();
    const anticipatory =
      /\b(?:anticipating|anticipate|front-?running|before\s+sweep|before\s+reclaim)\b/i.test(rationale);
    if (!anticipatory) {
      const m = rationale.match(/(?:sweep|reclaim)\s+(?:of\s+)?((?:lp|z)_\d+)/i);
      if (m) {
        const refId = m[1].toLowerCase();
        const ref = ctx.lookupRef(refId);
        if (ref && typeof ref.price === "number" && Number.isFinite(ref.price)) {
          const isLong = working.entry > working.stopLoss;
          const refAbove = ref.price > working.entry;
          const mismatch = (isLong && refAbove) || (!isLong && !refAbove);
          if (mismatch) {
            const msg = `premise_geometry_mismatch: rationale claims sweep/reclaim of ${refId} @${ref.price} but entry ${isLong ? "long" : "short"} @${working.entry} is on wrong side`;
            return {
              ok: false,
              reason: "premise_geometry_mismatch",
              terminal: true,
              message: msg,
              context: {
                refId,
                refPrice: ref.price,
                refKind: ref.kind,
                refRole: ref.role,
                entry: working.entry,
                stopLoss: working.stopLoss,
                isLong,
              },
            };
          }
        }
      }
    }
  }

  // ---- I9 (2026-05-30 forensic): zone_role_mismatch ------------------
  // When rationale labels "z_X resistance" or "z_X support", that label
  // must agree with the evidence. Calling resistance "support" (or vice
  // versa) is a categorical reasoning error correlated with same-side
  // blowouts in S522-S551.
  if (typeof ctx.lookupRef === "function") {
    const rationale = (working.rationale ?? "").toString();
    const re = /(z_\d+)\s+(resistance|support|buyside|sellside)/gi;
    let zm: RegExpExecArray | null;
    while ((zm = re.exec(rationale)) !== null) {
      const refId = zm[1].toLowerCase();
      const claimedRole = zm[2].toLowerCase();
      const ref = ctx.lookupRef(refId);
      if (ref && typeof ref.role === "string" && ref.role.length > 0) {
        const actualRole = ref.role.toLowerCase();
        const matches =
          actualRole === claimedRole ||
          (actualRole === "support" && claimedRole === "sellside") ||
          (actualRole === "sellside" && claimedRole === "support") ||
          (actualRole === "resistance" && claimedRole === "buyside") ||
          (actualRole === "buyside" && claimedRole === "resistance");
        if (!matches) {
          const msg = `zone_role_mismatch: rationale calls ${refId} "${claimedRole}" but evidence role is "${actualRole}"`;
          return {
            ok: false,
            reason: "zone_role_mismatch",
            terminal: true,
            message: msg,
            context: {
              refId,
              claimedRole,
              actualRole,
              refPrice: ref.price,
            },
          };
        }
      }
    }
  }

  // ---- F-3 (2026-06-05 fix-effectiveness): stop_inside_liquidity_layer
  // Recurring -R leak (#654/#657/#661, ~-3R/wk): the protective stop is
  // planted only a few pips beyond the very swing/zone the entry fades,
  // so a routine liquidity sweep of that level takes the stop out before
  // the thesis plays. An experienced trader parks the stop on the FAR
  // side of obvious liquidity, not flush against it. When the rationale
  // cites a protective-side structure (a pool lp_X, or a zone z_X whose
  // role matches the protective side) and the stop sits inside
  // `sweepBuffer` of that level's far boundary, reject (non-terminal) so
  // the model can widen the stop. Disabled with GATE_DISABLE_SWEEP_BUFFER.
  if (
    typeof ctx.lookupRef === "function" &&
    process.env.GATE_DISABLE_SWEEP_BUFFER !== "true"
  ) {
    const isLong = working.entry > working.stopLoss;
    const stopDist = Math.abs(working.entry - working.stopLoss);
    const atr = typeof ctx.atr1m === "number" && Number.isFinite(ctx.atr1m) && ctx.atr1m > 0
      ? ctx.atr1m : null;
    // Buffer = max(0.5xATR, 0.15xstopDistance). The ATR term drops out
    // when ATR is unknown, leaving the stop-fraction floor.
    const sweepBuffer = Math.max(atr != null ? 0.5 * atr : 0, 0.15 * stopDist);
    if (sweepBuffer > 0) {
      const rationale = (working.rationale ?? "").toString();
      const refIds = new Set<string>();
      const reRef = /\b((?:lp|z)_\d+)\b/gi;
      let rmRef: RegExpExecArray | null;
      while ((rmRef = reRef.exec(rationale)) !== null) refIds.add(rmRef[1].toLowerCase());
      for (const refId of refIds) {
        const ref = ctx.lookupRef(refId);
        if (!ref) continue;
        // Qualifying protective structure: any pool (lp_), or a zone whose
        // evidence role is the protective-side role for this direction.
        const isPool = refId.startsWith("lp_")
          || ref.kind === "pool" || ref.kind === "liquidity";
        const protectiveRole = isLong
          ? (ref.role === "support" || ref.role === "buyside")
          : (ref.role === "resistance" || ref.role === "sellside");
        if (!isPool && !protectiveRole) continue;
        // Far boundary the stop must clear: long -> the level's LOW (zone
        // low, else price); short -> the level's HIGH (zone high, else price).
        const boundary = isLong
          ? (typeof ref.low === "number" && Number.isFinite(ref.low) ? ref.low : ref.price)
          : (typeof ref.high === "number" && Number.isFinite(ref.high) ? ref.high : ref.price);
        if (boundary == null || !Number.isFinite(boundary)) continue;
        // The level must sit BETWEEN the stop and the entry — i.e. it is
        // the protective structure the stop is meant to clear. A level
        // BEYOND the stop (further from entry than the stop) is not what
        // the stop fades; it is a downstream magnet handled by F-6
        // (unswept_pool_magnet) below. Target-side citations (past entry)
        // are likewise ignored.
        const betweenStopAndEntry = isLong
          ? (boundary <= working.entry && boundary >= working.stopLoss)
          : (boundary >= working.entry && boundary <= working.stopLoss);
        if (!betweenStopAndEntry) continue;
        const requiredStop = isLong ? boundary - sweepBuffer : boundary + sweepBuffer;
        const tooTight = isLong ? working.stopLoss > requiredStop : working.stopLoss < requiredStop;
        if (tooTight) {
          const msg = `stop_inside_liquidity_layer: stop=${working.stopLoss} is inside the sweep buffer of cited ${refId} @${boundary} (need stop ${isLong ? "<=" : ">="} ${requiredStop.toFixed(5)}; buffer=${sweepBuffer.toFixed(5)}=max(0.5*atr,0.15*stopDist)). A routine sweep of ${refId} would stop you before the thesis plays — park the stop on the far side of the liquidity.`;
          return {
            ok: false,
            reason: "stop_inside_liquidity_layer",
            terminal: false,
            message: msg,
            context: {
              refId,
              boundary,
              stopLoss: working.stopLoss,
              entry: working.entry,
              requiredStop,
              sweepBuffer,
              isLong,
            },
          };
        }
      }
    }
  }

  // ---- F-6 (2026-06-05 fix-effectiveness): unswept_pool_magnet -------
  // I-B / wait-for-the-sweep discipline. When an unswept liquidity pool
  // (cited lp_X, or a buyside/sellside level) sits just BEYOND the stop in
  // the trade's adverse direction, price is drawn to that pool like a
  // magnet and will very likely run the stop to grab the resting
  // liquidity before any reversal. An experienced trader waits for the
  // sweep and enters AFTER it rather than parking a stop in front of
  // obvious liquidity. Reject (non-terminal) when an unswept pool lies
  // within `magnetBuffer` (0.5R) beyond the stop. Disabled with
  // GATE_DISABLE_POOL_MAGNET=true.
  if (
    typeof ctx.lookupRef === "function" &&
    process.env.GATE_DISABLE_POOL_MAGNET !== "true"
  ) {
    const isLong = working.entry > working.stopLoss;
    const stopDist = Math.abs(working.entry - working.stopLoss);
    if (stopDist > 0) {
      const magnetBuffer = 0.5 * stopDist; // 0.5R beyond the stop
      const rationale = (working.rationale ?? "").toString();
      const refIds = new Set<string>();
      const reMag = /\b((?:lp|z)_\d+)\b/gi;
      let rmMag: RegExpExecArray | null;
      while ((rmMag = reMag.exec(rationale)) !== null) refIds.add(rmMag[1].toLowerCase());
      for (const refId of refIds) {
        const ref = ctx.lookupRef(refId);
        if (!ref) continue;
        const isPool = refId.startsWith("lp_")
          || ref.kind === "pool" || ref.kind === "liquidity"
          || ref.role === "buyside" || ref.role === "sellside";
        if (!isPool) continue;
        const poolPrice = typeof ref.price === "number" && Number.isFinite(ref.price)
          ? ref.price
          : (isLong
              ? (typeof ref.low === "number" && Number.isFinite(ref.low) ? ref.low : null)
              : (typeof ref.high === "number" && Number.isFinite(ref.high) ? ref.high : null));
        if (poolPrice == null || !Number.isFinite(poolPrice)) continue;
        // Adverse side: long -> pool below the stop; short -> above it.
        const beyondStop = isLong ? poolPrice < working.stopLoss : poolPrice > working.stopLoss;
        const gapStopToPool = Math.abs(working.stopLoss - poolPrice);
        if (beyondStop && gapStopToPool <= magnetBuffer) {
          const msg = `unswept_pool_magnet: unswept ${refId} @${poolPrice} sits ${gapStopToPool.toFixed(5)} beyond the stop (<= ${magnetBuffer.toFixed(5)}=0.5R). Price is likely to sweep it before reversing, taking the stop first. Wait for the sweep and enter after, or move the stop beyond the pool.`;
          return {
            ok: false,
            reason: "unswept_pool_magnet",
            terminal: false,
            message: msg,
            context: {
              refId,
              poolPrice,
              stopLoss: working.stopLoss,
              entry: working.entry,
              gapStopToPool,
              magnetBuffer,
              isLong,
            },
          };
        }
      }
    }
  }

  // ---- H3 (audit-fix-plan-may26): entry too far from spot ------------
  // P7 catches chase/runaway shapes, but a limit can still be planted
  // far from spot in front of the cited zone. Reject when the entry sits
  // farther from spot than min(2 × ltfAtr, 0.8 × distanceToCitedZone).
  // Falls back to ltfAtr-only when the cited-zone distance is unknown.
  // Gated behind GATE_STRICT_V1.
  if (
    process.env.GATE_STRICT_V1 === "true" &&
    typeof ctx.spotAtCreate === "number" && Number.isFinite(ctx.spotAtCreate) &&
    ctx.spotAtCreate > 0 &&
    typeof ctx.ltfAtr === "number" && Number.isFinite(ctx.ltfAtr) && ctx.ltfAtr > 0
  ) {
    const distToSpot = Math.abs(working.entry - ctx.spotAtCreate);
    const atrLimit = 2 * ctx.ltfAtr;
    let limit = atrLimit;
    let basis: "atr_only" | "atr_and_zone" = "atr_only";
    if (
      typeof ctx.distanceToCitedZone === "number" &&
      Number.isFinite(ctx.distanceToCitedZone) &&
      ctx.distanceToCitedZone > 0
    ) {
      limit = Math.min(atrLimit, 0.8 * ctx.distanceToCitedZone);
      basis = "atr_and_zone";
    }
    if (distToSpot > limit) {
      const msg = `entry_too_far_from_spot: |entry-spot|=${distToSpot.toFixed(5)} > limit=${limit.toFixed(5)} (basis=${basis}, ltfAtr=${ctx.ltfAtr.toFixed(5)}, distZone=${ctx.distanceToCitedZone ?? "n/a"})`;
      return {
        ok: false,
        reason: "entry_too_far_from_spot",
        terminal: true,
        message: msg,
        context: {
          distance: distToSpot,
          limit,
          basis,
          spotAtCreate: ctx.spotAtCreate,
          entry: working.entry,
          ltfAtr: ctx.ltfAtr,
          distanceToCitedZone: ctx.distanceToCitedZone ?? null,
        },
      };
    }
  }

  // ---- P8 direction-conflict 5-min lockout (terminal) -----------------
  {
    const opposite: "long" | "short" = working.direction === "long" ? "short" : "long";
    const oppLastMs = ctx.directionLastTsMs[opposite];
    const inEnvelopeOpp = ctx.envelopeDirections.has(opposite);
    const nowMs = ctx.now();
    const recent = oppLastMs != null && nowMs - oppLastMs <= 5 * 60_000;
    if (inEnvelopeOpp || recent) {
      const ageMs = recent && oppLastMs != null ? nowMs - oppLastMs : 0;
      const msg = inEnvelopeOpp
        ? `direction_conflict: same envelope already armed an opposite ${opposite} setup`
        : `direction_conflict: opposite ${opposite} setup created ${(ageMs / 1000).toFixed(0)}s ago (<300s lockout)`;
      return {
        ok: false,
        reason: "direction_conflict",
        terminal: true,
        message: msg,
        context: {
          opposite,
          ageMs,
          source: inEnvelopeOpp ? "envelope" : "db",
        },
      };
    }
  }

  return { ok: true, accepted: working, appliedAdjustments: adjustments };
}

/** Update the mutable parts of `ctx` after a successful accept so the next
 *  call sees this setup. Keeps caller code free of per-gate context-mutation
 *  bookkeeping. */
export function applyAcceptToContext(
  ctx: GateContext,
  accepted: ArmedSetup,
): void {
  ctx.envelopeDirections.add(accepted.direction);
  ctx.activeDirections.add(accepted.direction);
}
