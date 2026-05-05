/**
 * 12data REST client.
 *  Docs: https://twelvedata.com/docs#time-series
 *
 * Endpoint: GET /time_series?symbol=EUR/USD&interval=5min&start_date=...&end_date=...&apikey=...
 *
 * Returns candles oldest-first internally (12data returns newest-first; we reverse).
 *
 * API keys are sourced from `twelvedataKeyPool` (multi-key, credit-aware
 * routing). The legacy `TWELVEDATA_API_KEY` env var is still honoured via
 * the pool's bootstrap shim.
 */
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import { acquire as acquireKey, type KeyLease } from "./twelvedataKeyPool.js";
import type { OHLC, Timeframe } from "../types.js";

// 12data interval names match our Timeframe ids except for `1day` → `1day` is fine.
const TF_TO_API: Record<Timeframe, string> = {
  "1min": "1min", "5min": "5min", "15min": "15min", "30min": "30min",
  "1h": "1h", "2h": "2h", "4h": "4h",
  "1day": "1day", "1week": "1week", "1month": "1month",
};

interface RawCandle {
  datetime: string;
  open: string; high: string; low: string; close: string; volume?: string;
}
interface RawResponse {
  status?: string;
  /** Numeric error code returned by the 12data API (e.g. 400, 404). */
  code?: number;
  message?: string;
  values?: RawCandle[];
  meta?: unknown;
}

export interface FetchOpts {
  /** ISO or Date — inclusive lower bound. */
  from?: Date;
  /** ISO or Date — inclusive upper bound. */
  to?: Date;
  /** Number of bars (12data caps at 5000). Used when `from`/`to` not given. */
  outputsize?: number;
  /** TwelveData credit cost of this request (default 1). */
  cost?: number;
}

async function callApi(params: Record<string, string>, cost: number): Promise<RawResponse> {
  const cfg = loadConfig();
  const baseUrl = cfg.TWELVEDATA_BASE_URL;

  let attempt = 0;
  while (true) {
    attempt++;
    let lease: KeyLease;
    try {
      lease = await acquireKey(cost);
    } catch (e) {
      throw new Error(`12data: no API keys available — ${(e as Error).message}`);
    }

    const url = new URL("/time_series", baseUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("apikey", lease.apiKey);
    url.searchParams.set("format", "JSON");
    url.searchParams.set("order", "asc");
    // CRITICAL: without this, TwelveData returns `datetime` strings in the
    // account's default timezone (which can be anything, e.g. UTC+10). Our
    // ingest layer appends "Z" and treats them as UTC, which silently
    // ingests bars at wrong timestamps (off by the account's tz offset).
    // Forcing UTC here pins both the request window and the response labels.
    url.searchParams.set("timezone", "UTC");

    let res: Response;
    try {
      res = await fetch(url.toString());
    } catch (e) {
      lease.markError((e as Error).message);
      if (attempt < 5) continue;
      throw e;
    }

    if (res.status === 429) {
      lease.markRateLimited();
      log.warn("12data 429 rate-limited, switching key", { attempt, key: lease.label });
      if (attempt < 5) continue;             // pool will pick a different key on next iter
      throw new Error("12data rate-limited after retries");
    }
    if (!res.ok) {
      lease.markError(`HTTP ${res.status}`);
      throw new Error(`12data HTTP ${res.status}`);
    }
    let json: RawResponse;
    try {
      json = (await res.json()) as RawResponse;
    } catch (e) {
      lease.markError("invalid JSON");
      throw e;
    }
    if (json.status === "error") {
      lease.markError(String(json.message ?? "API error"));
      throw new Error(`12data error: ${json.message ?? "unknown"}`);
    }
    lease.release(cost);
    return json;
  }
}

export async function fetchCandles(
  symbol: string,
  tf: Timeframe,
  opts: FetchOpts = {},
): Promise<OHLC[]> {
  const params: Record<string, string> = {
    symbol,
    interval: TF_TO_API[tf],
  };
  if (opts.from) params.start_date = toApiDate(opts.from);
  if (opts.to) params.end_date = toApiDate(opts.to);
  if (opts.outputsize) params.outputsize = String(Math.min(opts.outputsize, 5000));
  else if (!opts.from) params.outputsize = "500";

  const json = await callApi(params, opts.cost ?? 1);
  const values = json.values ?? [];
  return values.map((v, i) => ({
    open: Number(v.open),
    high: Number(v.high),
    low: Number(v.low),
    close: Number(v.close),
    volume: v.volume ? Number(v.volume) : 0,
    timestamp: new Date(v.datetime.replace(" ", "T") + "Z").toISOString(),
    index: i,
  }));
}

function toApiDate(d: Date): string {
  // 12data accepts "YYYY-MM-DD HH:mm:ss" UTC.
  const iso = d.toISOString();
  return iso.slice(0, 19).replace("T", " ");
}
