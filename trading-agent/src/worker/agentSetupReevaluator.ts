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
 * "Active" = `payload.atlas === true` AND none of `payload.cancelled`,
 * `payload.triggered`, `payload.expired` are truthy. Symbol-scoped query.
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
        `SELECT id, symbol, ts, payload
           FROM setups
          WHERE symbol = $1
            AND payload->>'atlas' = 'true'
            AND COALESCE(payload->>'cancelled','') <> 'true'
            AND COALESCE(payload->>'triggered','') <> 'true'
            AND COALESCE(payload->>'expired','')   <> 'true'
          ORDER BY ts DESC
          LIMIT 200`,
        [symbol],
      );
      return rows.map((r: Record<string, unknown>) => ({
        id: r.id as number,
        symbol: r.symbol as string,
        ts: (r.ts as string | Date | null) ?? null,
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

// ── Trigger evaluation ────────────────────────────────────────────────

interface TriggerSpec {
  type: "price_touch" | "price_break" | "close_above" | "close_below";
  level: number;
  epsilon?: number;
}

function isTriggerSpec(v: unknown): v is TriggerSpec {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o.type !== "string") return false;
  if (typeof o.level !== "number" || !Number.isFinite(o.level)) return false;
  return o.type === "price_touch" || o.type === "price_break"
      || o.type === "close_above" || o.type === "close_below";
}

/** Direction-agnostic check: does the candle satisfy the trigger? */
export function evaluateTrigger(trigger: TriggerSpec, candle: OHLC, direction: "long" | "short" | null): boolean {
  const { type, level } = trigger;
  const eps = trigger.epsilon && trigger.epsilon > 0 ? trigger.epsilon : 0;

  switch (type) {
    case "price_touch":
      // Candle range straddles the level (wick counts).
      return candle.low <= level && candle.high >= level;

    case "price_break": {
      // For longs we want a break ABOVE level+eps; for shorts BELOW level-eps.
      // If direction is unknown, accept either side that exceeds the cushion.
      if (direction === "long")  return candle.high >= level + eps;
      if (direction === "short") return candle.low  <= level - eps;
      return candle.high >= level + eps || candle.low <= level - eps;
    }

    case "close_above":
      return candle.close > level;

    case "close_below":
      return candle.close < level;
  }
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
          await deps.patchPayload(row.id, {
            expired: true,
            expiredAt: now.toISOString(),
            expiredRunId: input.runId,
            lastReevalTs: lastSweepTs,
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
            },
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

      // Trigger evaluation — sequential walk; FIRST candle in the sweep
      // window that satisfies the trigger wins. This closes the gap where
      // a wick between ticks would be missed forever by the old single-
      // candle path.
      if (!isTriggerSpec(payload.trigger)) {
        // Even with no trigger spec we still advance the checkpoint so we
        // don't keep re-scanning the same window.
        await deps.patchPayload(row.id, { lastReevalTs: lastSweepTs });
        continue;
      }
      const direction = payload.direction === "long" || payload.direction === "short"
        ? payload.direction
        : null;

      let firedAt: OHLC | null = null;
      for (const c of candidates) {
        if (evaluateTrigger(payload.trigger, c, direction)) {
          firedAt = c;
          break;
        }
      }

      if (firedAt) {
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
