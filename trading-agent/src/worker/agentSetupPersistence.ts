/**
 * Persist + publish armed setups produced by the LLM-led agent (atlas.v2).
 *
 * Called from worker/tick.ts when AGENT_MODE=claude_code AND the agent
 * returned a valid envelope. Each entry in `envelope.armedSetups[]` is
 * inserted as its own row in the `setups` table (same schema as the
 * deterministic path), tagged with `payload.atlas: true` and
 * `payload.source: "llm_agent"` so downstream consumers can tell them apart.
 *
 * Each insert is followed by a publish to `channels.setups` with
 * `kind: "armed"` so the dashboard / SSE bridge can render them in real
 * time alongside the deterministic `kind: "trade"` setups.
 *
 * Errors on individual setups are caught and logged so one bad row never
 * blocks the rest of the batch.
 */

import type { AgentEnvelope } from "../agent/contracts/agentEnvelope.js";
import type { EvidenceRef } from "../prompts/tradingAgent.user.js";
import { getRecentLossCountForSymbol, insertSetup, listActiveAtlasWatchlist } from "../db/queries.js";
import { publish, channels, getRedis, k } from "../db/redis.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { evaluateSessionLockout } from "./sessionGuards.js";
import {
  runGateChain,
  applyAcceptToContext,
  type GateContext,
  type GateReason,
} from "./gateChain.js";
import { log } from "../utils/log.js";

/** Cap on the recent-rejections ring buffer (LIST). */
const REJECTIONS_RING_CAP = 200;

/** Reasons we currently emit. Keeps the dashboard's filter UI honest.
 *  Superset of `GateReason` from gateChain.ts plus the wrapper-only
 *  `insert_failed` reason emitted when DB insert throws after a clean
 *  gate pass. */
export type RejectionReason = GateReason | "insert_failed";

/**
 * Push one rejection record to the Redis ring buffer so the dashboard
 * can surface it. Best-effort: any Redis error is swallowed (logged at
 * DEBUG) so persistence flow is never blocked by observability.
 */
async function recordRejection(entry: {
  symbol: string;
  reason: RejectionReason;
  message: string;
  clientSetupId: string;
  direction?: string;
  rr?: number | null;
  minRr?: number | null;
  entry?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  analysisId: number;
  runId: string;
}): Promise<void> {
  try {
    const r = getRedis();
    const payload = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    await r.lpush(k.setupRejectionsRecent, payload);
    await r.ltrim(k.setupRejectionsRecent, 0, REJECTIONS_RING_CAP - 1);
  } catch (err) {
    log.warn("persistArmedSetups: rejection ring push failed", {
      msg: (err as Error).message,
    });
  }
}

export interface PersistArmedSetupsInput {
  symbol: string;
  analysisId: number;
  runId: string;
  envelope: AgentEnvelope;
  /**
   * Minimum acceptable `abs(entry - stopLoss)` in price units. When provided,
   * any armedSetup whose stop is closer than this is rejected with reason
   * `stop_too_tight` (matches Improvement Backlog class). Source: the
   * `volatility.minStopDistance` field of the InitialBundle.
   */
  minStopDistance?: number | null;
  /**
   * Minimum acceptable planned Risk:Reward ratio. Any armedSetup whose
   * `riskRewardR` is below this is rejected with reason `rr_below_threshold`.
   * Source: `cfg.MIN_RR` (default 1.5 as of 2026-05-17; see env.ts).
   */
  minRr?: number | null;
  /**
   * R7 (2026-05-14) — the *configured* MIN_RR before adaptive yield.
   * When `minRr` (the adaptive floor) is strictly less than this, the
   * gate accepts the setup but downscales `sizeHint` proportionally
   * (R8) so reward-on-equity at the lower RR is comparable to a
   * full-size trade at the configured floor.
   * When omitted or equal to `minRr`, no downscale is applied.
   */
  configuredMinRr?: number | null;
  /**
   * Current spot price (last close on the entry timeframe). Used by the
   * P1-1 entry-distance guardrail: if `abs(entry - spot) > 1.5 * atr1m`,
   * the limit will likely never fill before TP/SL is hit, so we reject
   * with reason `entry_too_far`. Optional: when null, the guardrail is
   * skipped (legacy behaviour).
   */
  spot?: number | null;
  /**
   * 1-min ATR in price units, used together with `spot` for the P1-1
   * entry-distance guardrail. Source: `volatility.ltfAtr` from
   * deriveVolatilityBlock.
   */
  atr1m?: number | null;
  /** R2/R3 (2026-05-14) — HTF swing-high price levels (used as TP
   *  candidates for auto-stretch when planned RR is in the 1.8–minRr
   *  band). When omitted, auto-stretch falls back to evidence-only. */
  htfHighs?: number[];
  /** R2/R3 — HTF swing-low price levels (TP candidates for short
   *  side). */
  htfLows?: number[];
  /** R3/R4 — Evidence array used to derive structural TP candidates
   *  (pools, sweeps, opposite zones) and zone edges (for the deepen-
   *  entry clamp). When omitted, auto-stretch only sees HTF swings and
   *  auto-deepen runs without zone-edge clamping. */
  evidenceForRrSupport?: EvidenceRef[];
  /** Daily-review fix #1 (2026-05-15): when true (default), reject any
   *  armedSetup whose envelope `uncertaintyFlags` includes "htf_ambiguous".
   *  See cfg.BLOCK_HTF_AMBIGUOUS. Pass `false` from tests to opt out. */
  blockHtfAmbiguous?: boolean;
  /** Daily-review fix #2 (2026-05-15): when true (default), reject **long**
   *  armedSetups whose envelope `uncertaintyFlags` includes "trend_maturity_late".
   *  See cfg.BLOCK_TREND_MATURITY_LATE_LONGS. */
  blockTrendMatureLateLongs?: boolean;
  /** E2 symbol circuit breaker (Phase 6, 2026-05-17). Threshold > 0 enables
   *  the gate. Defaults derived from cfg.CIRCUIT_BREAKER_LOSSES /
   *  cfg.CIRCUIT_BREAKER_WINDOW_HOURS when omitted. */
  circuitBreakerLossThreshold?: number;
  circuitBreakerWindowHours?: number;
}

export interface PersistedArmedSetup {
  clientSetupId: string;
  setupId: number;
}

export interface PersistArmedSetupsResult {
  persisted: PersistedArmedSetup[];
  failed: Array<{ clientSetupId: string; error: string }>;
}

/** Test seam: swap the insert+publish primitives. */
export interface PersistDeps {
  insertSetup: typeof insertSetup;
  publish: typeof publish;
}
const realDeps: PersistDeps = { insertSetup, publish };

let depsOverride: PersistDeps | null = null;
export function _setPersistArmedDeps(d: PersistDeps | null): void {
  depsOverride = d;
}
function getDeps(): PersistDeps {
  return depsOverride ?? realDeps;
}

/**
 * Persist + publish the envelope's armedSetups[]. Idempotency is the
 * caller's job — re-running a tick will create duplicate rows. (The DB
 * schema doesn't currently carry a unique (analysis_id, clientSetupId)
 * key; adding one is a Phase 1.6 task.)
 */
export async function persistArmedSetups(
  input: PersistArmedSetupsInput,
): Promise<PersistArmedSetupsResult> {
  const {
    symbol,
    analysisId,
    runId,
    envelope,
    minStopDistance,
    minRr,
    configuredMinRr,
    spot,
    atr1m,
    htfHighs,
    htfLows,
    evidenceForRrSupport,
  } = input;
  const persisted: PersistedArmedSetup[] = [];
  const failed: Array<{ clientSetupId: string; error: string }> = [];
  const deps = getDeps();

  // R2/R3 — build the structural-target pool ONCE per envelope so the
  // try-stretch helper has a uniform set of price levels to choose from.
  const stretchCandidates: number[] = [];
  if (Array.isArray(htfHighs)) for (const p of htfHighs) if (Number.isFinite(p)) stretchCandidates.push(p);
  if (Array.isArray(htfLows)) for (const p of htfLows) if (Number.isFinite(p)) stretchCandidates.push(p);
  if (Array.isArray(evidenceForRrSupport)) {
    for (const e of evidenceForRrSupport) {
      const data = (e.data as Record<string, unknown> | undefined) ?? {};
      const price =
        typeof data.price === "number"
          ? data.price
          : typeof data.level === "number"
            ? data.level
            : null;
      if (price != null && Number.isFinite(price)) stretchCandidates.push(price);
      // Zones contribute their high/low edges as TP magnets for the
      // opposite side.
      const zh = typeof data.high === "number" ? data.high : null;
      const zl = typeof data.low === "number" ? data.low : null;
      if (zh != null && Number.isFinite(zh)) stretchCandidates.push(zh);
      if (zl != null && Number.isFinite(zl)) stretchCandidates.push(zl);
    }
  }
  // R4 — quick lookup: for each zone in evidence, find the (high, low)
  // edges so the deepen-entry helper can clamp safely. The agent
  // doesn't tell us *which* zone its setup anchored to, so we pick the
  // zone whose [low, high] band actually contains the proposed entry.
  const zoneBands: Array<{ high: number; low: number }> = [];
  if (Array.isArray(evidenceForRrSupport)) {
    for (const e of evidenceForRrSupport) {
      if (e.kind !== "zone") continue;
      const data = (e.data as Record<string, unknown> | undefined) ?? {};
      const high = typeof data.high === "number" ? data.high : null;
      const low = typeof data.low === "number" ? data.low : null;
      if (high != null && low != null && Number.isFinite(high) && Number.isFinite(low) && high > low) {
        zoneBands.push({ high, low });
      }
    }
  }
  function findZoneBand(entry: number): { high: number; low: number } | null {
    for (const b of zoneBands) {
      if (entry >= b.low && entry <= b.high) return b;
    }
    return null;
  }

  // Same-direction duplicate guard. The system prompt asks the agent to
  // avoid restacking — this is the persistence-layer enforcement, fired
  // when the agent ignores its own rule. We snapshot the active watchlist
  // ONCE per envelope so re-entry checks are deterministic across the
  // armedSetups[] loop. Failure to fetch is non-fatal: we proceed without
  // the guard rather than blocking the entire envelope.
  let activeDirections: Set<"long" | "short"> = new Set();
  // P1-2: per-direction most-recent armed/triggered_open timestamp (ms),
  // used to reject opposite-direction stacks created within the last 5 min.
  const directionLastTsMs: Partial<Record<"long" | "short", number>> = {};
  // Phase 1 (2026-05-17): per-direction id of the most-recent active setup,
  // surfaced in P4 duplicate context so the rejection points at the row
  // the agent should call M9_MutateSetup against.
  const directionActiveSetupId: Partial<Record<"long" | "short", number>> = {};
  try {
    const active = await listActiveAtlasWatchlist(symbol, 50);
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
  } catch (err) {
    log.warn("persistArmedSetups: duplicate-guard prefetch failed", {
      symbol,
      error: (err as Error).message,
    });
    activeDirections = new Set();
  }
  // Track directions armed *within this envelope* so two armedSetups in
  // the same tick can't stack on each other either.
  const envelopeDirections = new Set<"long" | "short">();

  // P0-5: session-open lockout. Computed once per envelope using the
  // current wall-clock; if the LLM flagged `event_window_ok` we honour it.
  const eventWindowOk = Array.isArray(envelope.uncertaintyFlags)
    && envelope.uncertaintyFlags.includes("event_window_ok");
  const lockout = evaluateSessionLockout(new Date(), eventWindowOk);

  // Daily-review gates (2026-05-15). Computed once per envelope. The agent
  // is the source of truth for these flags — if it self-flagged ambiguous
  // HTF bias or a late/exhausted trend, persistence layer enforces the
  // consequence rather than letting the agent override its own warning.
  // See docs/daily-review-2025-11-29.md Themes A & B.
  // Defaults are ON (block) so callers that omit the opts get the new
  // safer behaviour automatically. Tests can pass `false` to opt out.
  const blockHtfAmbiguous = input.blockHtfAmbiguous !== false;
  const blockTrendMatureLateLongs = input.blockTrendMatureLateLongs !== false;
  const flags = Array.isArray(envelope.uncertaintyFlags) ? envelope.uncertaintyFlags : [];
  const hasHtfAmbiguous = flags.includes("htf_ambiguous");
  const hasTrendMatureLate = flags.includes("trend_maturity_late");

  // E2 symbol circuit breaker (Phase 6, 2026-05-17). Pre-fetch the recent
  // loss count ONCE per envelope. Caller (tick.ts) supplies the threshold
  // + window; we honour 0 as "disabled" without even hitting the DB. The
  // query is best-effort (errors -> 0 → fail-open).
  const circuitBreakerLossThreshold = typeof input.circuitBreakerLossThreshold === "number"
    ? input.circuitBreakerLossThreshold
    : 0;
  const circuitBreakerWindowHours = typeof input.circuitBreakerWindowHours === "number"
    ? input.circuitBreakerWindowHours
    : 2;
  const recentLossCount = circuitBreakerLossThreshold > 0
    ? await getRecentLossCountForSymbol(symbol, circuitBreakerWindowHours)
    : 0;

  // Build the per-envelope GateContext ONCE. The chain mutates only the
  // two direction sets on accept; everything else is read-only inside the
  // chain. Wall-clock is injected so tests can pin time without mocking
  // Date.now globally.
  const gateCtx: GateContext = {
    symbol,
    lockout,
    hasHtfAmbiguous,
    hasTrendMatureLate,
    // Envelope path does not pass htfBias / confluenceCount / freshHtfFvgId
    // — the legacy flat P2/P3 blocks apply when these are null.
    htfBias: null,
    confluenceCount: null,
    freshHtfFvgId: null,
    blockHtfAmbiguous,
    blockTrendMatureLateLongs,
    activeDirections,
    envelopeDirections,
    directionLastTsMs,
    directionActiveSetupId,
    minRr: typeof minRr === "number" ? minRr : null,
    configuredMinRr: typeof configuredMinRr === "number" ? configuredMinRr : null,
    minStopDistance: typeof minStopDistance === "number" ? minStopDistance : null,
    spot: typeof spot === "number" ? spot : null,
    atr1m: typeof atr1m === "number" ? atr1m : null,
    stretchCandidates,
    findZoneBand,
    recentLossCount,
    circuitBreakerLossThreshold,
    circuitBreakerWindowHours,
    now: () => Date.now(),
  };

  for (let armed of envelope.armedSetups) {
    // ---- Pure gate chain ------------------------------------------------
    // Decision logic lives in gateChain.ts. This wrapper handles the side
    // effects: recordRejection on reject, insertSetup/publish/lineage on
    // accept. Behaviour parity with the prior inline chain is preserved
    // including rejection messages and rationale decorations.
    const gateResult = runGateChain(armed, gateCtx);
    if (!gateResult.ok) {
      log.warn(`persistArmedSetups: rejected by ${gateResult.reason}`, {
        symbol,
        clientSetupId: armed.clientSetupId,
        direction: armed.direction,
        terminal: gateResult.terminal,
        context: gateResult.context,
      });
      failed.push({ clientSetupId: armed.clientSetupId, error: gateResult.message });
      void recordRejection({
        symbol,
        reason: gateResult.reason,
        message: gateResult.message,
        clientSetupId: armed.clientSetupId,
        direction: armed.direction,
        rr: armed.riskRewardR ?? null,
        minRr: gateResult.reason === "rr_below_threshold" ? (gateCtx.minRr ?? null) : null,
        entry: armed.entry,
        stopLoss: armed.stopLoss,
        takeProfit: armed.takeProfit,
        analysisId,
        runId,
      });
      continue;
    }
    armed = gateResult.accepted;
    // Emit one log line per applied adjustment so historical-grep tooling
    // (and the postmortem audit) keeps working unchanged.
    for (const adj of gateResult.appliedAdjustments) {
      const tag =
        adj.kind === "auto_stretched_tp" ? "R3 auto-stretched TP"
        : adj.kind === "auto_deepened_entry" ? "R4 auto-deepened entry"
        : "R8 proportional size";
      log.info(`persistArmedSetups: ${tag}`, {
        symbol,
        clientSetupId: armed.clientSetupId,
        ...adj.detail,
      });
    }
    try {
      const originalRisk = Math.abs(armed.entry - armed.stopLoss);
      const setupId = await deps.insertSetup({
        symbol,
        // Atlas envelope doesn't carry a grade. Tag as "ATLAS" so it's
        // visually distinct in the dashboard and analytics can filter on it.
        grade: "ATLAS",
        direction: armed.direction,
        entry: armed.entry,
        stop: armed.stopLoss,
        target: armed.takeProfit,
        rr: armed.riskRewardR,
        trade_class: "atlas_armed",
        payload: {
          atlas: true,
          source: "llm_agent",
          schemaVersion: envelope.schemaVersion,
          clientSetupId: armed.clientSetupId,
          analysisId,
          runId,
          trigger: armed.trigger,
          expiresAt: armed.expiresAt,
          rationale: armed.rationale,
          sizeHint: armed.sizeHint ?? null,
          riskRewardR: armed.riskRewardR,
          // Risk-baseline snapshot for accurate realised-R accounting when
          // the SL is later trailed (BE+, runner trail). The outcome job
          // reads `originalRisk` rather than the live `stop` column so a
          // trailed-into-profit exit is booked as a positive R, not -1R.
          // `initialStop` is kept alongside for forensic replay.
          originalRisk,
          initialStop: armed.stopLoss,
          // Snapshot a tiny slice of envelope-level context for forensic use.
          analysis: envelope.analysis,
          uncertaintyFlags: envelope.uncertaintyFlags,
        },
      });
      persisted.push({ clientSetupId: armed.clientSetupId, setupId });
      envelopeDirections.add(armed.direction);

      // Phase 2.5a — append `created` lineage row so every armed setup has
      // a baseline version-1 entry for replay + dashboard timeline. Helper
      // never throws; failures are logged inside it and do not block the
      // outbound publish below.
      void appendSetupLineage({
        setupId,
        eventKind: "created",
        runId,
        source: "llm_agent",
        payload: {
          symbol,
          clientSetupId: armed.clientSetupId,
          direction: armed.direction,
          entry: armed.entry,
          stopLoss: armed.stopLoss,
          takeProfit: armed.takeProfit,
          riskRewardR: armed.riskRewardR,
          trigger: armed.trigger,
          expiresAt: armed.expiresAt,
          rationale: armed.rationale,
          sizeHint: armed.sizeHint ?? null,
          analysisId,
          schemaVersion: envelope.schemaVersion,
          // H1 (audit-fix-plan-may26): replay-grade record of which gate
          // adjustments shaped the accepted setup.
          extras: {
            gateChain: {
              adjustmentsApplied: gateResult.appliedAdjustments.map((a) => ({
                kind: a.kind,
                detail: a.detail,
              })),
            },
          },
        },
      });

      void import("../broker/brokerService.js").then(({ brokerService }) => {
        void brokerService.placeForSetup(setupId).catch(() => {});
      });

      try {
        await deps.publish(channels.setups, {
          kind: "armed",
          source: "llm_agent",
          id: setupId,
          symbol,
          clientSetupId: armed.clientSetupId,
          direction: armed.direction,
          trigger: armed.trigger,
          entry: armed.entry,
          stop: armed.stopLoss,
          target: armed.takeProfit,
          rr: armed.riskRewardR,
          expiresAt: armed.expiresAt,
          rationale: armed.rationale,
          analysisId,
          runId,
        });
      } catch (pubErr) {
        // Publish failure is non-fatal — the row is already in the DB.
        log.warn("persistArmedSetups: publish failed", {
          symbol,
          clientSetupId: armed.clientSetupId,
          error: (pubErr as Error).message,
        });
      }
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      failed.push({ clientSetupId: armed.clientSetupId, error: msg });
      log.warn("persistArmedSetups: insert failed", {
        symbol,
        clientSetupId: armed.clientSetupId,
        error: msg,
      });
      void recordRejection({
        symbol,
        reason: "insert_failed",
        message: msg,
        clientSetupId: armed.clientSetupId,
        direction: armed.direction,
        rr: armed.riskRewardR ?? null,
        entry: armed.entry,
        stopLoss: armed.stopLoss,
        takeProfit: armed.takeProfit,
        analysisId,
        runId,
      });
    }
  }

  return { persisted, failed };
}
