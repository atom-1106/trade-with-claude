#!/usr/bin/env node
/**
 * Main dashboard entrypoint.
 *
 *   - loads .env, runs migrations
 *   - imports legacy `.config-overlay.json` into `app_config` (one-shot)
 *   - starts the DB-backed config watcher (Redis pubsub + 5s safety net)
 *   - boots the dashboard shell HTTP server (default port 9103, override
 *     via DASHBOARD_PORT) wired to the worker operator + critic triage URLs
 *
 * Reachable URLs after boot:
 *   GET  /                   → main dashboard shell (Configuration tab,
 *                               Audit Log, Watchlist, Reviews, etc.)
 *   GET  /api/config/all     → resolved snapshot for the form
 *   POST /api/config/update  → write to `app_config` + audit
 *   GET  /api/config/audit   → recent entries from `app_config_audit`
 *
 * Defaults assume the worker is on :9102 and the critic on :9101 (their
 * triage UIs); override with DASHBOARD_OPERATOR_URL / DASHBOARD_CRITIC_URL.
 */
try { (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env"); } catch { /* .env optional */ }

import {
  startConfigWatcher,
  bootstrapImportFromFile,
  refreshOverlay,
} from "../config/dbStore.js";
import { runMigrations, closePool } from "../db/timescale.js";
import { closeRedis } from "../db/redis.js";
import { startMainDashboard, stopMainDashboard } from "./server.js";
import { log } from "../utils/log.js";

const DEFAULT_PORT = 9103;

async function main(): Promise<void> {
  const port = Number.parseInt(process.env.DASHBOARD_PORT || `${DEFAULT_PORT}`, 10) || DEFAULT_PORT;
  const operatorUrl = process.env.DASHBOARD_OPERATOR_URL || "http://localhost:9102";
  const criticUrl = process.env.DASHBOARD_CRITIC_URL || "http://localhost:9101";

  log.info("dashboard boot", { port, operatorUrl, criticUrl });

  await runMigrations();
  try {
    const r = await bootstrapImportFromFile();
    if (r.imported > 0) {
      log.info("app_config bootstrap import done", { imported: r.imported, from: r.from });
    }
    await refreshOverlay();
    startConfigWatcher();
  } catch (err) {
    log.warn("app_config hydrate failed (continuing)", { msg: (err as Error).message });
  }

  const { url } = await startMainDashboard({
    port,
    operatorUrl,
    criticUrl,
    supervisorCwd: process.cwd(),
  });
  log.info("dashboard shell listening", { url });

  const shutdown = async (sig: string) => {
    log.info("dashboard shutdown", { signal: sig });
    try { await stopMainDashboard(); } catch (e) { log.warn("stopMainDashboard failed", { msg: (e as Error).message }); }
    try { await closeRedis(); } catch { /* ignore */ }
    try { await closePool(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
}

main().catch((err) => {
  log.error("dashboard fatal", { msg: (err as Error).message });
  process.exit(1);
});
