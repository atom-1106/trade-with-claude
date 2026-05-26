/**
 * Redis client + helpers.
 * Hot candle tail (sorted set), HTF bias hash, last analysis JSON, locks, pub/sub.
 */
import { Redis as IORedis, type Redis as RedisClient } from "ioredis";
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import type { OHLC, Timeframe } from "../types.js";

let client: RedisClient | null = null;
let subscriber: RedisClient | null = null;

export function getRedis(): RedisClient {
  if (client) return client;
  const cfg = loadConfig();
  const c = new IORedis(cfg.REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: false });
  c.on("error", (err: Error) => log.error("redis error", { msg: err.message }));
  client = c;
  return c;
}

export function getSubscriber(): RedisClient {
  if (subscriber) return subscriber;
  const cfg = loadConfig();
  const c = new IORedis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
  c.on("error", (err: Error) => log.error("redis sub error", { msg: err.message }));
  subscriber = c;
  return c;
}

export async function closeRedis(): Promise<void> {
  if (client) { await client.quit(); client = null; }
  if (subscriber) { await subscriber.quit(); subscriber = null; }
}

// ─── Keys ────────────────────────────────────────────────────────────────────
export const k = {
  candles: (s: string, tf: Timeframe) => `candles:${s}:${tf}`,
  htfBias: (s: string) => `htf_bias:${s}`,
  lastAnalysis: (s: string, tf: Timeframe) => `last_analysis:${s}:${tf}`,
  tickLock: (s: string) => `lock:tick:${s}`,
  /** Atlas v2.5 — ring buffer of recent armed-setup rejections (LIST,
   *  newest at HEAD via LPUSH, capped via LTRIM). Read by the dashboard
   *  to surface why no setups are being created despite armed counts. */
  setupRejectionsRecent: "setup_rejections:recent",
};

export const channels = {
  bars: "bar_events",
  setups: "setups",
  /** Atlas v2 Phase 2.5a — every setup_lineage append publishes here. */
  setupLineage: "setup_lineage_events",
};

// ─── Candle hot tail (ZSET, score = ms timestamp) ────────────────────────────
export async function pushCandles(symbol: string, tf: Timeframe, candles: OHLC[], capN: number): Promise<void> {
  if (!candles.length) return;
  const r = getRedis();
  const key = k.candles(symbol, tf);
  const args: (string | number)[] = [];
  for (const c of candles) {
    const score = new Date(c.timestamp).getTime();
    args.push(score, JSON.stringify({
      o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume, t: c.timestamp,
    }));
  }
  // ZADD then trim to last capN by rank
  await r.zadd(key, ...args);
  // Keep only the last capN entries (highest scores).
  await r.zremrangebyrank(key, 0, -capN - 1);
}

export async function getCandleTail(symbol: string, tf: Timeframe, n: number): Promise<OHLC[]> {
  const r = getRedis();
  const raw = await r.zrange(k.candles(symbol, tf), -n, -1);
  return raw.map((s: string, i: number) => {
    const o = JSON.parse(s);
    return {
      open: o.o, high: o.h, low: o.l, close: o.c, volume: o.v ?? 0,
      timestamp: o.t, index: i,
    } as OHLC;
  });
}

// ─── HTF bias snapshot ───────────────────────────────────────────────────────
export interface HtfBiasSnapshot {
  bias: "bullish" | "bearish" | "neutral";
  bias4h: string;
  bias1h: string;
  exhaustion: boolean;
  ts: string;
  payload: string; // JSON
}

export async function setHtfBias(symbol: string, snap: HtfBiasSnapshot, ttlSec = 900): Promise<void> {
  const r = getRedis();
  const key = k.htfBias(symbol);
  await r.hset(key, snap as unknown as Record<string, string | number>);
  await r.expire(key, ttlSec);
}

export async function getHtfBias(symbol: string): Promise<HtfBiasSnapshot | null> {
  const r = getRedis();
  const data = await r.hgetall(k.htfBias(symbol));
  if (!data || !data.bias) return null;
  return {
    bias: data.bias as HtfBiasSnapshot["bias"],
    bias4h: data.bias4h ?? "",
    bias1h: data.bias1h ?? "",
    exhaustion: data.exhaustion === "true",
    ts: data.ts,
    payload: data.payload ?? "{}",
  };
}

// ─── Last analysis ───────────────────────────────────────────────────────────
export async function setLastAnalysis(symbol: string, tf: Timeframe, payload: unknown, ttlSec = 3600): Promise<void> {
  await getRedis().set(k.lastAnalysis(symbol, tf), JSON.stringify(payload), "EX", ttlSec);
}
export async function getLastAnalysis<T = unknown>(symbol: string, tf: Timeframe): Promise<T | null> {
  const raw = await getRedis().get(k.lastAnalysis(symbol, tf));
  return raw ? (JSON.parse(raw) as T) : null;
}

// ─── Locks (NX EX) ───────────────────────────────────────────────────────────
export async function acquireLock(key: string, ttlSec: number): Promise<boolean> {
  const res = await getRedis().set(key, "1", "EX", ttlSec, "NX");
  return res === "OK";
}
export async function releaseLock(key: string): Promise<void> {
  await getRedis().del(key);
}

// ─── Pub/Sub ─────────────────────────────────────────────────────────────────
export async function publish(channel: string, payload: unknown): Promise<void> {
  await getRedis().publish(channel, JSON.stringify(payload));
}
