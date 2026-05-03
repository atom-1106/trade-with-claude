#!/usr/bin/env tsx
/**
 * Standalone operator UI demo — boots ONLY the dashboard server with an
 * in-memory mock control. Lets you preview the UI (including the new
 * Backfill button) without DBs, scheduler, or TwelveData.
 *
 *   npx tsx scripts/operator-demo.ts
 *   → http://localhost:9102/
 */
import { startOperatorServer } from "../src/worker/operator/server.js";
import type {
  WorkerControl,
  OperatorStatus,
  OperatorSymbolRow,
  OperatorAnalysisRow,
  OperatorSetupRow,
  OperatorHealth,
  TdKeyRow,
  TdKeyRowWithStatus,
  TdKeysControl,
  KeyStatus,
} from "../src/worker/operator/types.js";
import type { TickReport } from "../src/worker/tick.js";
import type { BackfillReport } from "../src/ingest/backfill.js";

const t0 = Date.now();
const SYMBOLS = ["EUR/USD", "GBP/USD", "USD/JPY", "XAU/USD", "BTC/USD"];

const subscribers: Array<() => void> = [];

function makeMockTdKeys(): TdKeysControl {
  type Row = { id: number; label: string; apiKey: string; enabled: boolean; ratePerMin: number; createdAt: number; updatedAt: number; usedThisMinute: number; totalCredits: number; totalRequests: number };
  const rows: Row[] = [
    { id: 1, label: "primary",   apiKey: "demo-AAAA-1111-aaaa", enabled: true,  ratePerMin: 8,  createdAt: t0, updatedAt: t0, usedThisMinute: 3, totalCredits: 412, totalRequests: 412 },
    { id: 2, label: "secondary", apiKey: "demo-BBBB-2222-bbbb", enabled: true,  ratePerMin: 8,  createdAt: t0, updatedAt: t0, usedThisMinute: 1, totalCredits: 87,  totalRequests: 87  },
    { id: 3, label: "paid-pro",  apiKey: "demo-CCCC-3333-cccc", enabled: false, ratePerMin: 55, createdAt: t0, updatedAt: t0, usedThisMinute: 0, totalCredits: 0,   totalRequests: 0   },
  ];
  let nextId = 4;
  function mask(k: string): string { return "••••" + (k.length >= 4 ? k.slice(-4) : k); }
  function uiRow(r: Row): TdKeyRow {
    return { id: r.id, label: r.label, apiKeyHint: mask(r.apiKey), enabled: r.enabled, ratePerMin: r.ratePerMin, createdAt: new Date(r.createdAt).toISOString(), updatedAt: new Date(r.updatedAt).toISOString() };
  }
  function status(r: Row): KeyStatus {
    return { id: r.id, label: r.label, enabled: r.enabled, ratePerMin: r.ratePerMin, capacity: r.ratePerMin, available: Math.max(0, r.ratePerMin - r.usedThisMinute), inFlight: 0, coolUntil: null, lastErrorAt: null, lastErrorMsg: null, usedThisMinute: r.usedThisMinute, totalCredits: r.totalCredits, totalRequests: r.totalRequests, totalRateLimited: 0, totalErrors: 0 };
  }
  function notify(): void { for (const cb of subscribers) try { cb(); } catch { /* ignore */ } }
  return {
    async list(): Promise<TdKeyRowWithStatus[]> {
      return rows.map((r) => ({ ...uiRow(r), status: r.enabled ? status(r) : null }));
    },
    async create(input) {
      const row: Row = { id: nextId++, label: input.label, apiKey: input.apiKey, enabled: input.enabled !== false, ratePerMin: input.ratePerMin ?? 8, createdAt: Date.now(), updatedAt: Date.now(), usedThisMinute: 0, totalCredits: 0, totalRequests: 0 };
      rows.push(row); notify(); return uiRow(row);
    },
    async update(id, patch) {
      const r = rows.find((x) => x.id === id); if (!r) return null;
      if (patch.label !== undefined) r.label = patch.label;
      if (patch.apiKey !== undefined) r.apiKey = patch.apiKey;
      if (patch.enabled !== undefined) r.enabled = patch.enabled;
      if (patch.ratePerMin !== undefined) r.ratePerMin = patch.ratePerMin;
      r.updatedAt = Date.now();
      notify(); return uiRow(r);
    },
    async remove(id) { const i = rows.findIndex((x) => x.id === id); if (i < 0) return false; rows.splice(i, 1); notify(); return true; },
    async test(id) { const r = rows.find((x) => x.id === id); if (!r) return { ok: false, msg: "not found" }; return { ok: true, plan: "Free", creditsUsed: r.totalCredits, creditsLimit: 800 }; },
    async testRaw(_apiKey) { return { ok: true, plan: "Free", creditsUsed: 0, creditsLimit: 800 }; },
    snapshot() { return rows.map(status); },
    async usage(id, sinceMs) {
      const r = rows.find((x) => x.id === id); if (!r) return [];
      const buckets: { bucketTs: string; creditsUsed: number; requests: number; rateLimited: number; errors: number }[] = [];
      const minute = 60_000;
      const startMin = Math.floor(sinceMs / minute) * minute;
      const now = Date.now();
      for (let t = startMin; t <= now; t += minute) {
        const c = Math.max(0, Math.round(Math.sin(t / minute / 7 + r.id) * 2 + 2));
        buckets.push({ bucketTs: new Date(t).toISOString(), creditsUsed: c, requests: c, rateLimited: 0, errors: 0 });
      }
      return buckets;
    },
    async usageSummary(_sinceMs, id) {
      const subset = id ? rows.filter((x) => x.id === id) : rows;
      const creditsUsed = subset.reduce((a, r) => a + r.totalCredits, 0);
      const requests = subset.reduce((a, r) => a + r.totalRequests, 0);
      return { creditsUsed, requests, rateLimited: 0, errors: 0 };
    },
  };
}
const state = {
  paused: false,
  tickCount: 0,
  rows: new Map<string, OperatorSymbolRow>(),
};

function rand<T>(arr: T[]): T { return arr[Math.floor(Math.random() * arr.length)]; }

function seedRow(sym: string): OperatorSymbolRow {
  const verdict = rand(["TRADE", "WATCH", "SKIP", "TRADE", "WATCH"]);
  const grade = verdict === "TRADE" ? rand(["A", "A", "B", "B+"]) : verdict === "WATCH" ? rand(["B", "C", "C+"]) : "F";
  return {
    symbol: sym,
    verdict,
    grade,
    score: Math.round(40 + Math.random() * 55),
    tradeClass: rand(["scalp", "swing", "position"]),
    htfBias: rand(["bullish", "bearish", "neutral"]),
    fetched: Math.floor(2 + Math.random() * 6),
    ingested: Math.floor(Math.random() * 3),
    skipped: false,
    durationMs: Math.floor(120 + Math.random() * 480),
    at: Date.now(),
  };
}
for (const s of SYMBOLS) state.rows.set(s, seedRow(s));

function notify(): void { for (const cb of subscribers) try { cb(); } catch { /* ignore */ } }

// Periodically jiggle a row so SSE updates look alive.
setInterval(() => {
  if (state.paused) return;
  const sym = rand(SYMBOLS);
  state.rows.set(sym, seedRow(sym));
  state.tickCount++;
  notify();
}, 4000);

const control: WorkerControl = {
  getStatus(): OperatorStatus {
    return {
      running: true,
      paused: state.paused,
      startedAt: t0,
      uptimeMs: Date.now() - t0,
      intervalMs: 60_000,
      maxConcurrency: 3,
      profile: "demo",
      symbols: SYMBOLS,
      tickCount: state.tickCount,
      errorCount: 0,
      lastTickAt: Date.now() - 2000,
      lastBatchMs: 320,
      nextTickAt: Date.now() + 30_000,
    };
  },
  getSymbolRows(): OperatorSymbolRow[] {
    return SYMBOLS.map((s) => state.rows.get(s) ?? seedRow(s));
  },
  getSymbolDetail(sym: string) {
    if (!SYMBOLS.includes(sym)) return null;
    const row = state.rows.get(sym) ?? seedRow(sym);
    const analysis: OperatorAnalysisRow = {
      id: 1, symbol: sym, ts: new Date().toISOString(), profile: "demo",
      verdict: row.verdict, grade: row.grade ?? null, score: row.score ?? null,
      trade_class: row.tradeClass ?? null, htf_bias: row.htfBias ?? null,
      payload: { demo: true, note: "synthetic data for UI preview" },
    };
    const setup: OperatorSetupRow = {
      id: 1, symbol: sym, ts: new Date().toISOString(), grade: row.grade ?? "B",
      direction: row.htfBias === "bearish" ? "short" : "long",
      entry: 1.0850, stop: 1.0820, target: 1.0920, rr: 2.3,
      trade_class: row.tradeClass ?? "swing", payload: null,
    };
    return { row, latestAnalysis: analysis, recentAnalyses: [analysis], recentSetups: [setup] };
  },
  getAnalysisById(id: number): OperatorAnalysisRow | null {
    return id === 1 ? {
      id: 1, symbol: SYMBOLS[0], ts: new Date().toISOString(), profile: "demo",
      verdict: "TRADE", grade: "A", score: 87, trade_class: "swing", htf_bias: "bullish", payload: null,
    } : null;
  },
  getRecentSetups(_limit: number): OperatorSetupRow[] {
    return SYMBOLS.slice(0, 3).map((s, i) => ({
      id: i + 1, symbol: s, ts: new Date(Date.now() - i * 60000).toISOString(),
      grade: rand(["A", "B", "B+"]), direction: rand(["long", "short"]),
      entry: 1.08 + i * 0.01, stop: 1.07 + i * 0.01, target: 1.10 + i * 0.01, rr: 2 + i * 0.3,
      trade_class: "swing", payload: null,
    }));
  },
  getHealth(): OperatorHealth {
    return { ok: true, db: "ok", redis: "ok", scheduler: state.paused ? "paused" : "running" };
  },
  pause(): void { state.paused = true; notify(); console.log("[demo] paused"); },
  resume(): void { state.paused = false; notify(); console.log("[demo] resumed"); },
  async tickNow(symbol: string): Promise<TickReport> {
    console.log("[demo] tick", symbol);
    state.rows.set(symbol, seedRow(symbol));
    state.tickCount++;
    notify();
    const row = state.rows.get(symbol)!;
    return {
      symbol, fetched: row.fetched, ingested: row.ingested, skipped: false,
      verdict: row.verdict, grade: row.grade ?? undefined, durationMs: row.durationMs,
    };
  },
  async backfillSymbol(symbol: string, opts?: { days?: number; force?: boolean }): Promise<BackfillReport[]> {
    const days = opts?.days ?? 30;
    const force = !!opts?.force;
    console.log("[demo] backfill", { symbol, days, force });
    // Fake a short delay so the toast spinner is visible.
    await new Promise((r) => setTimeout(r, 800));
    return [
      { symbol, tf: "1h", added: force ? 720 : 12, skipped: false, reason: force ? "force" : "gap" },
      { symbol, tf: "4h", added: force ? 180 : 3, skipped: false, reason: force ? "force" : "gap" },
      { symbol, tf: "1day", added: force ? 30 : 0, skipped: !force, reason: force ? "force" : "current" },
    ];
  },
  subscribe(cb: () => void): () => void {
    subscribers.push(cb);
    return () => { const i = subscribers.indexOf(cb); if (i >= 0) subscribers.splice(i, 1); };
  },
  tdKeys: makeMockTdKeys(),
};

const port = Number(process.env.WORKER_OPERATOR_PORT ?? 9102);
startOperatorServer({ port, control }).then(({ port: actual }) => {
  console.log("\n  Operator UI demo  →  http://localhost:" + actual + "/\n");
  console.log("  Try:  click Backfill on a symbol  (Shift+click for force)");
  console.log("        keyboard:  b  /  Shift+b  /  t  /  p  /  r  /  ?\n");
}).catch((err) => {
  console.error("failed to start:", err);
  process.exit(1);
});
