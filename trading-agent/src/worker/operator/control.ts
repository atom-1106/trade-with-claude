/**
 * Production WorkerControl adapter — wraps the live scheduler and queries
 * Postgres for analyses + setups history. Used by `src/worker/index.ts` when
 * `WORKER_OPERATOR_ENABLED=1`.
 */
import { getPool } from "../../db/timescale.js";
import { getRedis } from "../../db/redis.js";
import { loadConfig } from "../../config/env.js";
import { backfillSymbol as ingestBackfillSymbol, parseBackfillDaysByTf, type BackfillReport } from "../../ingest/backfill.js";
import { resolveSyncTimeframes } from "../../workflow/htfContext.js";
import { getOverlaySync } from "../../config/dbStore.js";
import {
  getDecisionGraph as qGetDecisionGraph,
  getDecisionGraphByAnalysis as qGetDecisionGraphByAnalysis,
  getDecisionGraphBySetup as qGetDecisionGraphBySetup,
  listRecentDecisionGraphs as qListRecentDecisionGraphs,
  listTdApiKeys,
  getTdApiKey,
  createTdApiKey,
  updateTdApiKey,
  deleteTdApiKey,
  getTdKeyUsage,
  getTdKeyUsageSummary,
  type DecisionGraphRow,
  type TdApiKeyRow,
} from "../../db/queries.js";
import * as keyPool from "../../ingest/twelvedataKeyPool.js";
import {
  pause as schedPause,
  resume as schedResume,
  tickNow as schedTickNow,
  getState as schedGetState,
  subscribe as schedSubscribe,
  type SchedulerSnapshot,
} from "../scheduler.js";
import type {
  WorkerControl,
  OperatorAnalysisRow,
  OperatorSetupRow,
  OperatorSymbolRow,
  OperatorStatus,
  OperatorHealth,
  OperatorDecisionGraphRow,
  OperatorDecisionGraphSummary,
  TdKeyRow,
  TdKeyRowWithStatus,
  TdKeyLiveStatus,
} from "./types.js";
import type { TickReport } from "../tick.js";

/**
 * Read BACKFILL_DAYS from the live `app_config` snapshot (kept fresh by
 * src/config/dbStore.ts). The dashboard writes there; the worker process
 * caches `loadConfig()` at startup, so without this lookup,
 * dashboard-side overrides are invisible until restart.
 */
function readOverlayBackfillDays(): number | null {
  try {
    const overlay = getOverlaySync();
    const v = overlay.BACKFILL_DAYS;
    const n = typeof v === "string" ? Number.parseInt(v, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Read per-TF overrides from the live snapshot. Returns {} on miss. */
function readOverlayBackfillDaysByTf(): ReturnType<typeof parseBackfillDaysByTf> {
  try {
    const overlay = getOverlaySync();
    const v = overlay.BACKFILL_DAYS_BY_TF;
    return parseBackfillDaysByTf(typeof v === "string" ? v : null);
  } catch {
    return {};
  }
}

function statusFrom(s: SchedulerSnapshot): OperatorStatus {
  return {
    running: s.running,
    paused: s.paused,
    startedAt: s.startedAt,
    uptimeMs: s.uptimeMs,
    intervalMs: s.intervalMs,
    maxConcurrency: s.maxConcurrency,
    profile: s.profile,
    symbols: s.symbols,
    tickCount: s.tickCount,
    errorCount: s.errorCount,
    lastTickAt: s.lastTickAt,
    lastBatchMs: s.lastBatchMs,
    nextTickAt: s.nextTickAt,
  };
}

function rowFromReport(r: TickReport & { at: number }): OperatorSymbolRow {
  return {
    symbol: r.symbol,
    verdict: r.verdict,
    grade: r.grade ?? null,
    score: r.score ?? null,
    tradeClass: r.tradeClass ?? null,
    htfBias: r.htfBias ?? null,
    fetched: r.fetched,
    ingested: r.ingested,
    skipped: !!r.skipped,
    durationMs: r.durationMs,
    reason: r.reason,
    error: r.error,
    at: r.at,
  };
}

async function fetchAnalysesForSymbol(symbol: string, limit: number): Promise<OperatorAnalysisRow[]> {
  try {
    const { rows } = await getPool().query(
      "SELECT id, symbol, ts, profile, verdict, grade, score, trade_class, htf_bias, payload FROM analyses WHERE symbol=$1 ORDER BY ts DESC LIMIT $2",
      [symbol, limit],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as number,
      symbol: r.symbol as string,
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
      profile: r.profile as string,
      verdict: r.verdict as string,
      grade: (r.grade as string | null) ?? null,
      score: (r.score as number | null) ?? null,
      trade_class: (r.trade_class as string | null) ?? null,
      htf_bias: (r.htf_bias as string | null) ?? null,
      payload: (r.payload as Record<string, unknown> | null) ?? null,
    }));
  } catch {
    return [];
  }
}

async function fetchSetupsForSymbol(symbol: string, limit: number): Promise<OperatorSetupRow[]> {
  try {
    const { rows } = await getPool().query(
      "SELECT id, symbol, ts, grade, direction, entry, stop, target, rr, trade_class, payload FROM setups WHERE symbol=$1 ORDER BY ts DESC LIMIT $2",
      [symbol, limit],
    );
    return rows.map(mapSetupRow);
  } catch {
    return [];
  }
}

async function fetchRecentSetups(limit: number): Promise<OperatorSetupRow[]> {
  try {
    const { rows } = await getPool().query(
      "SELECT id, symbol, ts, grade, direction, entry, stop, target, rr, trade_class, payload FROM setups ORDER BY ts DESC LIMIT $1",
      [limit],
    );
    return rows.map(mapSetupRow);
  } catch {
    return [];
  }
}

function mapSetupRow(r: Record<string, unknown>): OperatorSetupRow {
  return {
    id: r.id as number,
    symbol: r.symbol as string,
    ts: (r.ts instanceof Date ? r.ts : new Date(r.ts as string)).toISOString(),
    grade: r.grade as string,
    direction: r.direction as string,
    entry: (r.entry as number | null) ?? null,
    stop: (r.stop as number | null) ?? null,
    target: (r.target as number | null) ?? null,
    rr: (r.rr as number | null) ?? null,
    trade_class: (r.trade_class as string | null) ?? null,
    payload: (r.payload as Record<string, unknown> | null) ?? null,
  };
}

/**
 * The real adapter caches per-symbol analyses + setups behind a tiny in-memory
 * map populated lazily on first detail fetch. SSE subscribers are bridged to
 * the scheduler's `subscribe` hook.
 */
export function createRealWorkerControl(): WorkerControl {
  const detailCache: Map<string, {
    latestAnalysis: OperatorAnalysisRow | null;
    recentAnalyses: OperatorAnalysisRow[];
    recentSetups: OperatorSetupRow[];
    cachedAt: number;
  }> = new Map();
  const TTL_MS = 4_000;

  return {
    getStatus(): OperatorStatus {
      return statusFrom(schedGetState());
    },
    getSymbolRows(): OperatorSymbolRow[] {
      const s = schedGetState();
      const reports = new Map(s.reports.map((r) => [r.symbol, rowFromReport(r)]));
      // Backfill any configured symbol that hasn't ticked yet.
      const out: OperatorSymbolRow[] = [];
      for (const sym of s.symbols) {
        out.push(reports.get(sym) ?? {
          symbol: sym, verdict: "pending", grade: null, score: null,
          tradeClass: null, htfBias: null, fetched: 0, ingested: 0,
          skipped: false, durationMs: 0, at: 0,
        });
      }
      return out;
    },
    getSymbolDetail(symbol: string) {
      const s = schedGetState();
      if (!s.symbols.includes(symbol)) return null;
      const row = this.getSymbolRows().find((r) => r.symbol === symbol) || null;
      const cached = detailCache.get(symbol);
      const fresh = cached && (Date.now() - cached.cachedAt) < TTL_MS ? cached : null;
      if (!fresh) {
        // Fire-and-forget refresh for next call; return what we have synchronously.
        void (async () => {
          const recentAnalyses = await fetchAnalysesForSymbol(symbol, 25);
          const recentSetups = await fetchSetupsForSymbol(symbol, 25);
          detailCache.set(symbol, {
            latestAnalysis: recentAnalyses[0] ?? null,
            recentAnalyses,
            recentSetups,
            cachedAt: Date.now(),
          });
        })();
      }
      const c = detailCache.get(symbol);
      return {
        row,
        latestAnalysis: c?.latestAnalysis ?? null,
        recentAnalyses: c?.recentAnalyses ?? [],
        recentSetups: c?.recentSetups ?? [],
      };
    },
    getAnalysisById(_id: number): OperatorAnalysisRow | null {
      // Walk cache; if absent, the UI falls back to listing detail.
      for (const c of detailCache.values()) {
        for (const a of c.recentAnalyses) if (a.id === _id) return a;
      }
      return null;
    },
    getRecentSetups(limit: number): OperatorSetupRow[] {
      // The dashboard SSE-refreshes this; an async-loaded snapshot is fine.
      let snapshot: OperatorSetupRow[] = [];
      void (async () => { snapshot = await fetchRecentSetups(limit); })();
      return snapshot;
    },
    async getHealth(): Promise<OperatorHealth> {
      const errors: string[] = [];
      let db: OperatorHealth["db"] = "unknown";
      let redis: OperatorHealth["redis"] = "unknown";
      try { await getPool().query("SELECT 1"); db = "ok"; } catch (e) { db = "error"; errors.push("db: " + (e as Error).message); }
      try { await (getRedis() as { ping(): Promise<unknown> }).ping(); redis = "ok"; } catch (e) { redis = "error"; errors.push("redis: " + (e as Error).message); }
      const s = schedGetState();
      return {
        ok: db === "ok" && redis === "ok",
        db, redis,
        scheduler: s.paused ? "paused" : (s.running ? "running" : "stopped"),
        errors: errors.length ? errors : undefined,
      };
    },
    pause(): void { schedPause(); },
    resume(): void { schedResume(); },
    tickNow(symbol: string): Promise<TickReport> { return schedTickNow(symbol); },
    async backfillSymbol(symbol: string, opts?: { days?: number; force?: boolean }): Promise<BackfillReport[]> {
      const cfg = loadConfig();
      const tfs = resolveSyncTimeframes(cfg.PROFILE);
      // Honor live config overrides written by the dashboard (overlay file).
      // The dashboard process and worker process are separate, so reading
      // process.env alone misses dashboard-driven changes. The overlay sits
      // at cwd/.config-overlay.json (same cwd for both processes).
      const overlayDays = readOverlayBackfillDays();
      const overlayDaysByTf = readOverlayBackfillDaysByTf();
      const envDaysByTf = parseBackfillDaysByTf(cfg.BACKFILL_DAYS_BY_TF);
      // Overlay map wins per-key; remaining keys fall back to env map.
      const daysByTf = { ...envDaysByTf, ...overlayDaysByTf };
      const fallbackDays = overlayDays ?? cfg.BACKFILL_DAYS;
      const days = opts?.days ?? fallbackDays;
      const force = opts?.force ?? false;
      return ingestBackfillSymbol(symbol, tfs, { days, daysByTf, force });
    },
    subscribe(cb: () => void): () => void { return schedSubscribe(cb); },
    tdKeys: {
      async list(): Promise<TdKeyRowWithStatus[]> {
        const rows = await listTdApiKeys();
        const snap = keyPool.snapshot();
        const byId = new Map(snap.map((s) => [s.id, s]));
        return rows.map((r) => ({
          ...rowToUi(r),
          status: liveStatusFrom(byId.get(r.id)),
        }));
      },
      async create(input): Promise<TdKeyRow> {
        const row = await createTdApiKey(input);
        await keyPool.reload();
        return rowToUi(row);
      },
      async update(id, patch): Promise<TdKeyRow | null> {
        const row = await updateTdApiKey(id, patch);
        await keyPool.reload();
        return row ? rowToUi(row) : null;
      },
      async remove(id): Promise<boolean> {
        const ok = await deleteTdApiKey(id);
        if (ok) await keyPool.reload();
        return ok;
      },
      async test(id) {
        const row = await getTdApiKey(id);
        if (!row) return { ok: false, msg: "key not found" };
        return keyPool.validate(row.api_key);
      },
      async testRaw(apiKey) {
        return keyPool.validate(apiKey);
      },
      snapshot() { return keyPool.snapshot(); },
      async usage(id, sinceMs, untilMs) {
        const rows = await getTdKeyUsage(id, new Date(sinceMs), untilMs ? new Date(untilMs) : undefined);
        return rows.map((r) => ({
          bucketTs: (r.bucket_ts instanceof Date ? r.bucket_ts : new Date(r.bucket_ts)).toISOString(),
          creditsUsed: r.credits_used,
          requests: r.requests,
          rateLimited: r.rate_limited,
          errors: r.errors,
        }));
      },
      async usageSummary(sinceMs, id) {
        return getTdKeyUsageSummary(new Date(sinceMs), id);
      },
    },
    async getDecisionGraph(id: number): Promise<OperatorDecisionGraphRow | null> {
      try { return normalizeGraphRow(await qGetDecisionGraph(id)); } catch { return null; }
    },
    async getDecisionGraphByAnalysis(analysisId: number): Promise<OperatorDecisionGraphRow | null> {
      try { return normalizeGraphRow(await qGetDecisionGraphByAnalysis(analysisId)); } catch { return null; }
    },
    async getDecisionGraphBySetup(setupId: number): Promise<OperatorDecisionGraphRow | null> {
      try { return normalizeGraphRow(await qGetDecisionGraphBySetup(setupId)); } catch { return null; }
    },
    async listDecisionGraphs(opts: { symbol?: string; limit?: number }): Promise<OperatorDecisionGraphSummary[]> {
      try {
        const rows = await qListRecentDecisionGraphs(opts);
        return rows.map((r) => normalizeGraphSummary(r));
      } catch { return []; }
    },
    async listPendingAtlasSetups(opts: { symbol?: string; limit?: number }): Promise<OperatorSetupRow[]> {
      const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
      try {
        const params: unknown[] = [];
        let where = "payload->>'atlas' = 'true'"
          + " AND COALESCE(payload->>'cancelled','') <> 'true'"
          + " AND COALESCE(payload->>'triggered','') <> 'true'"
          + " AND COALESCE(payload->>'expired','')   <> 'true'";
        if (opts.symbol) {
          params.push(opts.symbol);
          where += " AND symbol = $" + params.length;
        }
        params.push(limit);
        const { rows } = await getPool().query(
          "SELECT id, symbol, ts, grade, direction, entry, stop, target, rr, trade_class, payload"
          + " FROM setups WHERE " + where
          + " ORDER BY ts DESC LIMIT $" + params.length,
          params,
        );
        return rows.map(mapSetupRow);
      } catch { return []; }
    },
  };
}

function toIso(ts: unknown): string {
  if (ts instanceof Date) return ts.toISOString();
  if (typeof ts === "string") return ts;
  return new Date().toISOString();
}

function maskApiKey(key: string): string {
  if (!key) return "••••";
  const last4 = key.length >= 4 ? key.slice(-4) : key;
  return "••••" + last4;
}

function rowToUi(r: TdApiKeyRow): TdKeyRow {
  return {
    id: r.id,
    label: r.label,
    apiKeyHint: maskApiKey(r.api_key),
    enabled: r.enabled,
    ratePerMin: r.rate_per_min,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function liveStatusFrom(s: ReturnType<typeof keyPool.snapshot>[number] | undefined): TdKeyLiveStatus | null {
  if (!s) return null;
  return {
    capacity: s.capacity,
    available: s.available,
    inFlight: s.inFlight,
    coolUntil: s.coolUntil,
    lastErrorAt: s.lastErrorAt,
    lastErrorMsg: s.lastErrorMsg,
    usedThisMinute: s.usedThisMinute,
    totalCredits: s.totalCredits,
    totalRequests: s.totalRequests,
    totalRateLimited: s.totalRateLimited,
    totalErrors: s.totalErrors,
  };
}

function normalizeGraphSummary(r: DecisionGraphRow): OperatorDecisionGraphSummary {
  return {
    id: r.id,
    analysis_id: r.analysis_id,
    setup_id: r.setup_id ?? null,
    symbol: r.symbol,
    ts: toIso(r.ts),
    profile: r.profile,
    entry_tf: r.entry_tf,
    final_verdict: r.final_verdict,
    aborted_at: r.aborted_at ?? null,
    abort_reason: r.abort_reason ?? null,
    steps_completed: r.steps_completed,
    total_steps: r.total_steps,
    total_ms: r.total_ms,
    run_id: r.run_id ?? null,
  };
}

function normalizeGraphRow(r: DecisionGraphRow | null): OperatorDecisionGraphRow | null {
  if (!r) return null;
  return {
    ...normalizeGraphSummary(r),
    nodes: r.nodes ?? [],
    edges: r.edges ?? [],
    step_traces: r.step_traces ?? [],
    gate_log: r.gate_log ?? [],
    scores: r.scores ?? null,
    summary: r.summary ?? null,
  };
}
