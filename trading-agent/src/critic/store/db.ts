/**
 * critic_db pool + migrations runner.
 *
 * ISOLATED from the trading database (H2). Uses CRITIC_DB_URL exclusively.
 * Same Postgres instance, different logical database — cannot collide with
 * trading writes.
 *
 * Mirrors the trading `timescale.ts` pattern for consistency.
 */
import { Pool, type PoolClient } from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadCriticConfig } from "../config.js";
import { log } from "../../utils/log.js";

let pool: Pool | null = null;

export function getCriticPool(): Pool {
  if (pool) return pool;
  const cfg = loadCriticConfig();
  pool = new Pool({
    connectionString: cfg.CRITIC_DB_URL,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err) => log.error("critic pg pool error", { msg: err.message }));
  return pool;
}

export async function closeCriticPool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function withCriticClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getCriticPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function runCriticMigrations(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  await withCriticClient(async (c) => {
    await c.query(
      "CREATE TABLE IF NOT EXISTS critic_schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())"
    );
    for (const f of files) {
      const { rows } = await c.query(
        "SELECT 1 FROM critic_schema_migrations WHERE name=$1",
        [f]
      );
      if (rows.length) {
        log.debug("critic migration skipped", { name: f });
        continue;
      }
      const sql = readFileSync(join(dir, f), "utf8");
      log.info("applying critic migration", { name: f });
      await c.query(sql);
      await c.query(
        "INSERT INTO critic_schema_migrations (name) VALUES ($1)",
        [f]
      );
    }
  });
}
