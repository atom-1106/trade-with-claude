/**
 * Atlas v2 Phase 2.5a — Setup lineage append helper.
 *
 * Single entry point used by every code path that touches a setup. Writes
 * one append-only row to `setup_lineage` and:
 *   1. Computes the next monotonic `version` for this setup_id.
 *   2. Closes the previous open row (sets its `valid_to = NOW()`).
 *   3. Optionally publishes the event to the `setup_lineage_events` Redis
 *      stream so the dashboard live view + future Graphiti projector can
 *      react in real time.
 *
 * All steps run inside a single transaction so concurrent writers can't
 * fight over `version`. The transaction takes a row-level advisory lock on
 * `setup_id` (via `SELECT ... FOR UPDATE` on the latest open row) to
 * prevent two appends from racing.
 *
 * The helper is dependency-injected (`_setLineageDeps`) for unit tests so
 * we don't need a live DB. Errors NEVER throw — failures log + return
 * `{ ok: false, error }` so the calling mutation path doesn't roll back
 * just because lineage capture had a problem. The setup's actual row
 * mutation has already succeeded by the time this is called.
 */

import { getPool } from "./timescale.js";
import { publish, channels, getRedis } from "./redis.js";
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";

export type SetupLineageEventKind =
  | "created"
  | "revalidated_unchanged"
  | "updated"
  | "cancelled"
  | "triggered"
  | "expired"
  | "closed"
  | "post_mortem";

export type SetupLineageSource =
  | "llm_agent"        // Envelope-based mutations (applySetupMutations).
  | "llm_agent_tool"   // Direct tool calls (update_setup, cancel_setup).
  | "reevaluator"      // Per-tick trigger re-evaluator (triggered/expired).
  | "outcome_job"      // Phase 2.5b TP/SL detector (closed).
  | "post_mortem_job"  // Phase 2.5b post-mortem worker.
  | "manual";          // Dashboard "cancel" button etc.

/** Closed vocab for setups.status (mirrored in 004_setup_lineage.sql). */
export type SetupStatus =
  | "armed"
  | "triggered_open"
  | "closed"
  | "cancelled"
  | "expired";

/**
 * Status state-machine: an event_kind implies the new `setups.status` value
 * (or `null` for events that don't transition status, e.g. `updated`,
 * `revalidated_unchanged`, `post_mortem`). The append helper applies this
 * within the same transaction so status + lineage stay in lock-step.
 */
export function statusForEventKind(k: SetupLineageEventKind): SetupStatus | null {
  switch (k) {
    case "created":   return "armed";
    case "triggered": return "triggered_open";
    case "cancelled": return "cancelled";
    case "expired":   return "expired";
    case "closed":    return "closed";
    case "updated":
    case "revalidated_unchanged":
    case "post_mortem":
      return null;
  }
}

export interface AppendSetupLineageInput {
  setupId: number;
  eventKind: SetupLineageEventKind;
  /** Free-form payload snapshot + event-specific extras. */
  payload: Record<string, unknown>;
  runId?: string | null;
  source: SetupLineageSource;
  /** Defaults to `new Date()`; injectable for deterministic tests. */
  at?: Date;
}

export interface AppendSetupLineageResult {
  id: number;
  version: number;
}

export interface LineageDeps {
  /** Append a row + close prior row in one transaction. Returns id+version. */
  appendRow: (input: AppendSetupLineageInput & { at: Date }) => Promise<AppendSetupLineageResult>;
  publish: typeof publish;
  /** Best-effort XADD to the Graphiti projector stream. Failures logged.
   *  Optional so legacy unit-test mocks (Phase 2.5a/2.5b) compile without
   *  having to know about the projector. When omitted, no stream write occurs. */
  streamAppend?: (event: GraphitiStreamEvent) => Promise<void>;
}

/** Shape pushed to the Redis stream consumed by graphiti-projector. */
export interface GraphitiStreamEvent {
  kind: "lineage";
  eventKind: SetupLineageEventKind;
  setupId: number;
  version: number;
  lineageId: number;
  runId: string | null;
  source: SetupLineageSource;
  at: string; // ISO
  payload: Record<string, unknown>;
}

let depsOverride: LineageDeps | null = null;

export function _setLineageDeps(d: LineageDeps | null): void {
  depsOverride = d;
}

function realDeps(): LineageDeps {
  return {
    appendRow: async (input) => {
      const pool = getPool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Lock + close any currently-open lineage row for this setup so two
        // concurrent writers can't both compute the same `version`.
        const latest = await client.query(
          `SELECT id, version FROM setup_lineage
            WHERE setup_id = $1 AND valid_to IS NULL
            ORDER BY version DESC
            LIMIT 1
            FOR UPDATE`,
          [input.setupId],
        );
        let nextVersion = 1;
        if (latest.rows.length) {
          const r = latest.rows[0] as { id: number; version: number };
          nextVersion = r.version + 1;
          await client.query(
            "UPDATE setup_lineage SET valid_to = $2 WHERE id = $1",
            [r.id, input.at],
          );
        }
        const ins = await client.query(
          `INSERT INTO setup_lineage
             (setup_id, version, event_kind, at, run_id, source, payload_json, valid_from)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $4)
           RETURNING id, version`,
          [
            input.setupId,
            nextVersion,
            input.eventKind,
            input.at,
            input.runId ?? null,
            input.source,
            JSON.stringify(input.payload),
          ],
        );
        // Mirror the state machine on `setups.status` in the same
        // transaction so a status read can never observe a lineage row
        // without its corresponding status update (or vice versa).
        const newStatus = statusForEventKind(input.eventKind);
        if (newStatus !== null) {
          await client.query(
            "UPDATE setups SET status = $2 WHERE id = $1",
            [input.setupId, newStatus],
          );
        }
        await client.query("COMMIT");
        const row = ins.rows[0] as { id: number; version: number };
        return { id: row.id, version: row.version };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => { /* ignore */ });
        throw err;
      } finally {
        client.release();
      }
    },
    publish,
    streamAppend: async (event) => {
      const cfg = loadConfig();
      if (!cfg.GRAPHITI_ENABLED) return;
      if (event.eventKind === "revalidated_unchanged" && !cfg.GRAPHITI_PROJECT_REVALIDATIONS) {
        return;
      }
      // Capped stream: XADD KEY MAXLEN ~ N * payload <json>. The "~" makes
      // trimming approximate and O(1) — Redis won't block the writer.
      await getRedis().xadd(
        cfg.GRAPHITI_STREAM_KEY,
        "MAXLEN",
        "~",
        String(cfg.GRAPHITI_STREAM_MAXLEN),
        "*",
        "payload",
        JSON.stringify(event),
      );
    },
  };
}

function getDeps(): LineageDeps {
  return depsOverride ?? realDeps();
}

/**
 * Append a single lineage row + publish the event. Never throws.
 *
 * The publish step is best-effort; failures are logged but do NOT roll
 * back the DB write. The DB write IS atomic — if it fails, we return
 * `{ok: false}` and skip publishing entirely.
 */
export async function appendSetupLineage(
  input: AppendSetupLineageInput,
): Promise<{ ok: true; id: number; version: number } | { ok: false; error: string }> {
  const deps = getDeps();
  const at = input.at ?? new Date();
  let written: AppendSetupLineageResult;
  try {
    written = await deps.appendRow({ ...input, at });
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    log.warn("appendSetupLineage: db write failed", {
      setupId: input.setupId,
      eventKind: input.eventKind,
      error: msg,
    });
    return { ok: false, error: msg };
  }
  const event: GraphitiStreamEvent = {
    kind: "lineage",
    eventKind: input.eventKind,
    setupId: input.setupId,
    version: written.version,
    lineageId: written.id,
    runId: input.runId ?? null,
    source: input.source,
    at: at.toISOString(),
    payload: input.payload,
  };
  try {
    await deps.publish(channels.setupLineage, event);
  } catch (pubErr) {
    log.warn("appendSetupLineage: publish failed", {
      setupId: input.setupId,
      eventKind: input.eventKind,
      error: (pubErr as Error).message,
    });
  }
  try {
    if (deps.streamAppend) await deps.streamAppend(event);
  } catch (streamErr) {
    log.warn("appendSetupLineage: stream xadd failed", {
      setupId: input.setupId,
      eventKind: input.eventKind,
      error: (streamErr as Error).message,
    });
  }
  return { ok: true, id: written.id, version: written.version };
}
