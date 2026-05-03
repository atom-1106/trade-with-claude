/**
 * Apply atlas.v2 envelope.setupMutations[] to existing rows in `setups`
 * (Phase 1.5 item 14).
 *
 * Each mutation targets a setup by `clientSetupId` (preferred) or by raw
 * numeric `id`. Targeting strategy:
 *   1. If `targetId` parses as a positive integer → match `setups.id`.
 *   2. Otherwise → match `payload->>'clientSetupId' = $1`, newest first.
 *      Only atlas-tagged setups (`payload->>'atlas' = 'true'`) are eligible
 *      so the LLM cannot mutate deterministic-pipeline rows.
 *
 * Two actions:
 *   - "cancel": payload merged with {cancelled:true, cancelReason, cancelledAt,
 *     lastMutation}; columns are not touched. Tag is preserved so analytics
 *     can compute survival rates.
 *   - "update": optional patch fields (stopLoss / takeProfit / expiresAt /
 *     trigger) overlaid; columns `stop` / `target` updated when the patch
 *     supplies them. payload tracks the patch under `lastMutation`.
 *
 * Per-mutation try/catch: a bad row never blocks the rest of the batch.
 * Each successful mutation is published to `channels.setups` as
 * `{kind:"mutated", action, ...}` for the dashboard.
 */

import type { AgentEnvelope, SetupMutation } from "../agent/contracts/agentEnvelope.js";
import { getPool } from "../db/timescale.js";
import { publish, channels } from "../db/redis.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { log } from "../utils/log.js";

export interface ApplySetupMutationsInput {
  symbol: string;
  analysisId: number;
  runId: string;
  envelope: AgentEnvelope;
}

export interface AppliedMutation {
  targetId: string;
  setupId: number;
  action: "update" | "cancel";
}

export interface ApplySetupMutationsResult {
  applied: AppliedMutation[];
  notFound: Array<{ targetId: string; reason: string }>;
  failed: Array<{ targetId: string; error: string }>;
}

// ── DB primitives (test seam) ─────────────────────────────────────────

interface RawSetupRow {
  id: number;
  symbol: string;
  payload: Record<string, unknown> | null;
}

export interface MutationDeps {
  /** Look up a setup by numeric id; null if not found. */
  findById: (id: number) => Promise<RawSetupRow | null>;
  /** Find the newest atlas-tagged setup matching a clientSetupId; null if none. */
  findByClientSetupId: (clientSetupId: string) => Promise<RawSetupRow | null>;
  /** Apply column + payload patch atomically. Returns the new id (== input). */
  updateSetup: (
    id: number,
    cols: { stop?: number; target?: number },
    payloadPatch: Record<string, unknown>,
  ) => Promise<void>;
  publish: typeof publish;
}

let depsOverride: MutationDeps | null = null;
export function _setMutationDeps(d: MutationDeps | null): void {
  depsOverride = d;
}

function realDeps(): MutationDeps {
  return {
    findById: async (id) => {
      const { rows } = await getPool().query(
        "SELECT id, symbol, payload FROM setups WHERE id=$1 LIMIT 1",
        [id],
      );
      if (!rows.length) return null;
      const r = rows[0] as Record<string, unknown>;
      return {
        id: r.id as number,
        symbol: r.symbol as string,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
      };
    },
    findByClientSetupId: async (clientSetupId) => {
      const { rows } = await getPool().query(
        `SELECT id, symbol, payload
           FROM setups
          WHERE payload->>'clientSetupId' = $1
            AND payload->>'atlas' = 'true'
          ORDER BY ts DESC
          LIMIT 1`,
        [clientSetupId],
      );
      if (!rows.length) return null;
      const r = rows[0] as Record<string, unknown>;
      return {
        id: r.id as number,
        symbol: r.symbol as string,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
      };
    },
    updateSetup: async (id, cols, payloadPatch) => {
      // Use COALESCE to preserve unspecified columns; payload is merged
      // server-side via jsonb concat operator (`||`).
      await getPool().query(
        `UPDATE setups
            SET stop    = COALESCE($2::double precision, stop),
                target  = COALESCE($3::double precision, target),
                payload = COALESCE(payload, '{}'::jsonb) || $4::jsonb
          WHERE id = $1`,
        [
          id,
          cols.stop ?? null,
          cols.target ?? null,
          JSON.stringify(payloadPatch),
        ],
      );
    },
    publish,
  };
}

function getDeps(): MutationDeps {
  return depsOverride ?? realDeps();
}

// ── Public entry ──────────────────────────────────────────────────────

export async function applySetupMutations(
  input: ApplySetupMutationsInput,
): Promise<ApplySetupMutationsResult> {
  const { symbol, analysisId, runId, envelope } = input;
  const applied: AppliedMutation[] = [];
  const notFound: Array<{ targetId: string; reason: string }> = [];
  const failed: Array<{ targetId: string; error: string }> = [];
  const deps = getDeps();
  const now = new Date().toISOString();

  for (const m of envelope.setupMutations) {
    try {
      const row = await resolveTarget(m.targetId, deps);
      if (!row) {
        notFound.push({ targetId: m.targetId, reason: "no matching setup" });
        continue;
      }
      // Belt-and-braces: don't let the LLM mutate a setup belonging to a
      // different symbol than the tick it's running for.
      if (row.symbol !== symbol) {
        notFound.push({
          targetId: m.targetId,
          reason: `symbol mismatch: row=${row.symbol} tick=${symbol}`,
        });
        continue;
      }

      const cols: { stop?: number; target?: number } = {};
      const payloadPatch: Record<string, unknown> = {
        lastMutation: {
          action: m.action,
          reason: m.reason,
          appliedAt: now,
          analysisId,
          runId,
          patch: m.patch ?? null,
        },
      };

      if (m.action === "cancel") {
        payloadPatch.cancelled = true;
        payloadPatch.cancelReason = m.reason;
        payloadPatch.cancelledAt = now;
      } else {
        // action === "update"
        if (m.patch?.stopLoss !== undefined) {
          cols.stop = m.patch.stopLoss;
          payloadPatch.stopLoss = m.patch.stopLoss;
        }
        if (m.patch?.takeProfit !== undefined) {
          cols.target = m.patch.takeProfit;
          payloadPatch.takeProfit = m.patch.takeProfit;
        }
        if (m.patch?.expiresAt !== undefined) {
          payloadPatch.expiresAt = m.patch.expiresAt;
        }
        if (m.patch?.trigger !== undefined) {
          payloadPatch.trigger = m.patch.trigger;
        }
      }

      await deps.updateSetup(row.id, cols, payloadPatch);
      applied.push({ targetId: m.targetId, setupId: row.id, action: m.action });

      // Phase 2.5a — lineage row for this mutation. Helper never throws.
      void appendSetupLineage({
        setupId: row.id,
        eventKind: m.action === "cancel" ? "cancelled" : "updated",
        runId,
        source: "llm_agent",
        payload: {
          symbol: row.symbol,
          targetId: m.targetId,
          action: m.action,
          reason: m.reason,
          patch: m.patch ?? null,
          analysisId,
          appliedAt: now,
        },
      });

      try {
        await deps.publish(channels.setups, {
          kind: "mutated",
          source: "llm_agent",
          action: m.action,
          id: row.id,
          symbol: row.symbol,
          targetId: m.targetId,
          reason: m.reason,
          patch: m.patch ?? null,
          analysisId,
          runId,
        });
      } catch (pubErr) {
        log.warn("applySetupMutations: publish failed", {
          symbol,
          targetId: m.targetId,
          error: (pubErr as Error).message,
        });
      }
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      failed.push({ targetId: m.targetId, error: msg });
      log.warn("applySetupMutations: update failed", {
        symbol,
        targetId: m.targetId,
        error: msg,
      });
    }
  }

  return { applied, notFound, failed };
}

async function resolveTarget(
  targetId: string,
  deps: MutationDeps,
): Promise<RawSetupRow | null> {
  // Numeric id path — only when the whole string parses as a positive int.
  if (/^\d+$/.test(targetId)) {
    const n = Number(targetId);
    if (Number.isSafeInteger(n) && n > 0) {
      const byId = await deps.findById(n);
      if (byId) return byId;
      // Fall through to clientSetupId in case the LLM stringified an id
      // that happens to look numeric but is actually a client tag.
    }
  }
  return deps.findByClientSetupId(targetId);
}

/** Re-export for callers needing the raw row type (e.g. dashboards). */
export type { RawSetupRow };

/** Re-export so call sites can typecheck mutation shapes. */
export type { SetupMutation };
