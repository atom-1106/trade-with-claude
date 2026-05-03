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
import { insertSetup } from "../db/queries.js";
import { publish, channels } from "../db/redis.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { log } from "../utils/log.js";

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
  const { symbol, analysisId, runId, envelope, minStopDistance } = input;
  const persisted: PersistedArmedSetup[] = [];
  const failed: Array<{ clientSetupId: string; error: string }> = [];
  const deps = getDeps();

  for (const armed of envelope.armedSetups) {
    // Noise-stop guardrail (Improvement Backlog: stop_too_tight ×8).
    // Reject before insertSetup so bad rows never reach broker / dashboard.
    if (
      typeof minStopDistance === "number" &&
      Number.isFinite(minStopDistance) &&
      minStopDistance > 0
    ) {
      const gap = Math.abs(armed.entry - armed.stopLoss);
      if (gap < minStopDistance) {
        const msg = `stop_too_tight: gap=${gap.toFixed(5)} < minStopDistance=${minStopDistance.toFixed(5)} (entry=${armed.entry}, stop=${armed.stopLoss})`;
        log.warn("persistArmedSetups: rejected by noise-stop guardrail", {
          symbol,
          clientSetupId: armed.clientSetupId,
          gap,
          minStopDistance,
          entry: armed.entry,
          stopLoss: armed.stopLoss,
        });
        failed.push({ clientSetupId: armed.clientSetupId, error: msg });
        continue;
      }
    }
    try {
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
          // Snapshot a tiny slice of envelope-level context for forensic use.
          analysis: envelope.analysis,
          uncertaintyFlags: envelope.uncertaintyFlags,
        },
      });
      persisted.push({ clientSetupId: armed.clientSetupId, setupId });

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
        },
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
    }
  }

  return { persisted, failed };
}
