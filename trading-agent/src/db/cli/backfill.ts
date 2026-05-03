#!/usr/bin/env node
/**
 * Backfill CLI.
 *  npm run db:backfill -- --symbol EUR/USD --days 30
 *  npm run db:backfill -- --all --force
 */
import { loadConfig } from "../../config/env.js";
import { backfillSymbol, parseBackfillDaysByTf } from "../../ingest/backfill.js";
import { resolveSyncTimeframes } from "../../workflow/htfContext.js";
import { init as initKeyPool, shutdown as shutdownKeyPool } from "../../ingest/twelvedataKeyPool.js";
import { closePool } from "../timescale.js";
import { closeRedis } from "../redis.js";
import { log } from "../../utils/log.js";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : fallback;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const days = Number(arg("days", String(cfg.BACKFILL_DAYS)));
  const force = flag("force");
  const all = flag("all");
  const symbol = arg("symbol");

  await initKeyPool();

  const symbols = all || !symbol ? cfg.symbolList : [symbol];
  const tfs = resolveSyncTimeframes(cfg.PROFILE);

  log.info("backfill start", { symbols, tfs, days, force });
  const daysByTf = parseBackfillDaysByTf(cfg.BACKFILL_DAYS_BY_TF);
  for (const s of symbols) {
    const reports = await backfillSymbol(s, tfs, { days, force, daysByTf });
    for (const r of reports) {
      log.info("backfill report", r as unknown as Record<string, unknown>);
    }
  }
  await shutdownKeyPool();
  await closePool();
  await closeRedis();
}

main().catch((err) => {
  log.error("backfill failed", { msg: (err as Error).message });
  process.exit(1);
});
