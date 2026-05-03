/**
 * TwelveData multi-key pool with credit-aware routing.
 *
 * Each row in `td_api_keys` becomes an in-memory `TokenBucket(rate, 60_000)`.
 * `acquire(cost)` picks the **best-fit** enabled, non-cooling key whose
 * current bucket level is the smallest that still satisfies `cost`. This
 * minimises the chance that a high-cost request can't find a single key
 * with enough credits left in the minute, even though the combined budget
 * is plenty.
 *
 * On 429 from TwelveData, the caller invokes `lease.markRateLimited()` —
 * the pool drains the bucket to 0, sets `coolUntil = now + 60_000`, and
 * the next acquire transparently routes to another key.
 *
 * Per-minute usage (credits, requests, 429s, errors) is accumulated in
 * memory and flushed every 30s + on shutdown to `td_key_usage`.
 *
 * Postgres = source of truth for rows. Redis = optional live-state mirror
 * (TTL 90s) so other processes can read snapshots without polling Postgres.
 */
import { TokenBucket } from "../utils/tokenBucket.js";
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import {
  listTdApiKeys,
  createTdApiKey,
  flushTdKeyUsage,
  type TdApiKeyRow,
} from "../db/queries.js";
import { getRedis } from "../db/redis.js";

export interface KeyStatus {
  id: number;
  label: string;
  enabled: boolean;
  ratePerMin: number;
  capacity: number;
  available: number;       // tokens currently in the bucket (rounded down)
  inFlight: number;        // requests currently being served by this key
  coolUntil: number | null;// epoch ms; null when not cooling
  lastErrorAt: number | null;
  lastErrorMsg: string | null;
  usedThisMinute: number;  // credits consumed in the current minute window
  totalCredits: number;    // process-lifetime sum
  totalRequests: number;
  totalRateLimited: number;
  totalErrors: number;
}

export interface KeyLease {
  /** Raw API key string to use in the request. */
  apiKey: string;
  /** Human label for logs. */
  label: string;
  /** Internal id (for tests / observability). */
  keyId: number;
  /** Mark the request successful and finalise its credit usage. */
  release(actualCost?: number): void;
  /** Mark the API responded with 429 — drains bucket + cools 60s. */
  markRateLimited(): void;
  /** Mark a non-429 error; bucket is not cooled. */
  markError(msg: string): void;
}

export interface ValidateResult {
  ok: boolean;
  msg?: string;
  /** Sometimes returned by TwelveData /api_usage. */
  plan?: string;
  creditsUsed?: number;
  creditsLimit?: number;
}

/* ── internal entry ───────────────────────────────────────────────────── */

interface PoolEntry {
  row: TdApiKeyRow;
  bucket: TokenBucket;
  inFlight: number;
  coolUntil: number;        // 0 when not cooling
  lastErrorAt: number;      // 0 when none
  lastErrorMsg: string;
  lastUsedAt: number;       // for tie-break — least-recently-used first
  totalCredits: number;
  totalRequests: number;
  totalRateLimited: number;
  totalErrors: number;
}

/* ── module state ─────────────────────────────────────────────────────── */

let entries: PoolEntry[] = [];
let initialized = false;
/** acc[`${keyId}|${minuteEpoch}`] -> { credits, requests, rateLimited, errors } */
const usageAcc = new Map<string, { keyId: number; bucketTs: number; credits: number; requests: number; rateLimited: number; errors: number }>();
let flushTimer: ReturnType<typeof setInterval> | null = null;
/** Resolves whenever a bucket refills or a cool-down expires — used to
 *  wake `acquire` callers that are waiting for capacity. */
let waiters: Array<() => void> = [];

/* ── lifecycle ────────────────────────────────────────────────────────── */

export async function init(): Promise<void> {
  if (initialized) return;
  await reload({ bootstrap: true });
  if (!flushTimer) {
    flushTimer = setInterval(() => { void flushUsage().catch((e) => log.warn("td-keypool: flush failed", { msg: (e as Error).message })); }, 30_000);
    // Don't block shutdown.
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  }
  initialized = true;
  log.info("td-keypool initialized", { count: entries.length });
}

/** Stop the flush timer + flush remaining accumulator. Used on shutdown. */
export async function shutdown(): Promise<void> {
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  await flushUsage().catch(() => { /* swallow */ });
  initialized = false;
  entries = [];
  usageAcc.clear();
  waiters = [];
}

/**
 * Re-read the table and reconcile in-memory entries.
 * - New rows get fresh buckets.
 * - Removed rows are dropped (in-flight leases on them still complete).
 * - `rate_per_min` changes rebuild the bucket (cleanest semantics).
 */
export async function reload(opts: { bootstrap?: boolean } = {}): Promise<void> {
  let rows = await listTdApiKeys();

  // Bootstrap: if table is empty AND env has the legacy key, seed one row.
  if (opts.bootstrap && rows.length === 0) {
    try {
      const cfg = loadConfig();
      if (cfg.TWELVEDATA_API_KEY && cfg.TWELVEDATA_API_KEY !== "demo") {
        const seeded = await createTdApiKey({
          label: "default",
          apiKey: cfg.TWELVEDATA_API_KEY,
          enabled: true,
          ratePerMin: cfg.TWELVEDATA_RATE_PER_MIN ?? 8,
        });
        log.info("td-keypool: bootstrapped from env", { id: seeded.id, label: seeded.label });
        rows = [seeded];
      }
    } catch (e) {
      log.warn("td-keypool: bootstrap skipped", { msg: (e as Error).message });
    }
  }

  const byId = new Map(entries.map((e) => [e.row.id, e]));
  const next: PoolEntry[] = [];
  for (const r of rows) {
    const existing = byId.get(r.id);
    if (existing && existing.row.rate_per_min === r.rate_per_min) {
      existing.row = r;
      next.push(existing);
    } else {
      next.push({
        row: r,
        bucket: new TokenBucket(r.rate_per_min, 60_000),
        inFlight: 0,
        coolUntil: 0,
        lastErrorAt: 0,
        lastErrorMsg: "",
        lastUsedAt: 0,
        totalCredits: existing?.totalCredits ?? 0,
        totalRequests: existing?.totalRequests ?? 0,
        totalRateLimited: existing?.totalRateLimited ?? 0,
        totalErrors: existing?.totalErrors ?? 0,
      });
    }
  }
  entries = next;
  wakeAll();
}

/* ── routing ──────────────────────────────────────────────────────────── */

/** Best-fit pick: smallest available ≥ cost; tie-break least-recently-used. */
function pick(cost: number, now: number): PoolEntry | null {
  let best: PoolEntry | null = null;
  let bestAvail = Infinity;
  for (const e of entries) {
    if (!e.row.enabled) continue;
    if (e.coolUntil > now) continue;
    // Refill is implicit in `take`; we approximate available by peeking.
    const avail = peekAvailable(e);
    if (avail < cost) continue;
    if (avail < bestAvail || (avail === bestAvail && best && e.lastUsedAt < best.lastUsedAt)) {
      best = e;
      bestAvail = avail;
    }
  }
  return best;
}

/** Peek the bucket's current token count (after notional refill). */
function peekAvailable(e: PoolEntry): number {
  // TokenBucket internals are private; this is a minimal cheat that re-computes
  // the same refill formula. Safe because we only read.
  type TB = { tokens: number; capacity: number; refillPerMs: number; last: number };
  const tb = e.bucket as unknown as TB;
  const elapsed = Math.max(0, Date.now() - tb.last);
  return Math.min(tb.capacity, tb.tokens + elapsed * tb.refillPerMs);
}

/** Earliest time something might change (refill enough or cool-down expires). */
function nextWakeMs(cost: number, now: number): number {
  let best = 1000;
  for (const e of entries) {
    if (!e.row.enabled) continue;
    if (e.coolUntil > now) {
      best = Math.min(best, e.coolUntil - now);
      continue;
    }
    const avail = peekAvailable(e);
    if (avail >= cost) return 0;
    type TB = { refillPerMs: number };
    const tb = e.bucket as unknown as TB;
    const need = cost - avail;
    const ms = Math.ceil(need / tb.refillPerMs);
    best = Math.min(best, Math.max(10, ms));
  }
  return best;
}

function wakeAll(): void {
  const w = waiters; waiters = [];
  for (const cb of w) try { cb(); } catch { /* ignore */ }
}

/**
 * Acquire a key for a request that costs `cost` credits. Resolves when a
 * suitable key has been reserved. The caller MUST eventually call exactly
 * one of `release / markRateLimited / markError` so the in-flight count
 * stays accurate.
 */
export async function acquire(cost = 1): Promise<KeyLease> {
  if (!initialized) throw new Error("td-keypool not initialized — call init() first");
  if (cost < 1) cost = 1;

  // Loop until we secure a key.
  for (;;) {
    const now = Date.now();
    const e = pick(cost, now);
    if (e) {
      // Reserve via the bucket's atomic take. peekAvailable said it's >= cost
      // but other concurrent acquires may have raced — `take` will await if
      // it was wrong (rare under sub-ms races).
      await e.bucket.take(cost);
      e.inFlight++;
      e.lastUsedAt = Date.now();
      return makeLease(e, cost);
    }

    if (entries.length === 0 || !entries.some((x) => x.row.enabled)) {
      throw new Error("td-keypool: no enabled API keys available");
    }

    // Wait for the soonest possible state change.
    const wait = nextWakeMs(cost, now);
    await new Promise<void>((res) => {
      let done = false;
      const fire = (): void => { if (!done) { done = true; res(); } };
      waiters.push(fire);
      setTimeout(fire, wait);
    });
  }
}

function makeLease(e: PoolEntry, reservedCost: number): KeyLease {
  let settled = false;
  const finalize = (): void => {
    if (settled) return;
    settled = true;
    e.inFlight = Math.max(0, e.inFlight - 1);
    wakeAll();
  };
  return {
    apiKey: e.row.api_key,
    label: e.row.label,
    keyId: e.row.id,
    release(actualCost?: number): void {
      // If actualCost differs from reserved, refund or take more.
      if (typeof actualCost === "number" && actualCost !== reservedCost) {
        const delta = actualCost - reservedCost;
        if (delta > 0) {
          // Best-effort additional take — don't block on it.
          void e.bucket.take(delta).catch(() => { /* refill races; ignore */ });
        } else {
          // Refund: poke tokens back via private knob.
          type TB = { tokens: number; capacity: number };
          const tb = e.bucket as unknown as TB;
          tb.tokens = Math.min(tb.capacity, tb.tokens + (-delta));
        }
      }
      const cost = typeof actualCost === "number" ? actualCost : reservedCost;
      e.totalCredits += cost;
      e.totalRequests += 1;
      bumpUsage(e.row.id, { credits: cost, requests: 1 });
      mirrorRedis(e);
      finalize();
    },
    markRateLimited(): void {
      // Drain bucket to zero + cool 60s. Other waiting acquires will skip this key.
      type TB = { tokens: number };
      const tb = e.bucket as unknown as TB;
      tb.tokens = 0;
      e.coolUntil = Date.now() + 60_000;
      e.lastErrorAt = Date.now();
      e.lastErrorMsg = "rate-limited (429)";
      e.totalRateLimited += 1;
      e.totalRequests += 1;
      bumpUsage(e.row.id, { rateLimited: 1, requests: 1 });
      mirrorRedis(e);
      finalize();
    },
    markError(msg: string): void {
      e.lastErrorAt = Date.now();
      e.lastErrorMsg = msg.slice(0, 240);
      e.totalErrors += 1;
      e.totalRequests += 1;
      bumpUsage(e.row.id, { errors: 1, requests: 1 });
      mirrorRedis(e);
      finalize();
    },
  };
}

/* ── usage accumulator ────────────────────────────────────────────────── */

function minuteFloor(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000;
}

function bumpUsage(keyId: number, d: { credits?: number; requests?: number; rateLimited?: number; errors?: number }): void {
  const bucketTs = minuteFloor(Date.now());
  const k = `${keyId}|${bucketTs}`;
  let row = usageAcc.get(k);
  if (!row) {
    row = { keyId, bucketTs, credits: 0, requests: 0, rateLimited: 0, errors: 0 };
    usageAcc.set(k, row);
  }
  if (d.credits) row.credits += d.credits;
  if (d.requests) row.requests += d.requests;
  if (d.rateLimited) row.rateLimited += d.rateLimited;
  if (d.errors) row.errors += d.errors;
}

/** Flush pending usage to Postgres. Called every 30s + on shutdown. */
export async function flushUsage(): Promise<number> {
  if (usageAcc.size === 0) return 0;
  const batch = Array.from(usageAcc.values()).map((r) => ({
    keyId: r.keyId,
    bucketTs: new Date(r.bucketTs),
    creditsUsed: r.credits,
    requests: r.requests,
    rateLimited: r.rateLimited,
    errors: r.errors,
  }));
  usageAcc.clear();
  try {
    return await flushTdKeyUsage(batch);
  } catch (e) {
    // On failure, restore so the next flush retries (best-effort).
    for (const r of batch) {
      const k = `${r.keyId}|${r.bucketTs.getTime()}`;
      if (!usageAcc.has(k)) {
        usageAcc.set(k, {
          keyId: r.keyId, bucketTs: r.bucketTs.getTime(),
          credits: r.creditsUsed, requests: r.requests,
          rateLimited: r.rateLimited, errors: r.errors,
        });
      }
    }
    throw e;
  }
}

/* ── observability ────────────────────────────────────────────────────── */

export function snapshot(): KeyStatus[] {
  const now = Date.now();
  const minute = minuteFloor(now);
  return entries.map((e) => {
    const accKey = `${e.row.id}|${minute}`;
    const used = usageAcc.get(accKey)?.credits ?? 0;
    return {
      id: e.row.id,
      label: e.row.label,
      enabled: e.row.enabled,
      ratePerMin: e.row.rate_per_min,
      capacity: e.row.rate_per_min,
      available: Math.floor(peekAvailable(e)),
      inFlight: e.inFlight,
      coolUntil: e.coolUntil > now ? e.coolUntil : null,
      lastErrorAt: e.lastErrorAt || null,
      lastErrorMsg: e.lastErrorMsg || null,
      usedThisMinute: used,
      totalCredits: e.totalCredits,
      totalRequests: e.totalRequests,
      totalRateLimited: e.totalRateLimited,
      totalErrors: e.totalErrors,
    };
  });
}

function mirrorRedis(e: PoolEntry): void {
  // Best-effort, fire-and-forget. The dashboard reads snapshot() directly.
  try {
    const r = getRedis();
    void r
      .multi()
      .hset(`td:keypool:${e.row.id}`, {
        label: e.row.label,
        inFlight: String(e.inFlight),
        coolUntil: String(e.coolUntil),
        lastErrorAt: String(e.lastErrorAt),
        lastErrorMsg: e.lastErrorMsg,
        totalCredits: String(e.totalCredits),
        totalRequests: String(e.totalRequests),
      })
      .expire(`td:keypool:${e.row.id}`, 90)
      .exec()
      .catch(() => { /* ignore */ });
  } catch {
    /* redis not available — dashboard reads in-process snapshot anyway */
  }
}

/* ── validation (Test button) ─────────────────────────────────────────── */

/**
 * Hit TwelveData `/api_usage` to check the key works and (when available)
 * return current credit usage / plan. Does NOT consume a pool slot.
 */
export async function validate(apiKey: string, baseUrl?: string): Promise<ValidateResult> {
  if (!apiKey || apiKey.length < 8) return { ok: false, msg: "key too short" };
  const cfg = loadConfig();
  const base = baseUrl ?? cfg.TWELVEDATA_BASE_URL;
  const url = new URL("/api_usage", base);
  url.searchParams.set("apikey", apiKey);
  url.searchParams.set("format", "JSON");
  try {
    const res = await fetch(url.toString());
    if (res.status === 401 || res.status === 403) return { ok: false, msg: `auth failed (HTTP ${res.status})` };
    if (res.status === 429) return { ok: false, msg: "rate-limited (429) — key valid but throttled" };
    if (!res.ok) return { ok: false, msg: `HTTP ${res.status}` };
    const json = await res.json() as Record<string, unknown>;
    if (json.status === "error") return { ok: false, msg: String(json.message ?? "API returned error") };
    const out: ValidateResult = { ok: true };
    if (typeof json.plan_category === "string") out.plan = json.plan_category;
    if (typeof json.api_credits_used === "number") out.creditsUsed = json.api_credits_used;
    if (typeof json.api_credits_limit === "number") out.creditsLimit = json.api_credits_limit;
    return out;
  } catch (e) {
    return { ok: false, msg: (e as Error).message };
  }
}

/* ── test-only hooks ──────────────────────────────────────────────────── */

/** @internal — for tests only. */
export function _resetForTests(): void {
  entries = [];
  usageAcc.clear();
  waiters = [];
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  initialized = false;
}

/** @internal — for tests only. Inject pre-built entries without DB. */
export function _seedForTests(rows: TdApiKeyRow[]): void {
  entries = rows.map((r) => ({
    row: r,
    bucket: new TokenBucket(r.rate_per_min, 60_000),
    inFlight: 0,
    coolUntil: 0,
    lastErrorAt: 0,
    lastErrorMsg: "",
    lastUsedAt: 0,
    totalCredits: 0,
    totalRequests: 0,
    totalRateLimited: 0,
    totalErrors: 0,
  }));
  initialized = true;
}

/** @internal — for tests only. Drain a bucket directly. */
export function _drainBucketForTests(keyId: number, leaveTokens = 0): void {
  const e = entries.find((x) => x.row.id === keyId);
  if (!e) return;
  type TB = { tokens: number };
  (e.bucket as unknown as TB).tokens = leaveTokens;
}
