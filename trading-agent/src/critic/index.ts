/**
 * Critic worker entrypoint.
 *
 * Wires:
 *   1. critic_db migrations
 *   2. WAL writer (periodic flush + bounded queue)
 *   3. Health endpoint (P4)
 *   4. Triage HTTP server (unless `CRITIC_TRIAGE_ENABLED=0`)
 *   5. Optional daily scheduler (when `CRITIC_DAILY_ENABLED=1`) — fires
 *      `runDailyCritic(yesterday)` once per UTC day at
 *      `CRITIC_DAILY_HOUR_UTC` (default 1). Uses `providerFromEnv()` to
 *      build an LLM provider from `CRITIC_LLM_PROVIDER` +
 *      `CRITIC_LLM_API_KEY` (+ optional `CRITIC_LLM_MODEL`).
 */
// Load `.env` from the trading-agent root if present (Node ≥20.6 built-in).
try { (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env"); } catch { /* .env is optional */ }
import { loadCriticConfig } from "./config.js";
import { initWalWriter, drainWalWriter } from "./wal/writer.js";
import { runCriticMigrations, closeCriticPool } from "./store/db.js";
import {
  startConfigWatcher,
  bootstrapImportFromFile,
  refreshOverlay,
} from "../config/dbStore.js";
import { startHealthServer, stopHealthServer } from "./health/server.js";
import { startTriageServer, stopTriageServer } from "./triage/server.js";
import { runDailyCritic } from "./scheduler/daily.js";
import { providerFromEnv } from "./enricher/llmHttp.js";
import { log } from "../utils/log.js";

let stopping = false;
let dailyTimer: NodeJS.Timeout | null = null;

/** Pure UTC yyyy-mm-dd shift; exported for tests. */
export function shiftDayUtc(yyyymmdd: string, deltaDays: number): string {
  const [y, m, d] = yyyymmdd.split("-").map(Number);
  const ms = Date.UTC(y, (m ?? 1) - 1, d ?? 1) + deltaDays * 86_400_000;
  const dt = new Date(ms);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** Pure UTC yyyy-mm-dd of `now`. Exported for tests. */
export function todayUtc(now: Date = new Date()): string {
  const yy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function startDailyScheduler(): NodeJS.Timeout | null {
  if (process.env.CRITIC_DAILY_ENABLED !== "1") return null;
  const hour = Math.max(0, Math.min(23, Number(process.env.CRITIC_DAILY_HOUR_UTC ?? 1)));
  let lastRunDay: string | null = null;
  const tick = (): void => {
    const now = new Date();
    if (now.getUTCHours() !== hour) return;
    const day = todayUtc(now);
    if (lastRunDay === day) return;
    lastRunDay = day;
    const target = shiftDayUtc(day, -1);
    const provider = providerFromEnv();
    log.info("critic daily run starting", { day: target, llmProvider: provider?.name ?? "none" });
    runDailyCritic(target, provider ? { llmProvider: provider } : {})
      .then((sum) => log.info("critic daily run done", {
        day: sum.day, errors: sum.errors.length,
        layerA: sum.layerA?.findingsEmitted ?? 0,
        layerB: sum.layerB?.findingsEmitted ?? 0,
        layerC: sum.layerC?.findingsEmitted ?? 0,
        driftHandoff: sum.driftHandoff?.findingsEmitted ?? 0,
      }))
      .catch((err) => log.error("critic daily run failed", { msg: (err as Error).message }));
  };
  return setInterval(tick, 60_000);
}

async function main(): Promise<void> {
  const cfg = loadCriticConfig();
  log.info("critic worker starting", {
    walDir: cfg.walDir,
    snapshotDir: cfg.snapshotDir,
    healthPort: cfg.CRITIC_HEALTH_PORT,
  });

  await runCriticMigrations();
  // Hydrate the trading-DB-backed app_config snapshot so any
  // critic-side `loadConfig()` calls see live overlay values without
  // requiring a critic restart on every dashboard edit. Failures are
  // non-fatal — the critic still boots on env-only.
  try {
    const r = await bootstrapImportFromFile();
    if (r.imported > 0) {
      log.info("app_config bootstrap import done (critic)", { imported: r.imported, from: r.from });
    }
    await refreshOverlay();
    startConfigWatcher();
  } catch (err) {
    log.warn("app_config hydrate failed in critic (continuing on env-only)", {
      msg: (err as Error).message,
    });
  }
  await initWalWriter();
  await startHealthServer();

  if (process.env.CRITIC_TRIAGE_ENABLED !== "0") {
    await startTriageServer();
  }

  dailyTimer = startDailyScheduler();
  if (dailyTimer) {
    log.info("critic daily scheduler armed", {
      hourUtc: Number(process.env.CRITIC_DAILY_HOUR_UTC ?? 1),
    });
  }

  const onSignal = async (sig: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info("critic worker shutting down", { sig });
    try {
      if (dailyTimer) { clearInterval(dailyTimer); dailyTimer = null; }
      await stopTriageServer();
      await stopHealthServer();
      await drainWalWriter();
      await closeCriticPool();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void onSignal("SIGINT"));
  process.on("SIGTERM", () => void onSignal("SIGTERM"));

  log.info("critic worker ready");
  // Hold the event loop open; flush timer + health server keep the process alive.
}

// Only run main() when invoked directly (not when imported by tests).
const isDirect = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    const url = new URL(`file://${argv1.replace(/\\/g, "/")}`).href;
    return import.meta.url === url;
  } catch { return false; }
})();

if (isDirect) {
  void main().catch((err) => {
    log.error("critic worker fatal", { msg: (err as Error).message, stack: (err as Error).stack });
    process.exit(1);
  });
}
