#!/usr/bin/env node
/** Run pending DB migrations. */
import { runMigrations, closePool } from "../timescale.js";
import { log } from "../../utils/log.js";

async function main(): Promise<void> {
  await runMigrations();
  log.info("migrations complete");
  await closePool();
}

main().catch((err) => {
  log.error("migration failed", { msg: (err as Error).message });
  process.exit(1);
});
