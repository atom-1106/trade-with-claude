/**
 * Atlas v2 Phase 2.5b — Outcome detection job.
 *
 * For each `triggered_open` atlas setup on a symbol, evaluate the latest
 * entry-TF candle against TP / SL. On hit:
 *   1. Compute realized R = (exitPrice - entry) / (entry - stop) for longs,
 *      negated for shorts. (R == +TP-distance/risk on TP hit; -1 on SL hit.)
 *   2. UPDATE setups SET outcome, exit_price, exit_ts, realized_r — a small
 *      snapshot for the post-mortem worker to ground itself.
 *   3. appendSetupLineage with eventKind:'closed', source:'outcome_job'.
 *      The lineage helper's status state-machine flips status to 'closed'
 *      in the same transaction, so the watchlist filter sees the change
 *      immediately.
 *
 * "Hit" semantics, per direction:
 *   long  → SL hit if candle.low  <= stop;   TP hit if candle.high >= target
 *   short → SL hit if candle.high >= stop;   TP hit if candle.low  <= target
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
  payload: Record<string, unknown> | null;
}

export interface DetectOutcomesInput {
  symbol: string;
  latestCandle: OHLC;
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
    cols: { outcome: Outcome; exitPrice: number; exitTs: Date; realizedR: number | null },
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
        `SELECT id, symbol, direction, entry, stop, target, payload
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
        payload: (r.payload as Record<string, unknown> | null) ?? null,
      }));
    },
    recordOutcome: async (id, cols) => {
      await getPool().query(
        `UPDATE setups
            SET outcome     = $2,
                exit_price  = $3,
                exit_ts     = $4,
                realized_r  = $5
          WHERE id = $1`,
        [id, cols.outcome, cols.exitPrice, cols.exitTs, cols.realizedR],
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
 */
export function evaluateOutcome(
  row: { direction: "long" | "short" | null; entry: number | null; stop: number | null; target: number | null },
  candle: OHLC,
): EvaluateOutcomeOutput | null {
  const { direction, entry, stop, target } = row;
  if (direction == null || entry == null || stop == null || target == null) return null;

  let hitStop = false;
  let hitTarget = false;
  if (direction === "long") {
    hitStop   = candle.low  <= stop;
    hitTarget = candle.high >= target;
  } else {
    hitStop   = candle.high >= stop;
    hitTarget = candle.low  <= target;
  }
  if (!hitStop && !hitTarget) return null;

  const risk = Math.abs(entry - stop);
  if (risk === 0) {
    // Degenerate setup; record as invalidated so the post-mortem catches it.
    return { outcome: "invalidated", exitPrice: entry, realizedR: null };
  }

  if (hitStop && hitTarget) {
    return { outcome: "invalidated", exitPrice: entry, realizedR: null };
  }
  if (hitStop) {
    return { outcome: "sl_hit", exitPrice: stop, realizedR: -1 };
  }
  // hitTarget
  const reward = Math.abs(target - entry);
  return { outcome: "tp_hit", exitPrice: target, realizedR: reward / risk };
}

// ── Public entry ───────────────────────────────────────────────────────

export async function detectOutcomes(
  input: DetectOutcomesInput,
): Promise<DetectOutcomesResult> {
  const deps = getDeps();
  const now = input.now ?? new Date();
  const result: DetectOutcomesResult = { scanned: 0, closed: [], failed: [] };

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
      const out = evaluateOutcome(row, input.latestCandle);
      if (!out) continue;

      await deps.recordOutcome(row.id, {
        outcome: out.outcome,
        exitPrice: out.exitPrice,
        exitTs: now,
        realizedR: out.realizedR,
      });

      // Lineage append flips status → 'closed' inside the same DB
      // transaction (statusForEventKind('closed') === 'closed').
      void appendSetupLineage({
        setupId: row.id,
        eventKind: "closed",
        runId: input.runId,
        source: "outcome_job",
        at: now,
        payload: {
          symbol: row.symbol,
          outcome: out.outcome,
          exitPrice: out.exitPrice,
          exitTs: now.toISOString(),
          realizedR: out.realizedR,
          candleTs: input.latestCandle.timestamp,
          entry: row.entry,
          stop: row.stop,
          target: row.target,
          direction: row.direction,
        },
      });

      result.closed.push({
        setupId: row.id,
        outcome: out.outcome,
        exitPrice: out.exitPrice,
        realizedR: out.realizedR,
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
