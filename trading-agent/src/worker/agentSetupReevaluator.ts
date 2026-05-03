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
  /** The freshest entry-TF candle. */
  latestCandle: OHLC;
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
        `SELECT id, symbol, payload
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

      // Trigger evaluation.
      if (!isTriggerSpec(payload.trigger)) continue;
      const direction = payload.direction === "long" || payload.direction === "short"
        ? payload.direction
        : null;

      if (evaluateTrigger(payload.trigger, input.latestCandle, direction)) {
        await deps.patchPayload(row.id, {
          triggered: true,
          triggeredAt: now.toISOString(),
          triggerCandleTs: input.latestCandle.timestamp,
          triggerRunId: input.runId,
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
            triggerCandleTs: input.latestCandle.timestamp,
            triggeredAt: now.toISOString(),
          },
        });

        try {
          await deps.publish(channels.setups, {
            kind: "triggered",
            source: "llm_agent",
            id: row.id,
            clientSetupId,
            symbol: row.symbol,
            triggeredAt: now.toISOString(),
            triggerCandleTs: input.latestCandle.timestamp,
          });
        } catch (pubErr) {
          log.warn("reevaluateAtlasSetups: publish triggered failed", {
            symbol: input.symbol,
            setupId: row.id,
            error: (pubErr as Error).message,
          });
        }
        result.triggered.push({ setupId: row.id, clientSetupId, kind: "triggered" });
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
