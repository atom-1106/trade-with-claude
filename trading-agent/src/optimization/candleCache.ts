/**
 * Server-Side Candle Cache
 * 
 * Eliminates the #1 token waste: the LLM re-sending the same candle arrays
 * across 20+ tool calls. Instead:
 *   1. LLM sends candles ONCE via `cache_candles`
 *   2. Gets back a short `cacheId` string 
 *   3. All subsequent tools accept `cacheId` instead of full arrays
 * 
 * Savings: ~3K tokens per 50-candle array × 20+ tool calls = ~60K tokens/pipeline
 */

import { randomBytes } from "crypto";

export interface CachedData {
  symbol: string;
  timeframe: string;
  candles: any[];
  cachedAt: number;
  ttl: number;        // ms — auto-expire stale data
  accessCount: number;
}

// In-memory cache — keyed by cacheId
const cache = new Map<string, CachedData>();

// TTL: 5 minutes default (candle data goes stale quickly)
const DEFAULT_TTL = 5 * 60 * 1000;

// Max entries to prevent unbounded growth
const MAX_ENTRIES = 50;

/** Store candles and return a short cache ID */
export function cacheCandles(args: {
  symbol: string;
  timeframe: string;
  candles: any[];
  ttlMs?: number;
}): { cacheId: string; candleCount: number; expiresAt: string } {
  // Evict expired entries
  evictExpired();

  // Evict oldest if at capacity  
  if (cache.size >= MAX_ENTRIES) {
    evictOldest();
  }

  const cacheId = `c_${randomBytes(4).toString("hex")}`;
  const ttl = args.ttlMs ?? DEFAULT_TTL;

  cache.set(cacheId, {
    symbol: args.symbol,
    timeframe: args.timeframe,
    candles: args.candles,
    cachedAt: Date.now(),
    ttl,
    accessCount: 0,
  });

  return {
    cacheId,
    candleCount: args.candles.length,
    expiresAt: new Date(Date.now() + ttl).toISOString(),
  };
}

/** Store multiple timeframes at once — returns map of timeframe→cacheId */
export function cacheCandlesBulk(args: {
  symbol: string;
  datasets: Array<{ timeframe: string; candles: any[] }>;
  ttlMs?: number;
}): { cacheIds: Record<string, string>; totalCandles: number } {
  const cacheIds: Record<string, string> = {};
  let totalCandles = 0;

  for (const ds of args.datasets) {
    const result = cacheCandles({
      symbol: args.symbol,
      timeframe: ds.timeframe,
      candles: ds.candles,
      ttlMs: args.ttlMs,
    });
    cacheIds[ds.timeframe] = result.cacheId;
    totalCandles += ds.candles.length;
  }

  return { cacheIds, totalCandles };
}

/** Retrieve candles by cacheId — returns null if expired/missing */
export function getCachedCandles(cacheId: string): CachedData | null {
  const entry = cache.get(cacheId);
  if (!entry) return null;

  // Check TTL
  if (Date.now() - entry.cachedAt > entry.ttl) {
    cache.delete(cacheId);
    return null;
  }

  entry.accessCount++;
  return entry;
}

/** Resolve candles: accepts either raw candles array or a cacheId string */
export function resolveCandles(input: any[] | string): any[] {
  if (Array.isArray(input)) return input;
  if (typeof input === "string") {
    const cached = getCachedCandles(input);
    if (!cached) throw new Error(`Cache miss: "${input}" expired or not found. Re-send candles.`);
    return cached.candles;
  }
  throw new Error("Expected candles array or cacheId string");
}

/** List active cache entries (for debugging) */
export function listCache(): Array<{ cacheId: string; symbol: string; timeframe: string; candles: number; age: string }> {
  evictExpired();
  return Array.from(cache.entries()).map(([id, e]) => ({
    cacheId: id,
    symbol: e.symbol,
    timeframe: e.timeframe,
    candles: e.candles.length,
    age: `${((Date.now() - e.cachedAt) / 1000).toFixed(0)}s`,
  }));
}

/** Clear all cached data */
export function clearCache(): { cleared: number } {
  const count = cache.size;
  cache.clear();
  return { cleared: count };
}

// ── Internal ──

function evictExpired(): void {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (now - entry.cachedAt > entry.ttl) {
      cache.delete(id);
    }
  }
}

function evictOldest(): void {
  let oldestId: string | null = null;
  let oldestTime = Infinity;
  for (const [id, entry] of cache) {
    if (entry.cachedAt < oldestTime) {
      oldestTime = entry.cachedAt;
      oldestId = id;
    }
  }
  if (oldestId) cache.delete(oldestId);
}
