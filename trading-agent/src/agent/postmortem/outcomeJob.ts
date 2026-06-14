/**
 * Atlas v2 Phase 2.5b — Outcome detection job.
 *
 * For each `triggered_open` atlas setup on a symbol, evaluate the latest
 * entry-TF candle against TP / SL. On hit:
 *   1. Compute realized R against the **original** risk recorded at setup
 *      creation (`payload.originalRisk`), NOT the live `stop` column.
 *      The live `stop` may have been trailed (BE+, runner trail) — using
 *      that as the denominator would corrupt analytics: a trailed-into-
 *      profit exit on a BE+ stop would otherwise be booked as -1R when
 *      it is actually a positive partial win. When `payload.originalRisk`
 *      is absent (legacy rows) we fall back to `abs(entry - stop)` which
 *      yields the historical -1R behaviour for stops that were never
 *      moved.
 *   2. UPDATE setups SET outcome, exit_price, exit_ts, realized_r — a small
 *      snapshot for the post-mortem worker to ground itself.
 *   3. appendSetupLineage with eventKind:'closed', source:'outcome_job'.
 *      The lineage helper's status state-machine flips status to 'closed'
 *      in the same transaction, so the watchlist filter sees the change
 *      immediately.
 *
 * "Hit" semantics — price touch (candle range contains the level):
 *   SL hit if candle.low <= stop   <= candle.high
 *   TP hit if candle.low <= target <= candle.high
 *
 * No direction assumption is made. The candle range containing a level
 * is the universal "price touched here" check for all order types.
 *
 * If a single candle covers BOTH levels (stop AND target inside [low,high])
 * we mark it `invalidated` (ambiguous fill — happens on news spikes). The
 * post-mortem will note the ambiguity.
 *
 * Per-row try/catch — one bad row never blocks the batch. Lineage append
 * failures are best-effort (helper logs internally).
 */

import { getPool } from "../../db/timescale.js";
import { appendSetupLineage } from "../../db/setupLineage.js";
import { isLiveExecutionEnabled } from "../../broker/liveExecution.js";
import { log } from "../../utils/log.js";
import type { OHLC } from "../../types.js";
import type { Outcome } from "./postmortemSchema.js";

export interface OpenSetupRow {
  id: number;
  symbol: string;
  direction: "long" | "short" | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  /** Setup creation timestamp (column `setups.ts`). Used as the absolute
   *  floor when filtering outcome-scan candles so we never match wicks
   *  that predate the setup itself. */
  ts?: string | Date | null;
  payload: Record<string, unknown> | null;
  /** P0.2 (audit-fix-plan-may26) — frozen |entry-stop| at create time.
   *  Source of truth for the realised-R denominator. Falls back through
   *  payload.originalRisk → |entry - current stop| only when this column
   *  is null (legacy pre-migration rows). */
  entryRiskDistance?: number | null;
}

export interface DetectOutcomesInput {
  symbol: string;
  /** Sequence of entry-TF candles in ASCENDING order to sweep against
   *  triggered_open setups. The lifecycle sweeper passes everything since
   *  each setup's `payload.lastOutcomeCheckTs`. For backwards-compat the
   *  per-tick caller may still pass a single freshest candle via
   *  `latestCandle`; if both are provided, `candles` wins. */
  candles?: OHLC[];
  latestCandle?: OHLC;
  runId: string;
  now?: Date;
}

export interface DetectedOutcome {
  setupId: number;
  outcome: Outcome;
  exitPrice: number;
  realizedR: number | null;
}

export interface DetectOutcomesResult {
  scanned: number;
  closed: DetectedOutcome[];
  failed: Array<{ setupId: number; error: string }>;
}

export interface OutcomeJobDeps {
  /** Triggered-open atlas setups for this symbol. */
  listTriggeredOpen: (symbol: string) => Promise<OpenSetupRow[]>;
  /** Snapshot outcome metadata onto the setups row before lineage close. */
  recordOutcome: (
    id: number,
    cols: {
      outcome: Outcome;
      exitPrice: number;
      exitTs: Date;
      realizedR: number | null;
      /** B3 (2026-05-17): organic SL/TP attribution. 'tp_organic' for
       *  tp_hit, 'sl_organic' for sl_hit / be_stop. Other outcomes
       *  (invalidated) leave it null. */
      closeSource?: "sl_organic" | "tp_organic" | null;
    },
  ) => Promise<void>;
  /** Patch payload server-side (jsonb concat). Used to advance the
   *  per-setup `lastOutcomeCheckTs` checkpoint so re-runs are
   *  incremental. */
  patchPayload?: (id: number, patch: Record<string, unknown>) => Promise<void>;
  /** P0.1 #3 (audit-fix-plan-may26) — forced full-history re-scan
   *  fallback. When a triggered_open setup's `lastOutcomeCheckTs` lags
   *  wall-clock by more than `max(2×expectedHoldMinutes, 30 min)`, the
   *  per-tick `input.candles` window almost certainly does NOT cover
   *  the missed wick (#486 bug). Use this dep to pull the full candle
   *  range from the setup's `triggered_at` through `now` for that one
   *  row. Optional — callers that omit it lose only the backfill
   *  safety net. */
  getCandlesBetween?: (
    symbol: string,
    startInclusive: Date,
    endInclusive: Date,
  ) => Promise<OHLC[]>;
  /** I2 (2026-05-30 forensic) — auto_trail_be_plus. When invoked the
   *  caller must move the live `setups.stop` column to `newStop` AND
   *  stamp `slLocked: true` + `beTrailedAt` on payload so subsequent
   *  outcome detection treats a touch as `be_stop` (positive R), not
   *  `sl_hit`. Optional — callers that omit it disable auto-trail. */
  applyStopUpdate?: (
    id: number,
    newStop: number,
    payloadPatch: Record<string, unknown>,
  ) => Promise<void>;
}

let depsOverride: OutcomeJobDeps | null = null;
export function _setOutcomeJobDeps(d: OutcomeJobDeps | null): void {
  depsOverride = d;
}

function realDeps(): OutcomeJobDeps {
  return {
    listTriggeredOpen: async (symbol) => {
      const { rows } = await getPool().query(
        `SELECT id, symbol, direction, entry, stop, target, ts, payload, entry_risk_distance
           FROM setups
          WHERE symbol = $1
            AND status = 'triggered_open'
          ORDER BY ts DESC
          LIMIT 200`,
        [symbol],
      );
      return rows.map((r: Record<string, unknown>) => ({
        id: r.id as number,
        symbol: r.symbol as string,
        direction: (r.direction as "long" | "short" | null) ?? null,
        entry: (r.entry as number | null) ?? null,
        stop: (r.stop as number | null) ?? null,
        target: (r.target as number | null) ?? null,
        ts: (r.ts as string | Date | null) ?? null,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
        entryRiskDistance: r.entry_risk_distance == null ? null : Number(r.entry_risk_distance),
      }));
    },
    recordOutcome: async (id, cols) => {
      await getPool().query(
        `UPDATE setups
            SET outcome      = $2,
                exit_price   = $3,
                exit_ts      = $4,
                realized_r   = $5,
                close_source = $6
          WHERE id = $1`,
        [id, cols.outcome, cols.exitPrice, cols.exitTs, cols.realizedR, cols.closeSource ?? null],
      );
    },
    patchPayload: async (id, patch) => {
      await getPool().query(
        `UPDATE setups
            SET payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb
          WHERE id = $1`,
        [id, JSON.stringify(patch)],
      );
    },
    getCandlesBetween: async (symbol, startInclusive, endInclusive) => {
      const { getCandlesBetween } = await import("../../db/timescale.js");
      return getCandlesBetween(symbol, "1min", startInclusive, endInclusive, 5000);
    },
    applyStopUpdate: async (id, newStop, patch) => {
      // I2 (2026-05-30): single transaction so the column move and the
      // payload flag (slLocked / beTrailedAt) are committed atomically.
      await getPool().query(
        `UPDATE setups
            SET stop = $2::double precision,
                payload = COALESCE(payload, '{}'::jsonb) || $3::jsonb
          WHERE id = $1`,
        [id, newStop, JSON.stringify(patch)],
      );
    },
  };
}

function getDeps(): OutcomeJobDeps {
  return depsOverride ?? realDeps();
}

// ── Pure outcome evaluator (exported for unit tests) ───────────────────

export interface EvaluateOutcomeOutput {
  outcome: Outcome;
  exitPrice: number;
  realizedR: number | null;
}

/**
 * Direction-aware TP/SL evaluator. Returns null if no level was breached
 * by the candle. When BOTH levels are breached in the same candle, the
 * outcome is `invalidated` (ambiguous fill order); exitPrice falls back
 * to the entry and realizedR is left null.
 *
 * `originalRisk` (price units) is the |entry - initialStop| at setup
 * creation time, captured in `payload.originalRisk` by the persistence
 * layer. When provided and the SL has been trailed into profit (i.e. the
 * exit price is on the *winning* side of entry for the setup direction),
 * the realised R is computed as a positive ratio of nominal return /
 * original risk — preserving wins that close on a trail rather than at
 * the engineered TP. When omitted (legacy rows or rows without a
 * recorded original risk) we fall back to the historical "any SL hit
 * = -1R" behaviour, which is correct only when the stop was never moved.
 */
export function evaluateOutcome(
  row: { direction: "long" | "short" | null; entry: number | null; stop: number | null; target: number | null; payload?: Record<string, unknown> | null },
  candle: OHLC,
  originalRisk?: number | null,
): EvaluateOutcomeOutput | null {
  const { direction, entry, stop, target } = row;
  if (direction == null || entry == null || stop == null || target == null) return null;

  let hitStop = false;
  let hitTarget = false;
  // Price-touch: a level is hit when the candle's range contains it.
  // candle.low <= level <= candle.high — same check for SL and TP,
  // works for all order types and regardless of direction.
  hitStop   = candle.low <= stop   && stop   <= candle.high;
  hitTarget = candle.low <= target && target <= candle.high;
  if (!hitStop && !hitTarget) return null;

  const liveRisk = Math.abs(entry - stop);
  const baselineRisk = typeof originalRisk === "number" && Number.isFinite(originalRisk) && originalRisk > 0
    ? originalRisk
    : liveRisk;
  if (baselineRisk === 0) {
    // Degenerate setup; record as invalidated so the post-mortem catches it.
    return { outcome: "invalidated", exitPrice: entry, realizedR: null };
  }

  if (hitStop && hitTarget) {
    // Both levels are inside this candle's range. We can't observe intra-bar
    // order directly, but the candle OPEN tells us where price started: the
    // level closer to open was reached first.
    const distToStop   = Math.abs(candle.open - stop);
    const distToTarget = Math.abs(candle.open - target);
    if (distToStop <= distToTarget) {
      // SL reached first — fall through to the hitStop branch below.
      hitTarget = false;
    } else {
      // TP reached first — fall through to the hitTarget branch below.
      hitStop = false;
    }
  }
  if (hitStop) {
    // Compute nominal return of exiting at the live stop, signed by direction.
    // When the trail moved the stop above entry (long) / below entry (short),
    // this is positive — the trade closed on a runner trail and the realised
    // R is positive against the *original* risk.
    const dirSign = direction === "long" ? 1 : -1;
    const nominalReturn = (stop - entry) * dirSign;
    // BE-stop classification (2026-05-14 forensics) — if the live SL has
    // been trailed to within `slEpsilon` of entry, OR the mutation layer
    // stamped `slLocked: true` / `beTrailedAt` on the row, the outcome is
    // `be_stop` rather than `sl_hit`. Prevents #221/#255-style exits from
    // booking as full -1R losses in dashboards.
    const payload = row.payload ?? {};
    const slLockedFlag = (payload as { slLocked?: unknown }).slLocked === true;
    const beTrailedAt = (payload as { beTrailedAt?: unknown }).beTrailedAt;
    const slEpsilon = Math.max(Math.abs(entry) * 1e-4, 1e-9); // 1bp of price
    const trailedToBE = slLockedFlag
      || (typeof beTrailedAt === "string" && beTrailedAt.length > 0)
      || Math.abs(stop - entry) <= slEpsilon;
    if (trailedToBE) {
      return { outcome: "be_stop", exitPrice: stop, realizedR: nominalReturn / baselineRisk };
    }
    if (nominalReturn > 0) {
      return { outcome: "sl_hit", exitPrice: stop, realizedR: nominalReturn / baselineRisk };
    }
    // Stop at or worse than entry — booked as a full -1R against original risk
    // (or fractional loss if SL was tightened toward entry but not past it).
    return { outcome: "sl_hit", exitPrice: stop, realizedR: nominalReturn / baselineRisk };
  }
  // hitTarget
  const reward = Math.abs(target - entry);
  return { outcome: "tp_hit", exitPrice: target, realizedR: reward / baselineRisk };
}

// ── Public entry ───────────────────────────────────────────────────────

function tsMs(c: OHLC): number {
  return Date.parse(c.timestamp);
}

/**
 * Parse a numeric exit-management knob from env with a default. Positive
 * by default; pass `allowZero` for knobs where 0 is a valid value (e.g.
 * a pure break-even lock). Lets the trail / partial policy be tuned per
 * deployment without a redeploy.
 */
function trailEnvR(name: string, dflt: number, allowZero = false): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return dflt;
  return allowZero ? (raw >= 0 ? raw : dflt) : (raw > 0 ? raw : dflt);
}

export async function detectOutcomes(
  input: DetectOutcomesInput,
): Promise<DetectOutcomesResult> {
  const deps = getDeps();
  const result: DetectOutcomesResult = { scanned: 0, closed: [], failed: [] };

  if (isLiveExecutionEnabled()) {
    return result;
  }

  // Normalise the sweep window
  // or a single freshest candle (legacy). Sort ascending by time so each
  // candle is evaluated strictly in chronological order — whichever candle
  // first contains SL or TP closes the setup, regardless of how many candles
  // are in the batch. Within a single candle that covers both levels, the
  // level closer to candle.open is treated as the earlier hit.
  const sweep: OHLC[] = (input.candles && input.candles.length
    ? input.candles
    : (input.latestCandle ? [input.latestCandle] : [])
  ).slice().sort((a, b) => tsMs(a) - tsMs(b));
  if (sweep.length === 0) return result;
  const lastSweepTs = sweep[sweep.length - 1].timestamp;

  let rows: OpenSetupRow[];
  try {
    rows = await deps.listTriggeredOpen(input.symbol);
  } catch (err) {
    log.warn("detectOutcomes: listTriggeredOpen failed", {
      symbol: input.symbol,
      error: (err as Error).message,
    });
    return result;
  }

  result.scanned = rows.length;

  for (const row of rows) {
    try {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const lastChkRaw = payload.lastOutcomeCheckTs;
      const lastChkMs = typeof lastChkRaw === "string" ? Date.parse(lastChkRaw) : 0;
      // Floor SL/TP scanning at the trigger candle timestamp (or setup
      // creation as a backstop). Candles before the setup was triggered
      // must NEVER count as exit candles, otherwise a stale checkpoint
      // or fresh row would close the trade against a wick that occurred
      // before the setup even existed.
      const triggeredAtRaw = payload.triggeredAt ?? payload.triggerCandleTs;
      const triggeredMs = typeof triggeredAtRaw === "string"
        ? Date.parse(triggeredAtRaw) : 0;
      const createdRaw = (row as { ts?: string | Date | null }).ts;
      const createdMs = createdRaw == null ? 0
        : (createdRaw instanceof Date ? createdRaw.getTime() : Date.parse(String(createdRaw)));
      const floorMs = Math.max(
        Number.isFinite(lastChkMs) ? lastChkMs : 0,
        Number.isFinite(triggeredMs) ? triggeredMs : 0,
        Number.isFinite(createdMs) ? createdMs : 0,
      );
      // Use >= so the trigger candle itself is also scanned for TP/SL.
      // This handles the case where entry AND exit both occur in the same
      // candle (e.g. entry fires at candle open, TP hit later in same bar).
      let candidates = floorMs > 0
        ? sweep.filter((c) => tsMs(c) >= floorMs)
        : sweep;

      // P0.1 #3 (audit-fix-plan-may26) \u2014 forced full-history re-scan.
      // If the per-setup checkpoint has fallen behind wall-clock by more
      // than max(2 \u00d7 expectedHoldMinutes, 30 min), the symbol-level
      // sweep window is unlikely to cover the missed wick. Pull the full
      // candle range [triggeredAt, now] for this single row via the
      // optional dep and use those candidates instead.
      const RESCAN_LAG_MS = 30 * 60_000;
      const nowMs = (input.now ?? new Date()).getTime();
      if (
        deps.getCandlesBetween
        && Number.isFinite(triggeredMs)
        && triggeredMs > 0
        && Number.isFinite(lastChkMs)
        && lastChkMs > 0
        && nowMs - lastChkMs > RESCAN_LAG_MS
      ) {
        try {
          const wide = await deps.getCandlesBetween(
            row.symbol,
            new Date(triggeredMs),
            new Date(nowMs),
          );
          if (wide.length > 0) {
            log.warn("detectOutcomes: forced full-history re-scan", {
              symbol: row.symbol,
              setupId: row.id,
              lagMs: nowMs - lastChkMs,
              triggeredMs,
              widenedCandleCount: wide.length,
              originalCandleCount: candidates.length,
            });
            candidates = wide
              .slice()
              .sort((a, b) => tsMs(a) - tsMs(b))
              .filter((c) => tsMs(c) >= floorMs);
          }
        } catch (err) {
          log.warn("detectOutcomes: getCandlesBetween fallback failed", {
            symbol: row.symbol,
            setupId: row.id,
            msg: (err as Error).message,
          });
        }
      }

      let firedAt: OHLC | null = null;
      let firedOutcome: EvaluateOutcomeOutput | null = null;
      // P0.2 (audit-fix-plan-may26): frozen denominator priority:
      //   1. setups.entry_risk_distance column (single source of truth)
      //   2. payload.originalRisk (legacy persistence path)
      //   3. caller's |entry - row.stop| fallback inside evaluateOutcome
      const erdCol = (row as { entryRiskDistance?: number | null }).entryRiskDistance;
      const originalRiskRaw = payload.originalRisk;
      const originalRisk =
        typeof erdCol === "number" && Number.isFinite(erdCol) && erdCol > 0
          ? erdCol
          : typeof originalRiskRaw === "number" && Number.isFinite(originalRiskRaw) && originalRiskRaw > 0
            ? originalRiskRaw
            : null;

      // ── Exit management: ratcheting trail + partial scale-out ──────────
      // (2026-06-06 redesign — replaces the flat "entry+0.3R freeze" that
      // engaged at 1.5R, never ratcheted, and capped multi-R runners at
      // +0.3R. Forensic: #659 ran +6.21R MFE but booked +0.30R; #663
      // +3.18R→+0.30R; #631 +2.09R→+0.30R. A desk trader banks a portion
      // at an intermediate level and trails the runner behind price,
      // ratcheting the lock UP as MFE grows — never freezing it. Outcome
      // accounting only: the MT5 broker is not wired to this flow (exits
      // are price-derived), so the partial just records banked R and the
      // final exit R is blended. All knobs are env-tunable; defaults below.
      //   AUTO_TRAIL_ENGAGE_R        (1.5)  mfeR floor before we touch SL
      //   AUTO_TRAIL_TARGET_FRACTION (0.5)  far-target setups wait 0.5×target
      //   AUTO_TRAIL_GIVEBACK_R      (1.5)  pullback room: lock = mfeR−this
      //   AUTO_TRAIL_BE_LOCK_R       (0.0)  floor lock once engaged (pure BE)
      //   AUTO_TRAIL_MAX_LOCK_FRACTION (0.9) cap lock at 0.9×target (clears TP)
      //   PARTIAL_TP_ENABLE          (on)   bank a fraction at an intermediate R
      //   PARTIAL_TP_AT_R            (1.5)  desired partial level in R
      //   PARTIAL_TP_LEVEL_FRACTION  (0.6)  cap partial level at 0.6×target
      //   PARTIAL_TP_FRACTION        (0.5)  fraction of position to bank
      const haveR = !!row.direction
        && typeof row.entry === "number" && Number.isFinite(row.entry)
        && typeof row.stop === "number" && Number.isFinite(row.stop)
        && originalRisk != null && originalRisk > 0;
      // Peak favourable excursion (R), carrying the running max from payload
      // so it survives across the incremental per-sweep windows.
      let mfeR = (() => {
        const carried = (payload as { mfeR?: unknown }).mfeR;
        return typeof carried === "number" && Number.isFinite(carried) ? carried : 0;
      })();
      // Partial scale-out state (persists across sweeps). Read here so the
      // final-exit R-blend below also sees a partial booked THIS pass.
      let partialFraction = (() => {
        const f = (payload as { partialFraction?: unknown }).partialFraction;
        return typeof f === "number" && Number.isFinite(f) && f > 0 && f < 1 ? f : 0;
      })();
      let partialBookedR = (() => {
        const b = (payload as { partialBookedR?: unknown }).partialBookedR;
        return typeof b === "number" && Number.isFinite(b) ? b : 0;
      })();
      if (haveR) {
        const dirSign = row.direction === "long" ? 1 : -1;
        const entry = row.entry as number;
        const risk = originalRisk as number;
        let bestFavourableR = 0;
        for (const c of candidates) {
          const fav = row.direction === "long" ? Number(c.high) - entry : entry - Number(c.low);
          if (Number.isFinite(fav)) {
            const favR = fav / risk;
            if (favR > bestFavourableR) bestFavourableR = favR;
          }
        }
        mfeR = Math.max(mfeR, bestFavourableR);
        const plannedTargetR = (typeof row.target === "number" && Number.isFinite(row.target))
          ? Math.abs((row.target as number) - entry) / risk : null;

        // ── 1. Ratcheting trail ──────────────────────────────────────────
        if (deps.applyStopUpdate && process.env.GATE_DISABLE_AUTO_TRAIL !== "true") {
          const engageFloorR = trailEnvR("AUTO_TRAIL_ENGAGE_R", 1.5);
          const targetFraction = trailEnvR("AUTO_TRAIL_TARGET_FRACTION", 0.5);
          const givebackR = trailEnvR("AUTO_TRAIL_GIVEBACK_R", 1.5);
          const beLockR = trailEnvR("AUTO_TRAIL_BE_LOCK_R", 0.0, true);
          const maxLockFraction = trailEnvR("AUTO_TRAIL_MAX_LOCK_FRACTION", 0.9);
          const engageThreshold = (plannedTargetR != null && plannedTargetR > 0)
            ? Math.max(engageFloorR, targetFraction * plannedTargetR)
            : engageFloorR;
          if (mfeR >= engageThreshold) {
            // Lock a GROWING fraction of MFE: floor at beLockR (default pure
            // break-even) and ratchet up toward mfeR − givebackR as the trade
            // runs. Cap just inside the target so the trailed stop can never
            // sit on or through the TP level.
            let lockR = Math.max(beLockR, mfeR - givebackR);
            if (plannedTargetR != null && plannedTargetR > 0) {
              lockR = Math.min(lockR, plannedTargetR * maxLockFraction);
            }
            const newStop = entry + dirSign * lockR * risk;
            // Monotonic: only ever move the stop tighter (toward profit).
            const tighter = row.direction === "long"
              ? newStop > (row.stop as number)
              : newStop < (row.stop as number);
            if (tighter) {
              const previousStop = row.stop as number;
              const trailPatch = {
                slLocked: true,
                beTrailedAt: new Date().toISOString(),
                autoTrailBePlusFromMfeR: mfeR,
                autoTrailPreviousStop: previousStop,
                autoTrailLockR: lockR,
                mfeR,
              };
              try {
                await deps.applyStopUpdate(row.id, newStop, trailPatch);
                // Mutate the in-memory row so the evaluateOutcome pass below
                // uses the new stop AND sees slLocked — a same-sweep touch of
                // the ratcheted stop must classify as be_stop (positive), not
                // sl_hit. (The DB is already patched atomically above.)
                (row as { stop: number }).stop = newStop;
                Object.assign(payload, trailPatch);
                (row as { payload: Record<string, unknown> }).payload = payload;
                void appendSetupLineage({
                  setupId: row.id,
                  eventKind: "updated",
                  runId: input.runId,
                  source: "outcome_job",
                  payload: {
                    symbol: row.symbol,
                    reason: "auto_trail_be_plus",
                    mode: "ratchet",
                    mfeR,
                    lockR,
                    givebackR,
                    engageThreshold,
                    plannedTargetR,
                    previousStop,
                    newStop,
                    entry,
                    originalRisk: risk,
                    direction: row.direction,
                  },
                });
              } catch (err) {
                log.warn("detectOutcomes: auto_trail ratchet failed", {
                  symbol: row.symbol,
                  setupId: row.id,
                  error: (err as Error).message,
                });
              }
            }
          }
        }

        // ── 2. Partial scale-out (bank a portion, let the runner go) ──────
        // Books a fraction of the position the FIRST time MFE reaches an
        // intermediate level (capped inside the target); the remainder rides
        // the trail to TP. The final-exit R below blends:
        //   blendedR = partialBookedR + (1 − fraction) × runnerR
        if (
          deps.patchPayload
          && process.env.PARTIAL_TP_ENABLE !== "false"
          && partialFraction === 0
          && plannedTargetR != null && plannedTargetR > 0
        ) {
          const desiredAtR = trailEnvR("PARTIAL_TP_AT_R", 1.5);
          const levelFraction = trailEnvR("PARTIAL_TP_LEVEL_FRACTION", 0.6);
          const fraction = Math.min(0.9, trailEnvR("PARTIAL_TP_FRACTION", 0.5));
          const partialAtR = Math.min(desiredAtR, plannedTargetR * levelFraction);
          if (partialAtR >= 0.5 && mfeR >= partialAtR) {
            partialFraction = fraction;
            partialBookedR = fraction * partialAtR;
            try {
              await deps.patchPayload(row.id, {
                partialFraction,
                partialBookedR,
                partialAtR,
                partialBookedTs: new Date().toISOString(),
              });
              void appendSetupLineage({
                setupId: row.id,
                eventKind: "updated",
                runId: input.runId,
                source: "outcome_job",
                payload: {
                  symbol: row.symbol,
                  reason: "partial_take",
                  partialAtR,
                  partialFraction,
                  partialBookedR,
                  mfeR,
                  plannedTargetR,
                  direction: row.direction,
                },
              });
            } catch (err) {
              log.warn("detectOutcomes: partial_take failed", {
                symbol: row.symbol,
                setupId: row.id,
                error: (err as Error).message,
              });
            }
          }
        }
      }

      for (const c of candidates) {
        const o = evaluateOutcome(row, c, originalRisk);
        if (o) { firedAt = c; firedOutcome = o; break; }
      }

      if (!firedAt || !firedOutcome) {
        // Nothing breached — advance checkpoint so subsequent sweeps stay
        // incremental.
        if (deps.patchPayload) {
          await deps.patchPayload(row.id, { lastOutcomeCheckTs: lastSweepTs });
        }
        continue;
      }

      const exitTs = new Date(firedAt.timestamp);
      // Blend partial scale-out into realised R: the banked fraction locked
      // `partialBookedR` earlier; the runner fraction exits at this candle.
      // With no partial (partialFraction===0) this is exactly firedOutcome.realizedR.
      const runnerR = firedOutcome.realizedR;
      const blendedR = (runnerR != null && partialFraction > 0)
        ? partialBookedR + (1 - partialFraction) * runnerR
        : runnerR;
      await deps.recordOutcome(row.id, {
        outcome: firedOutcome.outcome,
        exitPrice: firedOutcome.exitPrice,
        exitTs,
        realizedR: blendedR,
        // B3: tp_hit → organic TP; sl_hit + be_stop both ride the SL
        // pathway (be_stop is a trailed-to-BE SL touch, still "organic"
        // from a price-discovery perspective). Other outcomes
        // (invalidated) leave it NULL.
        closeSource:
          firedOutcome.outcome === "tp_hit"
            ? "tp_organic"
            : firedOutcome.outcome === "sl_hit" || firedOutcome.outcome === "be_stop"
              ? "sl_organic"
              : null,
      });
      if (deps.patchPayload) {
        await deps.patchPayload(row.id, { lastOutcomeCheckTs: firedAt.timestamp });
      }

      // Lineage append flips status → 'closed' inside the same DB
      // transaction (statusForEventKind('closed') === 'closed').
      void appendSetupLineage({
        setupId: row.id,
        eventKind: "closed",
        runId: input.runId,
        source: "outcome_job",
        at: exitTs,
        payload: {
          symbol: row.symbol,
          outcome: firedOutcome.outcome,
          exitPrice: firedOutcome.exitPrice,
          exitTs: exitTs.toISOString(),
          realizedR: blendedR,
          runnerR,
          partialFraction,
          partialBookedR,
          candleTs: firedAt.timestamp,
          entry: row.entry,
          stop: row.stop,
          target: row.target,
          direction: row.direction,
          // P0.1 (audit-fix-plan-may26): outcome-detection latency
          // forensics. `firstTouchTs` is the candle whose range first
          // contained SL/TP; `detectedAtTs` is wall-clock at detection.
          // Their delta exposes outcome_job gaps like the #486 71-min
          // miss without requiring any new tables.
          firstTouchTs: firedAt.timestamp,
          detectedAtTs: new Date().toISOString(),
          detectionLagMs: Date.now() - new Date(firedAt.timestamp).getTime(),
        },
      });

      result.closed.push({
        setupId: row.id,
        outcome: firedOutcome.outcome,
        exitPrice: firedOutcome.exitPrice,
        realizedR: blendedR,
      });
    } catch (err) {
      log.warn("detectOutcomes: row failed", {
        symbol: input.symbol,
        setupId: row.id,
        error: (err as Error).message,
      });
      result.failed.push({ setupId: row.id, error: (err as Error).message });
    }
  }

  return result;
}
