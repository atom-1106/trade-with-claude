/**
 * critic_settings — UI-configurable runtime knobs (LLM cap, snooze defaults …)
 *
 * Hot-reloaded by enricher + UI. Reads are uncached so a setting change
 * via UI takes effect on the next call.
 */
import { getCriticPool } from "./db.js";

export async function getSetting<T = unknown>(key: string): Promise<T | null> {
  const { rows } = await getCriticPool().query<{ value: T }>(
    `SELECT value FROM critic_settings WHERE key = $1`,
    [key]
  );
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: unknown, updatedBy?: string): Promise<void> {
  await getCriticPool().query(
    `INSERT INTO critic_settings (key, value, updated_by)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value,
             updated_at = NOW(),
             updated_by = EXCLUDED.updated_by`,
    [key, JSON.stringify(value), updatedBy ?? null]
  );
}

export async function listSettings(): Promise<Array<{ key: string; value: unknown; updated_at: Date }>> {
  const { rows } = await getCriticPool().query(
    `SELECT key, value, updated_at FROM critic_settings ORDER BY key`
  );
  return rows;
}
