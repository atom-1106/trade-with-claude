/**
 * Atlas v2 Phase 2 — Re-evaluate armed atlas setups against the latest
 * entry-TF candle.
 *
 * Each tick (after candle hydration, BEFORE the agent runs) we walk every
 * still-active atlas-tagged setup for this symbol and check:
 *
 *   1. Has it expired? (`payload.expiresAt` in the past)
 *      → mark `payload.expired:true`, publish `{kind:"expired"}`.
 *
 *   2. Did its `payload.trigger` fire against the latest candle?
 *      Trigger types (mirrored from `agentEnvelope.TRIGGER_TYPES`):
 *        - `price_touch`  : candle's [low,high] range covers the level.
 *        - `price_break`  : candle's range covers (level ± epsilon) on the
 *                          direction-appropriate side.
 *        - `close_above`  : candle.close > level.
 *        - `close_below`  : candle.close < level.
 *      → mark `payload.triggered:true`, publish `{kind:"triggered"}`.
 *
 * "Active" = `payload.atlas === true` AND `status = 'armed'`. The status
 * column is the authoritative state machine (set by setupLineage); the
 * legacy `payload.cancelled/triggered/expired` flags are only written by
 * envelope-mode mutations and are NOT set by tools-mode cancels — relying
 * on them caused #327/#331 to be re-triggered after the agent cancelled
 * them via M9_MutateSetup (tools-mode). Symbol-scoped query.
 *
 * Per-row try/catch: a bad row never blocks the rest of the batch.
 * Publish failures are swallowed (DB write already succeeded).
 *
 * Dependency-injected via `_setReevaluatorDeps` for unit tests.
 */

import { getPool } from "../db/timescale.js";
import { publish, channels } from "../db/redis.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { log } from "../utils/log.js";
import type { OHLC } from "../types.js";

export interface ReevaluateAtlasSetupsInput {
  symbol: string;
  /**
   * Sequence of entry-TF candles to walk in ASCENDING order. The sweeper
   * passes everything since each setup's `payload.lastReevalTs` checkpoint
   * (capped). For backwards-compat the per-tick caller may still pass a
   * single freshest candle via `latestCandle`; if both are provided,
   * `candles` wins.
   */
  candles?: OHLC[];
  /** Legacy: the freshest entry-TF candle. Kept so existing tick.ts call
   *  signatures continue to work; equivalent to `candles: [latestCandle]`. */
  latestCandle?: OHLC;
  /** Current wall-clock; defaulted to `new Date()`. */
  now?: Date;
  /** Run id for log/event correlation. */
  runId: string;
}

export interface ReevaluateOutcome {
  setupId: number;
  clientSetupId: string | null;
  kind: "triggered" | "expired";
}

export interface ReevaluateAtlasSetupsResult {
  scanned: number;
  triggered: ReevaluateOutcome[];
  expired: ReevaluateOutcome[];
  failed: Array<{ setupId: number; error: string }>;
}

interface RawArmedRow {
  id: number;
  symbol: string;
  ts: string | Date | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  payload: Record<string, unknown> | null;
}

export interface ReevaluatorDeps {
  /** Active atlas setups for the given symbol. */
  listActive: (symbol: string) => Promise<RawArmedRow[]>;
  /** Patch payload server-side (jsonb concat). */
  patchPayload: (id: number, patch: Record<string, unknown>) => Promise<void>;
  publish: typeof publish;
}

let depsOverride: ReevaluatorDeps | null = null;

export function _setReevaluatorDeps(d: ReevaluatorDeps | null): void {
  depsOverride = d;
}

function realDeps(): ReevaluatorDeps {
  return {
    listActive: async (symbol) => {
      const { rows } = await getPool().query(
        `SELECT id, symbol, ts, entry, stop, target, payload
           FROM setups
          WHERE symbol = $1
            AND status = 'armed'
            AND payload->>'atlas' = 'true'
          ORDER BY ts DESC
          LIMIT 200`,
        [symbol],
      );
      return rows.map((r: Record<string, unknown>) => ({
        id: r.id as number,
        symbol: r.symbol as string,
        ts: (r.ts as string | Date | null) ?? null,
        entry: (r.entry as number | null) ?? null,
        stop: (r.stop as number | null) ?? null,
        target: (r.target as number | null) ?? null,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
      }));
    },
    patchPayload: async (id, patch) => {
      await getPool().query(
        `UPDATE setups
            SET payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb
          WHERE id = $1`,
        [id, JSON.stringify(patch)],
      );
    },
    publish,
  };
}

function getDeps(): ReevaluatorDeps {
  return depsOverride ?? realDeps();
}

// ── Entry-touch evaluation ─────────────────────────────────────────────
//
// A setup activates when price TOUCHES the entry level. The check is
// purely based on whether the candle's price range contains the entry:
//
//   candle.low <= entry <= candle.high
//
// This works for all four pending-order types regardless of whether
// entry is above or below current market price at arm time:
//   Sell Limit  (SHORT, entry above market) — price rallies up to it
//   Sell Stop   (SHORT, entry below market) — price breaks down to it
//   Buy Limit   (LONG,  entry below market) — price drops down to it
//   Buy Stop    (LONG,  entry above market) — price rallies up to it
//
// Eliminates ghost triggers like "close_below" which fired instantly
// because price was already below entry when the setup was created.

/** Returns true when a candle's price range contains the entry level. */
export function entryTouched(
  _direction: "long" | "short" | null,
  entry: number,
  candle: OHLC,
): boolean {
  return candle.low <= entry && entry <= candle.high;
}

// ── Public entry ──────────────────────────────────────────────────────

function tsMs(c: OHLC): number {
  return Date.parse(c.timestamp);
}

export async function reevaluateAtlasSetups(
  input: ReevaluateAtlasSetupsInput,
): Promise<ReevaluateAtlasSetupsResult> {
  const deps = getDeps();
  const now = input.now ?? new Date();
  const result: ReevaluateAtlasSetupsResult = {
    scanned: 0,
    triggered: [],
    expired: [],
    failed: [],
  };

  // Normalise the candle sweep window — caller may pass either a sequence
  // (preferred) or a single legacy `latestCandle`. Sequence is treated as
  // ascending; we sort defensively.
  const sweep: OHLC[] = (input.candles && input.candles.length
    ? input.candles
    : (input.latestCandle ? [input.latestCandle] : [])
  ).slice().sort((a, b) => tsMs(a) - tsMs(b));
  if (sweep.length === 0) return result;
  const lastSweepTs = sweep[sweep.length - 1].timestamp;

  let rows: RawArmedRow[];
  try {
    rows = await deps.listActive(input.symbol);
  } catch (err) {
    log.warn("reevaluateAtlasSetups: listActive failed", {
      symbol: input.symbol,
      error: (err as Error).message,
    });
    return result;
  }

  result.scanned = rows.length;

  for (const row of rows) {
    try {
      const payload = row.payload ?? {};
      const clientSetupId = typeof payload.clientSetupId === "string"
        ? payload.clientSetupId
        : null;

      // Per-setup checkpoint: skip candles already evaluated.
      const lastReevalRaw = payload.lastReevalTs;
      const lastReevalMs = typeof lastReevalRaw === "string"
        ? Date.parse(lastReevalRaw) : 0;
      // Floor at the setup's creation timestamp so a freshly-armed setup
      // (no checkpoint yet) NEVER matches wicks that predate its own
      // creation. Without this floor, a setup created at 16:58 could fire
      // on a wick from 12:52 inside the 1000-candle sweep window.
      const createdMs = row.ts == null ? 0
        : (row.ts instanceof Date ? row.ts.getTime() : Date.parse(String(row.ts)));
      const floorMs = Math.max(
        Number.isFinite(lastReevalMs) ? lastReevalMs : 0,
        Number.isFinite(createdMs) ? createdMs : 0,
      );
      const candidates = floorMs > 0
        ? sweep.filter((c) => tsMs(c) > floorMs)
        : sweep;

      // Expiry takes precedence over trigger so an expired-but-also-touched
      // setup is not marked as `triggered` retroactively.
      const expiresAtRaw = payload.expiresAt;
      if (typeof expiresAtRaw === "string") {
        const expiresAt = Date.parse(expiresAtRaw);
        if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) {
          // C7 (2026-05-17, Phase 5) — measure the closest approach price
          // ever made to the never-filled entry during the setup's life.
          // Persisted so the postmortem layer can tag `expired_near_miss`
          // (when distance ≤ 0.5×spread). Calculated here because we
          // already have the candle window AND the (typed) entry price.
          const entryForApproach = typeof row.entry === "number" && Number.isFinite(row.entry)
            ? row.entry
            : (typeof payload.entry === "number" && Number.isFinite(payload.entry)
              ? (payload.entry as number)
              : null);
          let nearestApproachFromEntry: number | null = null;
          if (entryForApproach != null) {
            let best = Infinity;
            for (const c of candidates) {
              const lo = Number(c.low);
              const hi = Number(c.high);
              if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
              if (lo <= entryForApproach && entryForApproach <= hi) {
                best = 0;
                break;
              }
              const d = entryForApproach < lo ? lo - entryForApproach : entryForApproach - hi;
              if (d < best) best = d;
            }
            if (Number.isFinite(best)) nearestApproachFromEntry = best;
          }

          await deps.patchPayload(row.id, {
            expired: true,
            expiredAt: now.toISOString(),
            expiredRunId: input.runId,
            lastReevalTs: lastSweepTs,
            nearestApproachFromEntry,
          });

          // Phase 2.5a — lineage row for re-evaluator-driven expiry.
          void appendSetupLineage({
            setupId: row.id,
            eventKind: "expired",
            runId: input.runId,
            source: "reevaluator",
            payload: {
              symbol: row.symbol,
              clientSetupId,
              expiresAt: typeof expiresAtRaw === "string" ? expiresAtRaw : null,
              expiredAt: now.toISOString(),
              nearestApproachFromEntry,
            },
          });

          void import("../broker/brokerService.js").then(({ brokerService }) => {
            void brokerService.cancelForSetup(row.id, "expired");
          });

          try {
            await deps.publish(channels.setups, {
              kind: "expired",
              source: "llm_agent",
              id: row.id,
              clientSetupId,
              symbol: row.symbol,
              expiredAt: now.toISOString(),
            });
          } catch (pubErr) {
            log.warn("reevaluateAtlasSetups: publish expired failed", {
              symbol: input.symbol,
              setupId: row.id,
              error: (pubErr as Error).message,
            });
          }
          result.expired.push({ setupId: row.id, clientSetupId, kind: "expired" });
          continue;
        }
      }

      // H3 part 2 (audit-fix-plan-may26) — staleness_floor_breached
      // auto-cancel. Atlas's "patience" anti-pattern: a setup armed 90+
      // minutes ago that price never came within `1.5 × ltfAtr` of is
      // almost certainly invalidated by regime drift; holding it open
      // gives the LLM something to "manage" that has no business
      // existing. Cancel it via the expired path (so postmortem layer
      // sees it) with an explicit `cancelReason` distinguishing it from
      // true expiry.
      const ltfAtrPersisted = typeof payload.atr1m === "number" && Number.isFinite(payload.atr1m)
        ? (payload.atr1m as number)
        : null;
      const createdAtMs = createdMs;
      const ageMs = now.getTime() - createdAtMs;
      const STALENESS_AGE_MS = 90 * 60_000;
      // I7 (2026-05-30 forensic): when ltfAtrPersisted is missing
      // (older arms / Redis miss), fall back to max(5×stopDistance,
      // 0.5%×price) so the H3 staleness gate doesn't silently skip.
      // Suspected cause of S539-class "patience patterns" never being
      // auto-cancelled.
      let stalenessFloorOverride: number | null = null;
      if (ltfAtrPersisted == null || ltfAtrPersisted <= 0) {
        const entryForFallback = typeof row.entry === "number" && Number.isFinite(row.entry)
          ? row.entry
          : (typeof payload.entry === "number" && Number.isFinite(payload.entry)
            ? (payload.entry as number)
            : null);
        const stopForFallback = typeof row.stop === "number" && Number.isFinite(row.stop)
          ? row.stop
          : (typeof payload.stopLoss === "number" && Number.isFinite(payload.stopLoss)
            ? (payload.stopLoss as number)
            : null);
        if (entryForFallback != null && stopForFallback != null) {
          const stopDistFb = Math.abs(entryForFallback - stopForFallback);
          // Floor: whichever is larger so we don't get fooled by a
          // micro-stop on a high-priced symbol or a high-priced stop on
          // a low-priced symbol.
          stalenessFloorOverride = Math.max(5 * stopDistFb, 0.005 * entryForFallback);
        }
      }
      if (
        Number.isFinite(createdAtMs)
        && createdAtMs > 0
        && ageMs >= STALENESS_AGE_MS
        && (
          (ltfAtrPersisted != null && ltfAtrPersisted > 0)
          || (stalenessFloorOverride != null && stalenessFloorOverride > 0)
        )
      ) {
        const entryForApproach = typeof row.entry === "number" && Number.isFinite(row.entry)
          ? row.entry
          : (typeof payload.entry === "number" && Number.isFinite(payload.entry)
            ? (payload.entry as number)
            : null);
        if (entryForApproach != null) {
          // Scan ALL candles since arm (not just post-checkpoint) so a
          // setup that never had its checkpoint advanced still gets a
          // valid nearest-approach reading.
          const sinceArm = sweep.filter((c) => tsMs(c) >= createdAtMs);
          let nearest = Infinity;
          for (const c of sinceArm) {
            const lo = Number(c.low);
            const hi = Number(c.high);
            if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
            if (lo <= entryForApproach && entryForApproach <= hi) { nearest = 0; break; }
            const d = entryForApproach < lo ? lo - entryForApproach : entryForApproach - hi;
            if (d < nearest) nearest = d;
          }
          const floor = ltfAtrPersisted != null && ltfAtrPersisted > 0
            ? 1.5 * ltfAtrPersisted
            : (stalenessFloorOverride ?? 0);
          if (Number.isFinite(nearest) && nearest > floor) {
            await deps.patchPayload(row.id, {
              expired: true,
              expiredAt: now.toISOString(),
              expiredRunId: input.runId,
              lastReevalTs: lastSweepTs,
              nearestApproachFromEntry: nearest,
              cancelReason: "staleness_floor_breached",
            });
            void appendSetupLineage({
              setupId: row.id,
              eventKind: "cancelled",
              runId: input.runId,
              source: "reevaluator",
              payload: {
                symbol: row.symbol,
                clientSetupId,
                cancelledAt: now.toISOString(),
                cancelReason: "staleness_floor_breached",
                ageMinutes: Math.round(ageMs / 60_000),
                nearestApproachFromEntry: nearest,
                ltfAtr: ltfAtrPersisted,
                stalenessFloorOverride,
                floor,
              },
            });
            void import("../broker/brokerService.js").then(({ brokerService }) => {
              void brokerService.cancelForSetup(row.id, "staleness_floor_breached");
            });
            try {
              await deps.publish(channels.setups, {
                kind: "expired",
                source: "llm_agent",
                id: row.id,
                clientSetupId,
                symbol: row.symbol,
                expiredAt: now.toISOString(),
                cancelReason: "staleness_floor_breached",
              });
            } catch (pubErr) {
              log.warn("reevaluateAtlasSetups: publish staleness-cancel failed", {
                symbol: input.symbol,
                setupId: row.id,
                error: (pubErr as Error).message,
              });
            }
            result.expired.push({ setupId: row.id, clientSetupId, kind: "expired" });
            continue;
          }
        }
      }

      // Entry-touch walk — sequential; FIRST candle whose price range
      // CONTAINS the entry level activates the setup.
      // Works for all order types: Sell Limit, Sell Stop, Buy Limit, Buy Stop.
      const direction = payload.direction === "long" || payload.direction === "short"
        ? payload.direction
        : null;

      // Resolve entry: prefer DB column (typed number) over payload string.
      const entryPrice = typeof row.entry === "number" && Number.isFinite(row.entry)
        ? row.entry
        : (typeof payload.entry === "number" && Number.isFinite(payload.entry)
          ? payload.entry as number
          : null);

      if (entryPrice == null) {
        // Cannot evaluate without an entry price — advance checkpoint only.
        await deps.patchPayload(row.id, { lastReevalTs: lastSweepTs });
        continue;
      }

      let firedAt: OHLC | null = null;
      for (const c of candidates) {
        if (entryTouched(direction, entryPrice, c)) {
          firedAt = c;
          break;
        }
      }

      // I-A drift watchdog (2026-06-03, last-30 forensic) — armed-only.
      // T6 in gateChain only runs at propose-time / mutate-time. F15
      // (#616/#609/#606/#603/#598, ≈+12.6R missed) showed setups that
      // passed T6 at arm but became target_runaway as spot drifted toward
      // TP without ever filling the entry. We re-apply the same geometric
      // rule on every armed-not-triggered tick using the latest candle's
      // close as spot proxy:
      //   distance      = |entry - spot|
      //   plannedReward = |entry - target|
      //   spotTp        = |spot  - target|
      //   limit         = min(plannedReward, spotTp)
      //   distance > limit ⇒ auto-cancel as `entry_drift_invalidated`.
      // Skipped when target/entry/spot is missing or degenerate, when a
      // trigger fired this sweep (firedAt set), or when the setup is
      // already older than the staleness gate (which has already had its
      // chance and uses different semantics).
      if (!firedAt) {
        const targetForDrift = typeof row.target === "number" && Number.isFinite(row.target)
          ? row.target
          : (typeof payload.takeProfit === "number" && Number.isFinite(payload.takeProfit)
            ? payload.takeProfit as number
            : null);
        const lastCandle = sweep[sweep.length - 1];
        const spotProxy = lastCandle && Number.isFinite(lastCandle.close)
          ? lastCandle.close
          : null;
        if (targetForDrift != null && spotProxy != null && targetForDrift !== entryPrice) {
          const distance = Math.abs(entryPrice - spotProxy);
          const plannedReward = Math.abs(entryPrice - targetForDrift);
          const spotTp = Math.abs(spotProxy - targetForDrift);
          const geometricDriftLimit = (spotTp > 0 && plannedReward > 0)
            ? Math.min(plannedReward, spotTp)
            : Math.max(spotTp, plannedReward);
          // F-1/F-8 (2026-06-05 fix-effectiveness) — volatility floor on
          // the drift-cancel. The pure geometric limit over-cancels
          // low-volatility range fades: in a squeeze the planned reward is
          // small, so a resting order oscillating within ~1 ATR of its
          // entry trips this watchdog and is killed before it can fill
          // (the ~-10R/wk #644/#646/#648/#651/#658 USD/JPY squeeze-fade
          // cluster). An experienced trader leaves a resting limit alone
          // while price chops around it and only pulls it once price has
          // genuinely run toward target. Require the drift to exceed BOTH
          // the geometric limit AND a noise floor (default 1.5x ltfAtr,
          // matching the staleness gate) before cancelling. Re-arming the
          // setup at the new structure is the agent's job (prompt rule).
          const driftAtrFloorMult = Number(process.env.DRIFT_CANCEL_ATR_FLOOR_MULT) > 0
            ? Number(process.env.DRIFT_CANCEL_ATR_FLOOR_MULT)
            : 1.5;
          const driftAtrFloor = (ltfAtrPersisted != null && ltfAtrPersisted > 0)
            ? driftAtrFloorMult * ltfAtrPersisted
            : 0;
          const driftLimit = Math.max(geometricDriftLimit, driftAtrFloor);
          if (driftLimit > 0 && distance > driftLimit) {
            const which = plannedReward < spotTp ? "plannedReward" : "spot-tp";
            await deps.patchPayload(row.id, {
              expired: true,
              expiredAt: now.toISOString(),
              expiredRunId: input.runId,
              lastReevalTs: lastSweepTs,
              cancelReason: "entry_drift_invalidated",
              driftDistance: distance,
              driftLimit,
              driftWhich: which,
            });
            void appendSetupLineage({
              setupId: row.id,
              eventKind: "cancelled",
              runId: input.runId,
              source: "reevaluator",
              payload: {
                symbol: row.symbol,
                clientSetupId,
                cancelledAt: now.toISOString(),
                cancelReason: "entry_drift_invalidated",
                entry: entryPrice,
                target: targetForDrift,
                spot: spotProxy,
                distance,
                limit: driftLimit,
                plannedReward,
                spotTp,
                which,
                ageMinutes: Math.round(ageMs / 60_000),
              },
            });
            void import("../broker/brokerService.js").then(({ brokerService }) => {
              void brokerService.cancelForSetup(row.id, "entry_drift_invalidated");
            });
            try {
              await deps.publish(channels.setups, {
                kind: "expired",
                source: "llm_agent",
                id: row.id,
                clientSetupId,
                symbol: row.symbol,
                expiredAt: now.toISOString(),
                cancelReason: "entry_drift_invalidated",
              });
            } catch (pubErr) {
              log.warn("reevaluateAtlasSetups: publish drift-cancel failed", {
                symbol: input.symbol,
                setupId: row.id,
                error: (pubErr as Error).message,
              });
            }
            result.expired.push({ setupId: row.id, clientSetupId, kind: "expired" });
            continue;
          }
        }
      }

      if (firedAt) {
        const { isLiveExecutionEnabled } = await import("../broker/liveExecution.js");
        if (isLiveExecutionEnabled()) {
          await deps.patchPayload(row.id, { lastReevalTs: lastSweepTs });
          continue;
        }

        await deps.patchPayload(row.id, {
          triggered: true,
          triggeredAt: firedAt.timestamp,
          triggerCandleTs: firedAt.timestamp,
          triggerRunId: input.runId,
          // Hand-off cursor for outcomeJob: SL/TP scan starts strictly
          // AFTER the trigger candle.
          lastOutcomeCheckTs: firedAt.timestamp,
          lastReevalTs: lastSweepTs,
        });

        // Phase 2.5a — lineage row for re-evaluator-driven trigger fire.
        void appendSetupLineage({
          setupId: row.id,
          eventKind: "triggered",
          runId: input.runId,
          source: "reevaluator",
          payload: {
            symbol: row.symbol,
            clientSetupId,
            trigger: payload.trigger,
            direction,
            triggerCandleTs: firedAt.timestamp,
            triggeredAt: firedAt.timestamp,
          },
        });

        try {
          await deps.publish(channels.setups, {
            kind: "triggered",
            source: "llm_agent",
            id: row.id,
            clientSetupId,
            symbol: row.symbol,
            triggeredAt: firedAt.timestamp,
            triggerCandleTs: firedAt.timestamp,
          });
        } catch (pubErr) {
          log.warn("reevaluateAtlasSetups: publish triggered failed", {
            symbol: input.symbol,
            setupId: row.id,
            error: (pubErr as Error).message,
          });
        }
        result.triggered.push({ setupId: row.id, clientSetupId, kind: "triggered" });
      } else {
        // Did NOT trigger anywhere in the sweep window — advance the
        // checkpoint so the next sweep is incremental.
        await deps.patchPayload(row.id, { lastReevalTs: lastSweepTs });
      }
    } catch (err) {
      log.warn("reevaluateAtlasSetups: row failed", {
        symbol: input.symbol,
        setupId: row.id,
        error: (err as Error).message,
      });
      result.failed.push({ setupId: row.id, error: (err as Error).message });
    }
  }

  return result;
}
