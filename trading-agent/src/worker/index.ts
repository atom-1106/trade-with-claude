#!/usr/bin/env node
/**
 * Worker entrypoint:
 *  - load + validate config
 *  - run migrations
 *  - optional gap-fill backfill
 *  - start scheduler + notifier
 *  - graceful shutdown on SIGTERM/SIGINT
 */
// Load `.env` from the trading-agent root if present (Node ≥20.6 built-in;
// no-op if the file does not exist, so production deployments that rely on
// real env vars are unaffected).
try { (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env"); } catch { /* .env is optional */ }
import { loadConfig } from "../config/env.js";
import {
  startConfigWatcher,
  bootstrapImportFromFile,
  refreshOverlay,
} from "../config/dbStore.js";
import { resolveBrokerSymbol } from "../broker/symbolAlias.js";
import { runMigrations, closePool } from "../db/timescale.js";
import { closeRedis } from "../db/redis.js";
import { backfillSymbol, parseBackfillDaysByTf } from "../ingest/backfill.js";
import * as keyPool from "../ingest/twelvedataKeyPool.js";
import { resolveSyncTimeframes } from "../workflow/htfContext.js";
import { start as startScheduler, stop as stopScheduler } from "./scheduler.js";
import { startNotifier } from "./notifier.js";
import { startOperatorServer, stopOperatorServer } from "./operator/server.js";
import { createRealWorkerControl } from "./operator/control.js";
import { startLifecycleSweeper, stopLifecycleSweeper } from "./lifecycleSweeper.js";
import { startBrokerReconciler, stopBrokerReconciler } from "../broker/brokerReconciler.js";
import {
  auditDriftCandleCoverage,
  driftTimeframesForBackfill,
} from "../broker/brokerSymbolConfig.js";
import { warmupCache } from "../agent/claudeCodeRunner.js";
import { log } from "../utils/log.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  log.info("worker boot", { profile: cfg.PROFILE, symbols: cfg.symbolList.length });

  await runMigrations();
  // Hydrate the DB-backed config snapshot BEFORE anything that reads
  // `loadConfig()` per-tick so the very first tick sees overlay values.
  // Also runs the one-shot import of `.config-overlay.json` if present.
  try {
    const r = await bootstrapImportFromFile();
    if (r.imported > 0) {
      log.info("app_config bootstrap import done", { imported: r.imported, from: r.from });
    }
    await refreshOverlay();
    startConfigWatcher();
  } catch (err) {
    log.warn("app_config hydrate failed (continuing on env-only)", {
      msg: (err as Error).message,
    });
  }
  await keyPool.init();

  // Gap-fill backfill on every start (idempotent — does nothing if current).
  // Always sync the full standard set of timeframes so profile switches don't
  // require re-backfilling.
  const tfs = [...new Set([
    ...resolveSyncTimeframes(cfg.PROFILE),
    ...driftTimeframesForBackfill(),
  ])];
  const daysByTf = parseBackfillDaysByTf(cfg.BACKFILL_DAYS_BY_TF);
  for (const symbol of cfg.symbolList) {
    try {
      const reports = await backfillSymbol(symbol, tfs, { days: cfg.BACKFILL_DAYS, daysByTf });
      for (const r of reports) {
        log.info("backfill", r as unknown as Record<string, unknown>);
      }
    } catch (err) {
      log.error("backfill failed (continuing)", { symbol, msg: (err as Error).message });
    }
  }

  await startNotifier();
  // T4 (2026-05-19) — warm Vertex prompt cache once before the first tick
  // so cold-start ticks don't pay full input bill. Auto-skips when
  // AGENT_MODE !== "claude_code" or CLAUDE_CODE_CACHE_WARMUP=false.
  // Best-effort: any failure logs a warning and proceeds.
  try {
    await warmupCache(cfg.symbolList[0]);
  } catch (err) {
    log.warn("cache_warmup uncaught (continuing)", { msg: (err as Error).message });
  }
  startScheduler();
  startLifecycleSweeper();
  startBrokerReconciler();

  if (loadConfig().MT5_LIVE_EXECUTION_ENABLED) {
    const missing = cfg.symbolList.filter((s) => !resolveBrokerSymbol(s));
    if (missing.length) {
      log.warn("mt5.missing_broker_alias", { symbols: missing });
    }
    try {
      const driftWarnings = await auditDriftCandleCoverage(cfg.symbolList);
      if (driftWarnings.length) {
        log.warn("mt5.drift_candle_coverage", { warnings: driftWarnings.slice(0, 20) });
      }
    } catch (err) {
      log.warn("mt5.drift_candle_audit_failed", { msg: (err as Error).message });
    }
  }

  // T9 (2026-05-20) — periodic cache keep-alive. Tools-mode day-3 review
  // showed ~8% cache hit rate because the 5-min idle between ticks evicts
  // the Vertex implicit cache prefix. Re-warming every 3 min (configurable
  // via CLAUDE_CODE_CACHE_KEEPALIVE_MS, 0=disabled) keeps the prefix hot
  // for a few cents per hour. Same auto-skip logic as boot warmup.
  let keepaliveTimer: NodeJS.Timeout | null = null;
  if (cfg.CLAUDE_CODE_CACHE_KEEPALIVE_MS > 0) {
    keepaliveTimer = setInterval(() => {
      void warmupCache(cfg.symbolList[0]).catch((err) => {
        log.warn("cache_keepalive failed (continuing)", { msg: (err as Error).message });
      });
    }, cfg.CLAUDE_CODE_CACHE_KEEPALIVE_MS);
    // Don't keep the process alive just for the keepalive timer.
    keepaliveTimer.unref?.();
    log.info("cache keepalive armed", { intervalMs: cfg.CLAUDE_CODE_CACHE_KEEPALIVE_MS });
  }

  // Optional operator UI (env-flagged). Default off in CI/tests, default on
  // in long-running worker processes.
  const opEnabled = (process.env.WORKER_OPERATOR_ENABLED ?? "1") !== "0";
  if (opEnabled) {
    try {
      const port = Number(process.env.WORKER_OPERATOR_PORT ?? 9102);
      const { port: actual } = await startOperatorServer({ port, control: createRealWorkerControl() });
      log.info("operator UI listening", { port: actual, url: "http://localhost:" + actual + "/" });
    } catch (err) {
      log.warn("operator UI failed to start (continuing)", { msg: (err as Error).message });
    }
  }

  const shutdown = async (sig: string): Promise<void> => {
    log.info("shutdown signal", { sig });
    await stopScheduler();
    stopLifecycleSweeper();
    stopBrokerReconciler();
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (opEnabled) {
      try { await stopOperatorServer(); } catch { /* swallow */ }
    }
    try { await keyPool.shutdown(); } catch { /* swallow */ }
    await closePool();
    await closeRedis();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  log.error("worker fatal", { msg: (err as Error).message, stack: (err as Error).stack });
  process.exit(1);
});
