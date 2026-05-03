/**
 * Single ingestion path. All candle writes go through here.
 *  1. Dedupes (Postgres ON CONFLICT).
 *  2. Upserts to Timescale.
 *  3. Pushes hot tail to Redis (capped).
 */
import type { OHLC, Timeframe } from "../types.js";
import { upsertCandles, type CandleRow } from "../db/timescale.js";
import { pushCandles } from "../db/redis.js";
import { log } from "../utils/log.js";

export interface IngestResult {
  added: number;
  latestTs: Date | null;
}

export async function ingestCandles(
  symbol: string,
  tf: Timeframe,
  candles: OHLC[],
  hotCapN: number,
): Promise<IngestResult> {
  if (!candles.length) return { added: 0, latestTs: null };
  // De-dupe within the batch by timestamp before sending to Postgres. The
  // ON CONFLICT upsert can't touch the same (symbol, tf, ts) twice in one
  // statement; later duplicates win.
  const byTs = new Map<number, OHLC>();
  for (const c of candles) {
    byTs.set(new Date(c.timestamp).getTime(), c);
  }
  const deduped = Array.from(byTs.values()).sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
  const rows: CandleRow[] = deduped.map((c) => ({
    symbol,
    tf,
    ts: new Date(c.timestamp),
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume ?? 0,
  }));
  const added = await upsertCandles(rows);
  await pushCandles(symbol, tf, deduped, hotCapN);
  const latestTs = rows[rows.length - 1].ts;
  log.debug("ingested candles", { symbol, tf, count: deduped.length, added });
  return { added, latestTs };
}
