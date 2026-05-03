/**
 * monitor_runs CRUD — start/end a layer run, attach summary.
 */
import { getCriticPool } from "./db.js";

export type RunLayer = "A" | "B" | "C" | "enricher";
export type RunStatus = "running" | "ok" | "failed" | "partial";

export async function startRun(layer: RunLayer): Promise<number> {
  const { rows } = await getCriticPool().query<{ run_id: string }>(
    `INSERT INTO monitor_runs (layer, status) VALUES ($1, 'running') RETURNING run_id`,
    [layer]
  );
  return Number(rows[0].run_id);
}

export async function endRun(
  runId: number,
  status: RunStatus,
  summary: Record<string, unknown> = {},
  error?: string
): Promise<void> {
  await getCriticPool().query(
    `UPDATE monitor_runs
        SET ended_at = NOW(),
            status   = $2,
            summary  = $3::jsonb,
            error    = $4
      WHERE run_id = $1`,
    [runId, status, JSON.stringify(summary), error ?? null]
  );
}
