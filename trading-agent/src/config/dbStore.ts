/**
 * DB-backed config overlay store.
 *
 * The legacy `.config-overlay.json` is replaced by the `app_config` table
 * (see migration 008_app_config.sql). This module provides:
 *
 *   - `readAllOverlay()`            async — full snapshot from DB
 *   - `getOverlaySync()`            sync  — last hydrated snapshot (or {} if not yet)
 *   - `writeOverlay(key, value, actor)`  async — UPSERT + audit + Redis publish
 *   - `deleteOverlay(key, actor)`        async — DELETE + audit + Redis publish
 *   - `startConfigWatcher()`        starts periodic refresh + Redis subscriber
 *   - `bootstrapImportFromFile()`   one-shot migration of `.config-overlay.json`
 *
 * `loadConfig()` (src/config/env.ts) calls `getOverlaySync()` so it stays
 * synchronous. The watcher refreshes the snapshot every REFRESH_MS and
 * also on every `config_changed` Redis pubsub message, so dashboard edits
 * propagate within a tick across worker + critic + dashboard processes.
 *
 * Bootstrap secrets (TIMESCALE_URL, REDIS_URL) MUST stay in `.env` because
 * we need them to open the DB pool BEFORE this store can read anything.
 * Any other field can live in the DB.
 */

import { existsSync, readFileSync, renameSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { getPool } from "../db/timescale.js";
import { getRedis } from "../db/redis.js";
import { log } from "../utils/log.js";

/** Redis pubsub channel — every write publishes here so peers refresh. */
export const CONFIG_CHANGED_CHANNEL = "app_config_changed";

/** How often the watcher polls the DB as a safety net (in case a pubsub
 *  message is dropped). 5s matches the worker's tick cadence floor. */
const REFRESH_MS = 5_000;

/** Keys we never store in the DB — they're needed to OPEN the DB pool. */
const BOOTSTRAP_ONLY = new Set<string>([
  "TIMESCALE_URL",
  "REDIS_URL",
  "NODE_ENV",
]);

let snapshot: Record<string, string> = {};
let snapshotAt = 0;
let watcherStarted = false;
let refreshTimer: NodeJS.Timeout | null = null;
/** Promise of the in-flight refresh, to deduplicate concurrent calls. */
let inflight: Promise<void> | null = null;

export function isBootstrapKey(key: string): boolean {
  return BOOTSTRAP_ONLY.has(key);
}

/** Synchronous read of the most recently hydrated snapshot. Returns `{}`
 *  before the first hydration completes — that's fine, env.ts will fall
 *  back to process.env in that window. */
export function getOverlaySync(): Record<string, string> {
  return snapshot;
}

export function getOverlayAge(): number {
  return snapshotAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - snapshotAt;
}

/** Force a refresh now. Used by the dashboard right after a write so the
 *  same process sees its own change immediately. */
export async function refreshOverlay(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const next = await readAllOverlay();
      snapshot = next;
      snapshotAt = Date.now();
    } catch (err) {
      log.warn("dbConfigStore: refresh failed", { msg: (err as Error).message });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function readAllOverlay(): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ key: string; value: string }>(
    "SELECT key, value FROM app_config",
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export interface AuditEntry {
  id: number;
  key: string;
  oldValue: string | null;
  newValue: string | null;
  actor: string;
  changeKind: "create" | "update" | "delete";
  ts: string; // ISO
}

/** Read the audit log, newest first. Optionally filter by key. */
export async function readAuditLog(opts: { key?: string; limit?: number } = {}): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 100)), 500);
  const params: unknown[] = [];
  let where = "";
  if (opts.key) {
    params.push(opts.key);
    where = `WHERE key = $${params.length}`;
  }
  params.push(limit);
  const { rows } = await getPool().query<{
    id: string; key: string; old_value: string | null; new_value: string | null;
    actor: string; change_kind: "create" | "update" | "delete"; ts: Date;
  }>(
    `SELECT id, key, old_value, new_value, actor, change_kind, ts
       FROM app_config_audit
       ${where}
       ORDER BY id DESC
       LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    key: r.key,
    oldValue: r.old_value,
    newValue: r.new_value,
    actor: r.actor,
    changeKind: r.change_kind,
    ts: r.ts.toISOString(),
  }));
}

/** UPSERT a single key. `actor` is recorded in the audit log (e.g.
 *  "dashboard", "bootstrap-import", "cli", "test"). */
export async function writeOverlay(
  key: string,
  value: string,
  actor: string,
): Promise<void> {
  if (isBootstrapKey(key)) {
    throw new Error(
      `${key} is a bootstrap-only key and must remain in .env (it's needed before the DB pool can be opened).`,
    );
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prev = await client.query<{ value: string }>(
      "SELECT value FROM app_config WHERE key = $1 FOR UPDATE",
      [key],
    );
    const oldValue = prev.rowCount ? prev.rows[0].value : null;
    if (oldValue === value) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `INSERT INTO app_config (key, value, updated_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
      [key, value, actor],
    );
    await client.query(
      `INSERT INTO app_config_audit (key, old_value, new_value, actor, change_kind)
       VALUES ($1, $2, $3, $4, $5)`,
      [key, oldValue, value, actor, oldValue === null ? "create" : "update"],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await publishChange(key);
  await refreshOverlay();
}

/** DELETE a single key (revert to env/default). */
export async function deleteOverlay(key: string, actor: string): Promise<void> {
  if (isBootstrapKey(key)) {
    throw new Error(`${key} is a bootstrap-only key and cannot be deleted from the DB.`);
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prev = await client.query<{ value: string }>(
      "SELECT value FROM app_config WHERE key = $1 FOR UPDATE",
      [key],
    );
    if (prev.rowCount === 0) {
      await client.query("ROLLBACK");
      return;
    }
    const oldValue = prev.rows[0].value;
    await client.query("DELETE FROM app_config WHERE key = $1", [key]);
    await client.query(
      `INSERT INTO app_config_audit (key, old_value, new_value, actor, change_kind)
       VALUES ($1, $2, NULL, $3, 'delete')`,
      [key, oldValue, actor],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await publishChange(key);
  await refreshOverlay();
}

async function publishChange(key: string): Promise<void> {
  try {
    await getRedis().publish(CONFIG_CHANGED_CHANNEL, JSON.stringify({ key, ts: Date.now() }));
  } catch (err) {
    log.warn("dbConfigStore: publish failed", { msg: (err as Error).message });
  }
}

/** Background refresher + Redis subscriber. Idempotent; safe to call from
 *  every entrypoint (worker, critic, dashboard). */
export function startConfigWatcher(): void {
  if (watcherStarted) return;
  watcherStarted = true;

  // Initial hydration. Don't await — callers that want the value before
  // the first hydration should await `refreshOverlay()` themselves.
  void refreshOverlay();

  // Periodic safety-net refresh.
  refreshTimer = setInterval(() => { void refreshOverlay(); }, REFRESH_MS);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();

  // Redis pubsub for instant cross-process invalidation.
  try {
    const sub = getRedis().duplicate();
    sub.subscribe(CONFIG_CHANGED_CHANNEL).catch((e) =>
      log.warn("dbConfigStore: subscribe failed", { msg: (e as Error).message }),
    );
    sub.on("message", (_ch: string, _msg: string) => { void refreshOverlay(); });
    sub.on("error", (e: Error) =>
      log.warn("dbConfigStore: subscriber error", { msg: e.message }),
    );
  } catch (err) {
    log.warn("dbConfigStore: subscriber init failed", { msg: (err as Error).message });
  }
}

export async function stopConfigWatcher(): Promise<void> {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  watcherStarted = false;
}

/** Test-only — reset the in-memory snapshot. */
export function _resetOverlay(): void {
  snapshot = {};
  snapshotAt = 0;
}

/** One-shot bootstrap migration: if `.config-overlay.json` exists at the
 *  process cwd AND the `app_config` table is empty, import every key into
 *  the DB and rename the file with a `.imported-<ts>` suffix. Idempotent —
 *  subsequent boots are no-ops because the file no longer exists. */
export async function bootstrapImportFromFile(): Promise<{ imported: number; from?: string }> {
  const overlayPath = resolvePath(process.cwd(), ".config-overlay.json");
  if (!existsSync(overlayPath)) return { imported: 0 };

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(overlayPath, "utf8"));
  } catch (err) {
    log.warn("dbConfigStore: legacy overlay parse failed; leaving file untouched", {
      msg: (err as Error).message,
    });
    return { imported: 0 };
  }
  if (!raw || typeof raw !== "object") return { imported: 0 };

  const entries = Object.entries(raw)
    .filter(([k, v]) => typeof v === "string" && (v as string).length > 0 && !isBootstrapKey(k))
    .map(([k, v]) => [k, v as string] as const);

  if (entries.length === 0) {
    // Nothing to import — still rename so we don't keep checking.
    const renamed = `${overlayPath}.imported-${Date.now()}`;
    try { renameSync(overlayPath, renamed); } catch { /* ignore */ }
    return { imported: 0 };
  }

  let imported = 0;
  for (const [k, v] of entries) {
    try {
      await writeOverlay(k, v, "bootstrap-import");
      imported += 1;
    } catch (err) {
      log.warn("dbConfigStore: bootstrap import failed for key", {
        key: k,
        msg: (err as Error).message,
      });
    }
  }

  const renamed = `${overlayPath}.imported-${Date.now()}`;
  try {
    renameSync(overlayPath, renamed);
    log.info("dbConfigStore: imported legacy overlay", { count: imported, renamed });
    return { imported, from: renamed };
  } catch (err) {
    log.warn("dbConfigStore: rename of legacy overlay failed", {
      msg: (err as Error).message,
    });
    return { imported };
  }
}
