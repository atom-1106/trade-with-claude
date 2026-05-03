/**
 * Atlas v2 Phase 2.5a item 11 — `revalidated_unchanged` emitter.
 *
 * After the agent finishes a tick, walk the pre-tick active watchlist and
 * emit one `revalidated_unchanged` lineage row for each setup that the
 * agent + reevaluator + tools did NOT touch this run. This way "the agent
 * looked but did nothing" is recorded explicitly — absence of action is
 * data too.
 *
 * "Touched" is defined as: any lineage row exists for `(setup_id, run_id)`.
 * That captures envelope mutations (applySetupMutations), reevaluator
 * transitions (triggered/expired), and lineage emitted at create time
 * (persistArmedSetups). New setups armed
 * THIS tick won't appear in the pre-tick watchlist so they're naturally
 * excluded.
 *
 * Errors NEVER throw — failures log + return without raising. The caller
 * (tick.ts) treats this as best-effort context capture.
 */

import { getPool } from "../db/timescale.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { log } from "../utils/log.js";

export interface EmitRevalidatedUnchangedInput {
  symbol: string;
  runId: string;
  /** Pre-tick watchlist setup ids (status armed/triggered_open). */
  watchlistIds: number[];
  /** Optional thinking-delta or summary for payload provenance. */
  thinkingDelta?: string | null;
  /** Defaults to `new Date()`. Injectable for deterministic tests. */
  at?: Date;
}

export interface EmitRevalidatedUnchangedResult {
  emitted: number[];
  skipped: number[]; // ids that already had a lineage row this run
}

/** Test seam: swap the "which ids were touched this run?" query. */
export interface RevalidatedUnchangedDeps {
  findTouchedIds: (runId: string, candidateIds: number[]) => Promise<Set<number>>;
}

function realDeps(): RevalidatedUnchangedDeps {
  return {
    findTouchedIds: async (runId, ids) => {
      if (ids.length === 0) return new Set();
      const { rows } = await getPool().query(
        `SELECT DISTINCT setup_id FROM setup_lineage
          WHERE run_id = $1 AND setup_id = ANY($2::bigint[])`,
        [runId, ids],
      );
      return new Set(rows.map((r: Record<string, unknown>) => r.setup_id as number));
    },
  };
}

let depsOverride: RevalidatedUnchangedDeps | null = null;
export function _setRevalidatedUnchangedDeps(d: RevalidatedUnchangedDeps | null): void {
  depsOverride = d;
}
function getDeps(): RevalidatedUnchangedDeps {
  return depsOverride ?? realDeps();
}

export async function emitRevalidatedUnchanged(
  input: EmitRevalidatedUnchangedInput,
): Promise<EmitRevalidatedUnchangedResult> {
  const { symbol, runId, watchlistIds, thinkingDelta = null } = input;
  const at = input.at ?? new Date();
  const result: EmitRevalidatedUnchangedResult = { emitted: [], skipped: [] };

  if (watchlistIds.length === 0) return result;

  let touched: Set<number>;
  try {
    touched = await getDeps().findTouchedIds(runId, watchlistIds);
  } catch (err) {
    log.warn("emitRevalidatedUnchanged: findTouchedIds failed", {
      symbol,
      runId,
      error: (err as Error).message,
    });
    return result;
  }

  for (const id of watchlistIds) {
    if (touched.has(id)) {
      result.skipped.push(id);
      continue;
    }
    // Fire-and-forget — appendSetupLineage never throws and logs its own
    // failures internally.
    void appendSetupLineage({
      setupId: id,
      eventKind: "revalidated_unchanged",
      runId,
      source: "llm_agent",
      at,
      payload: {
        symbol,
        checkedAt: at.toISOString(),
        thinkingDelta,
      },
    });
    result.emitted.push(id);
  }

  return result;
}
