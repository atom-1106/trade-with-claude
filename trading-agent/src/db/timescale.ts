/**
 * TimescaleDB pool + migrations runner.
 * Uses node-postgres (`pg`).
 */
import { Pool, type PoolClient } from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import type { OHLC, Timeframe } from "../types.js";

let pool: Pool | null = null;

export function getPool(): Pool {
  if (pool) return pool;
  const cfg = loadConfig();
  pool = new Pool({
    connectionString: cfg.TIMESCALE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err) => log.error("pg pool error", { msg: err.message }));
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

// ─── Migrations ──────────────────────────────────────────────────────────────
export async function runMigrations(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  await withClient(async (c) => {
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())");
    for (const f of files) {
      const { rows } = await c.query("SELECT 1 FROM schema_migrations WHERE name=$1", [f]);
      if (rows.length) {
        log.debug("migration skipped", { name: f });
        continue;
      }
      const sql = readFileSync(join(dir, f), "utf8");
      log.info("applying migration", { name: f });
      await c.query(sql);
      await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
    }
  });
}

// ─── Candle helpers ──────────────────────────────────────────────────────────
export interface CandleRow {
  symbol: string;
  tf: Timeframe;
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export async function upsertCandles(rows: CandleRow[]): Promise<number> {
  if (!rows.length) return 0;
  const values: unknown[] = [];
  const tuples: string[] = [];
  rows.forEach((r, i) => {
    const o = i * 8;
    tuples.push(`($${o+1},$${o+2},$${o+3},$${o+4},$${o+5},$${o+6},$${o+7},$${o+8})`);
    values.push(r.symbol, r.tf, r.ts, r.open, r.high, r.low, r.close, r.volume);
  });
  const sql = `
    INSERT INTO candles (symbol, tf, ts, open, high, low, close, volume)
    VALUES ${tuples.join(",")}
    ON CONFLICT (symbol, tf, ts) DO UPDATE SET
      open = EXCLUDED.open,
      high = EXCLUDED.high,
      low  = EXCLUDED.low,
      close = EXCLUDED.close,
      volume = EXCLUDED.volume
  `;
  const res = await getPool().query(sql, values);
  return res.rowCount ?? 0;
}

export async function getLatestCandleTs(symbol: string, tf: Timeframe): Promise<Date | null> {
  const { rows } = await getPool().query(
    "SELECT ts FROM candles WHERE symbol=$1 AND tf=$2 ORDER BY ts DESC LIMIT 1",
    [symbol, tf],
  );
  return rows.length ? rows[0].ts : null;
}

export async function getCandles(symbol: string, tf: Timeframe, limit: number): Promise<OHLC[]> {
  const { rows } = await getPool().query(
    "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol=$1 AND tf=$2 ORDER BY ts DESC LIMIT $3",
    [symbol, tf, limit],
  );
  return rows.reverse().map((r, i) => ({
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    timestamp: new Date(r.ts).toISOString(),
    index: i,
  }));
}

/**
 * Fetch candles strictly after `sinceExclusive` in ASCENDING order. Used by
 * the lifecycle sweeper to walk every candle that has appeared between
 * checkpoints (closes the gap where a wick between ticks would otherwise
 * be missed by trigger / SL / TP detection). Pass `null` to get the most
 * recent `limit` candles.
 */
export async function getCandlesSince(
  symbol: string,
  tf: Timeframe,
  sinceExclusive: Date | null,
  limit = 1000,
): Promise<OHLC[]> {
  const sql = sinceExclusive
    ? "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol=$1 AND tf=$2 AND ts > $3 ORDER BY ts ASC LIMIT $4"
    : "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol=$1 AND tf=$2 ORDER BY ts DESC LIMIT $3";
  const args = sinceExclusive
    ? [symbol, tf, sinceExclusive, limit]
    : [symbol, tf, limit];
  const { rows } = await getPool().query(sql, args);
  const ordered = sinceExclusive ? rows : rows.reverse();
  return ordered.map((r, i) => ({
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    timestamp: new Date(r.ts).toISOString(),
    index: i,
  }));
}

/**
 * Fetch candles within a closed-closed timestamp range, ascending. Used
 * by the postmortem MFE/MAE compute path (Phase 5 C3, 2026-05-17) to
 * deterministically replay the price path between entry and exit.
 */
export async function getCandlesBetween(
  symbol: string,
  tf: Timeframe,
  startInclusive: Date,
  endInclusive: Date,
  limit = 5000,
): Promise<OHLC[]> {
  const { rows } = await getPool().query(
    "SELECT ts, open, high, low, close, volume FROM candles WHERE symbol=$1 AND tf=$2 AND ts >= $3 AND ts <= $4 ORDER BY ts ASC LIMIT $5",
    [symbol, tf, startInclusive, endInclusive, limit],
  );
  return rows.map((r, i) => ({
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
    timestamp: new Date(r.ts).toISOString(),
    index: i,
  }));
}
