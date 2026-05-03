/**
 * Demo for the operator UI. Mounts the operator HTTP server with an in-memory
 * mock WorkerControl so the dashboard renders end-to-end without a live
 * scheduler, Postgres, or Redis.
 *
 *   npx tsx scripts/demo-operator-ui.ts
 *
 * Then open http://localhost:9112/
 */
import { startOperatorServer, stopOperatorServer } from "../src/worker/operator/server.js";
import type {
  WorkerControl, OperatorStatus, OperatorSymbolRow,
  OperatorAnalysisRow, OperatorSetupRow, OperatorHealth,
  OperatorDecisionGraphRow, OperatorDecisionGraphSummary,
  TdKeysControl,
} from "../src/worker/operator/types.js";
import type { TickReport } from "../src/worker/tick.js";
import type { BackfillReport } from "../src/ingest/backfill.js";

const startedAt = Date.now();

function ago(ms: number): number { return Date.now() - ms; }

const SYMBOLS = ["EUR/USD", "GBP/USD", "USD/JPY", "AUD/USD", "XAU/USD"];

const SEED_ROWS: OperatorSymbolRow[] = [
  { symbol: "EUR/USD", verdict: "TRADE", grade: "A+", score: 92, tradeClass: "swing", htfBias: "bullish", fetched: 4, ingested: 2, skipped: false, durationMs: 312, at: ago(8_000) },
  { symbol: "GBP/USD", verdict: "TRADE", grade: "B",  score: 71, tradeClass: "intraday", htfBias: "bullish", fetched: 3, ingested: 1, skipped: false, durationMs: 287, at: ago(11_000) },
  { symbol: "USD/JPY", verdict: "NO_TRADE", grade: null, score: 41, tradeClass: null, htfBias: "neutral",  fetched: 2, ingested: 0, skipped: false, durationMs: 198, at: ago(15_000), reason: "score below threshold" },
  { symbol: "AUD/USD", verdict: "gate_blocked", grade: null, score: null, tradeClass: null, htfBias: "bearish", fetched: 5, ingested: 1, skipped: false, durationMs: 256, at: ago(22_000), reason: "Step 11 risk gate: stop too wide" },
  { symbol: "XAU/USD", verdict: "error", grade: null, score: null, tradeClass: null, htfBias: null, fetched: 0, ingested: 0, skipped: false, durationMs: 84, at: ago(45_000), error: "twelvedata 429: rate limited" },
];

function mkAnalysis(symbol: string, id: number, ageMs: number, payload: Record<string, unknown>): OperatorAnalysisRow {
  return {
    id, symbol, ts: new Date(Date.now() - ageMs).toISOString(),
    profile: "default", verdict: payload.verdict as string,
    grade: (payload.grade as string | null) ?? null,
    score: (payload.score as number | null) ?? null,
    trade_class: (payload.tradeClass as string | null) ?? null,
    htf_bias: (payload.htfBias as string | null) ?? null,
    payload,
  };
}

function pipelineTrace(verdict: string, abortStep?: number): Array<Record<string, unknown>> {
  const STEPS = [
    "Multi-Symbol Scan", "Data Validation", "Pre-Flight Checks", "Foundation",
    "Market Structure", "Advanced Structure", "Zone Detection", "Liquidity",
    "Volume / Momentum", "Entry Signals", "Entry Confirmation", "Risk Calc",
    "Execution Safety", "Scoring / Verdict", "Trade Execution", "Trade Management",
    "Post-Trade Review",
  ];
  return STEPS.map((name, i) => {
    let status: string = "pass";
    let reason: string | undefined;
    if (abortStep != null && i === abortStep) { status = "fail"; reason = "Gate failed: stop loss > 1.2× ATR"; }
    else if (abortStep != null && i > abortStep) { status = "skip"; }
    else if (verdict === "NO_TRADE" && i === STEPS.length - 4) { status = "warn"; reason = "Score below TRADE threshold"; }
    return { step: i, name, status, ms: 5 + Math.floor(Math.random() * 60), reason };
  });
}

const ANALYSES_BY_SYMBOL: Record<string, OperatorAnalysisRow[]> = {
  "EUR/USD": [
    mkAnalysis("EUR/USD", 101, 8_000, {
      verdict: "TRADE", grade: "A+", score: 92, tradeClass: "swing", htfBias: "bullish",
      summary: { entry: 1.0876, stopLoss: 1.0852, takeProfit1: 1.0928, riskRewardRatio: 2.17, setupScore: 92 },
      pipelineTrace: pipelineTrace("TRADE"),
    }),
    mkAnalysis("EUR/USD", 99, 5 * 60_000, {
      verdict: "NO_TRADE", grade: null, score: 48, tradeClass: null, htfBias: "bullish",
      summary: { setupScore: 48 },
      pipelineTrace: pipelineTrace("NO_TRADE"),
    }),
  ],
  "GBP/USD": [
    mkAnalysis("GBP/USD", 100, 11_000, {
      verdict: "TRADE", grade: "B", score: 71, tradeClass: "intraday", htfBias: "bullish",
      summary: { entry: 1.2641, stopLoss: 1.2622, takeProfit1: 1.2683, riskRewardRatio: 2.21, setupScore: 71 },
      pipelineTrace: pipelineTrace("TRADE"),
    }),
  ],
  "USD/JPY": [
    mkAnalysis("USD/JPY", 98, 15_000, {
      verdict: "NO_TRADE", grade: null, score: 41, tradeClass: null, htfBias: "neutral",
      summary: { setupScore: 41 },
      pipelineTrace: pipelineTrace("NO_TRADE"),
    }),
  ],
  "AUD/USD": [
    mkAnalysis("AUD/USD", 97, 22_000, {
      verdict: "gate_blocked", grade: null, score: null, tradeClass: null, htfBias: "bearish",
      abortedAt: 11, abortReason: "Risk gate: stop loss exceeds 1.2× ATR(14)",
      pipelineTrace: pipelineTrace("gate_blocked", 11),
    }),
  ],
  "XAU/USD": [
    mkAnalysis("XAU/USD", 96, 45_000, {
      verdict: "error", grade: null, score: null, tradeClass: null, htfBias: null,
      pipelineTrace: pipelineTrace("error", 1),
    }),
  ],
};

const SETUPS_BY_SYMBOL: Record<string, OperatorSetupRow[]> = {
  "EUR/USD": [
    { id: 21, symbol: "EUR/USD", ts: new Date(Date.now() - 8_000).toISOString(), grade: "A+", direction: "long", entry: 1.0876, stop: 1.0852, target: 1.0928, rr: 2.17, trade_class: "swing", payload: null },
    { id: 18, symbol: "EUR/USD", ts: new Date(Date.now() - 6 * 3600_000).toISOString(), grade: "A", direction: "short", entry: 1.0902, stop: 1.0921, target: 1.0864, rr: 2.0, trade_class: "swing", payload: null },
  ],
  "GBP/USD": [
    { id: 20, symbol: "GBP/USD", ts: new Date(Date.now() - 11_000).toISOString(), grade: "B", direction: "long", entry: 1.2641, stop: 1.2622, target: 1.2683, rr: 2.21, trade_class: "intraday", payload: null },
  ],
};

/* ── Seed decision graphs ──────────────────────────────────────────────── */

const STEP_META = [
  { step: 1,  name: "Data Validation",     phase: "VALIDATE",   isGate: true  },
  { step: 2,  name: "Pre-Flight Checks",   phase: "PRE_FLIGHT", isGate: true  },
  { step: 3,  name: "Foundation Analysis", phase: "FOUNDATION", isGate: false },
  { step: 4,  name: "Market Structure",    phase: "STRUCTURE",  isGate: false },
  { step: 5,  name: "Advanced Structure",  phase: "ADVANCED",   isGate: false },
  { step: 6,  name: "Zone Detection",      phase: "ZONES",      isGate: false },
  { step: 7,  name: "Liquidity Analysis",  phase: "LIQUIDITY",  isGate: false },
  { step: 8,  name: "Volume & Momentum",   phase: "MOMENTUM",   isGate: false },
  { step: 9,  name: "Entry Signals",       phase: "SIGNALS",    isGate: false },
  { step: 10, name: "Entry Confirmation",  phase: "CONFIRM",    isGate: true  },
  { step: 11, name: "Risk Calculation",    phase: "RISK",       isGate: true  },
  { step: 12, name: "Execution Safety",    phase: "SAFETY",     isGate: true  },
  { step: 13, name: "Scoring & Verdict",   phase: "VERDICT",    isGate: true  },
  { step: 14, name: "Trade Execution",     phase: "EXECUTE",    isGate: false },
];

interface SeedStep {
  step: number;
  status: "passed" | "warned" | "gate_blocked" | "failed" | "skipped";
  durationMs: number;
  toolsUsed?: string[];
  reason?: string;
  highlights?: Record<string, unknown>;
}

function buildGraph(opts: {
  analysisId: number;
  setupId: number | null;
  symbol: string;
  profile: string;
  entryTf: string;
  finalVerdict: string;
  steps: SeedStep[];
  abortedAt?: string;
  abortReason?: string;
  scores: { finalScore: number | null; confluenceCount: number | null; contributions?: Array<{ factor: string; weight?: number; value?: number }> };
  summary?: Record<string, unknown>;
  tsAgoMs: number;
}): OperatorDecisionGraphRow {
  const stepIndex = new Map(STEP_META.map((s) => [s.step, s]));
  const nodes: Array<Record<string, unknown>> = [
    { id: "start", label: "Start", step: 0, phase: "INIT", isGate: false, status: "passed", durationMs: 0, toolsUsed: [] },
  ];
  const stepTraces: Array<Record<string, unknown>> = [];
  const gateLog: Array<Record<string, unknown>> = [];
  let totalMs = 0;
  let stepsCompleted = 0;
  for (const s of opts.steps) {
    const meta = stepIndex.get(s.step);
    if (!meta) continue;
    const node = {
      id: "step-" + s.step,
      label: meta.name,
      step: s.step,
      phase: meta.phase,
      isGate: meta.isGate,
      status: s.status,
      durationMs: s.durationMs,
      toolsUsed: s.toolsUsed ?? [],
      reason: s.reason,
      highlights: s.highlights ?? {},
    };
    nodes.push(node);
    stepTraces.push({
      step: s.step,
      name: meta.name,
      phase: meta.phase,
      isGate: meta.isGate,
      status: s.status,
      durationMs: s.durationMs,
      toolsUsed: s.toolsUsed ?? [],
      gateResult: meta.isGate ? { passed: s.status === "passed", reason: s.reason } : undefined,
    });
    if (meta.isGate) {
      gateLog.push({
        step: s.step,
        name: meta.name,
        passed: s.status === "passed",
        reason: s.reason,
      });
    }
    totalMs += s.durationMs;
    if (s.status === "passed" || s.status === "warned") stepsCompleted++;
  }
  nodes.push({ id: "end", label: opts.finalVerdict, step: 999, phase: "END", isGate: false, status: opts.finalVerdict === "TRADE" ? "passed" : (opts.finalVerdict === "gate_blocked" ? "gate_blocked" : "failed"), durationMs: 0, toolsUsed: [] });

  const edges: Array<Record<string, unknown>> = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    const from = nodes[i];
    const to = nodes[i + 1];
    const isAbort = (to.id === "end") && (opts.abortedAt != null);
    edges.push({ from: from.id, to: to.id, kind: isAbort ? "abort" : "next" });
  }

  return {
    id: opts.analysisId * 10 + 1,
    analysis_id: opts.analysisId,
    setup_id: opts.setupId,
    symbol: opts.symbol,
    ts: new Date(Date.now() - opts.tsAgoMs).toISOString(),
    profile: opts.profile,
    entry_tf: opts.entryTf,
    final_verdict: opts.finalVerdict,
    aborted_at: opts.abortedAt ?? null,
    abort_reason: opts.abortReason ?? null,
    steps_completed: stepsCompleted,
    total_steps: STEP_META.length,
    total_ms: totalMs,
    run_id: "demo-" + opts.analysisId,
    nodes,
    edges,
    step_traces: stepTraces,
    gate_log: gateLog,
    scores: opts.scores,
    summary: opts.summary ?? null,
  };
}

const TRADE_STEPS_EURUSD: SeedStep[] = [
  { step: 1,  status: "passed", durationMs: 18,  toolsUsed: ["validateSeries"], highlights: { bars: 480, gaps: 0 } },
  { step: 2,  status: "passed", durationMs: 12,  toolsUsed: ["sessionGate"], highlights: { session: "London", spread: 0.6 } },
  { step: 3,  status: "passed", durationMs: 24,  toolsUsed: ["computeATR", "trendBias"], highlights: { atr: 0.00072, trend: "up" } },
  { step: 4,  status: "passed", durationMs: 31,  toolsUsed: ["bos", "choch"], highlights: { bos: "bullish", choch: 0 } },
  { step: 5,  status: "passed", durationMs: 27,  toolsUsed: ["liquiditySweep"], highlights: { sweep: "low_taken" } },
  { step: 6,  status: "passed", durationMs: 36,  toolsUsed: ["orderBlocks", "fvg"], highlights: { obCount: 2, fvgCount: 1 } },
  { step: 7,  status: "passed", durationMs: 22,  toolsUsed: ["liqPools"], highlights: { pools: 3 } },
  { step: 8,  status: "passed", durationMs: 18,  toolsUsed: ["volumeProfile", "rsi"], highlights: { rsi: 58, vol: "above_avg" } },
  { step: 9,  status: "passed", durationMs: 41,  toolsUsed: ["entryPattern", "candleConfirm"], highlights: { pattern: "bull_engulf" } },
  { step: 10, status: "passed", durationMs: 14,  toolsUsed: ["confirmation"], highlights: { confluence: 5 } },
  { step: 11, status: "passed", durationMs: 19,  toolsUsed: ["positionSizer"], highlights: { rr: 2.17, risk: 0.5 } },
  { step: 12, status: "passed", durationMs: 11,  toolsUsed: ["safetyChecks"], highlights: { ok: true } },
  { step: 13, status: "passed", durationMs: 26,  toolsUsed: ["scoreSetup"], highlights: { score: 92, grade: "A+" } },
  { step: 14, status: "passed", durationMs: 33,  toolsUsed: ["emitSetup"], highlights: { setupId: 21 } },
];

const BLOCKED_STEPS_AUDUSD: SeedStep[] = [
  { step: 1,  status: "passed", durationMs: 16, toolsUsed: ["validateSeries"], highlights: { bars: 480 } },
  { step: 2,  status: "passed", durationMs: 11, toolsUsed: ["sessionGate"], highlights: { session: "Sydney", spread: 1.4 } },
  { step: 3,  status: "passed", durationMs: 22, toolsUsed: ["computeATR", "trendBias"], highlights: { atr: 0.00098, trend: "down" } },
  { step: 4,  status: "passed", durationMs: 28, toolsUsed: ["bos"], highlights: { bos: "bearish" } },
  { step: 5,  status: "passed", durationMs: 25, toolsUsed: ["liquiditySweep"], highlights: { sweep: "none" } },
  { step: 6,  status: "passed", durationMs: 30, toolsUsed: ["orderBlocks"], highlights: { obCount: 1 } },
  { step: 7,  status: "passed", durationMs: 21, toolsUsed: ["liqPools"], highlights: { pools: 2 } },
  { step: 8,  status: "passed", durationMs: 17, toolsUsed: ["rsi"], highlights: { rsi: 42 } },
  { step: 9,  status: "warned", durationMs: 38, toolsUsed: ["entryPattern"], reason: "weak signal — single confirmation only", highlights: { pattern: "pin_bar" } },
  { step: 10, status: "passed", durationMs: 13, toolsUsed: ["confirmation"], highlights: { confluence: 2 } },
  { step: 11, status: "gate_blocked", durationMs: 15, toolsUsed: ["positionSizer"], reason: "Stop loss 1.4× ATR(14) exceeds the 1.2× cap", highlights: { stopATR: 1.4, cap: 1.2 } },
];

const ERROR_STEPS_XAUUSD: SeedStep[] = [
  { step: 1, status: "failed", durationMs: 84, toolsUsed: ["fetchOHLC"], reason: "twelvedata 429: rate limited", highlights: { provider: "twelvedata", status: 429 } },
];

const GRAPHS_BY_ANALYSIS: Record<number, OperatorDecisionGraphRow> = {};
const GRAPHS_BY_SETUP: Record<number, OperatorDecisionGraphRow> = {};
const GRAPHS_LIST: OperatorDecisionGraphRow[] = [];

function seedGraph(g: OperatorDecisionGraphRow): void {
  GRAPHS_BY_ANALYSIS[g.analysis_id] = g;
  if (g.setup_id != null) GRAPHS_BY_SETUP[g.setup_id] = g;
  GRAPHS_LIST.push(g);
}

seedGraph(buildGraph({
  analysisId: 101, setupId: 21, symbol: "EUR/USD",
  profile: "default", entryTf: "1h", finalVerdict: "TRADE",
  steps: TRADE_STEPS_EURUSD, tsAgoMs: 8_000,
  scores: {
    finalScore: 92, confluenceCount: 5,
    contributions: [
      { factor: "HTF bias aligned", weight: 1, value: 20 },
      { factor: "Order block + FVG confluence", weight: 1, value: 18 },
      { factor: "Liquidity sweep at zone", weight: 1, value: 18 },
      { factor: "RSI not overextended", weight: 1, value: 12 },
      { factor: "Bullish engulfing close", weight: 1, value: 14 },
      { factor: "RR ≥ 2.0 with conservative stop", weight: 1, value: 10 },
    ],
  },
  summary: { entry: 1.0876, stopLoss: 1.0852, takeProfit1: 1.0928, riskRewardRatio: 2.17, setupScore: 92 },
}));

seedGraph(buildGraph({
  analysisId: 100, setupId: 20, symbol: "GBP/USD",
  profile: "default", entryTf: "1h", finalVerdict: "TRADE",
  steps: TRADE_STEPS_EURUSD.map((s) => ({ ...s, durationMs: s.durationMs + 2 })),
  tsAgoMs: 11_000,
  scores: {
    finalScore: 71, confluenceCount: 3,
    contributions: [
      { factor: "HTF bias aligned", weight: 1, value: 18 },
      { factor: "Order block confluence", weight: 1, value: 16 },
      { factor: "RR ≥ 2.0", weight: 1, value: 14 },
    ],
  },
  summary: { entry: 1.2641, stopLoss: 1.2622, takeProfit1: 1.2683, riskRewardRatio: 2.21, setupScore: 71 },
}));

seedGraph(buildGraph({
  analysisId: 97, setupId: null, symbol: "AUD/USD",
  profile: "default", entryTf: "1h", finalVerdict: "gate_blocked",
  steps: BLOCKED_STEPS_AUDUSD,
  abortedAt: "step:11", abortReason: "Risk gate: stop loss exceeds 1.2× ATR(14)",
  tsAgoMs: 22_000,
  scores: { finalScore: null, confluenceCount: 2 },
}));

seedGraph(buildGraph({
  analysisId: 96, setupId: null, symbol: "XAU/USD",
  profile: "default", entryTf: "1h", finalVerdict: "error",
  steps: ERROR_STEPS_XAUUSD,
  abortedAt: "step:1", abortReason: "twelvedata 429: rate limited",
  tsAgoMs: 45_000,
  scores: { finalScore: null, confluenceCount: null },
}));

function summaryOf(g: OperatorDecisionGraphRow): OperatorDecisionGraphSummary {
  return {
    id: g.id, analysis_id: g.analysis_id, setup_id: g.setup_id,
    symbol: g.symbol, ts: g.ts, profile: g.profile, entry_tf: g.entry_tf,
    final_verdict: g.final_verdict, aborted_at: g.aborted_at, abort_reason: g.abort_reason,
    steps_completed: g.steps_completed, total_steps: g.total_steps, total_ms: g.total_ms,
    run_id: g.run_id,
  };
}

const subscribers: Array<() => void> = [];
let paused = false;
let tickCount = 12_847;

const control: WorkerControl = {
  getStatus(): OperatorStatus {
    return {
      running: true, paused,
      startedAt, uptimeMs: Date.now() - startedAt,
      intervalMs: 60_000, maxConcurrency: 3, profile: "default",
      symbols: SYMBOLS, tickCount, errorCount: 7,
      lastTickAt: Date.now() - 8_000,
      lastBatchMs: 312,
      nextTickAt: Date.now() + 38_000,
    };
  },
  getSymbolRows(): OperatorSymbolRow[] { return SEED_ROWS; },
  getSymbolDetail(sym: string) {
    const row = SEED_ROWS.find((r) => r.symbol === sym);
    if (!row) return null;
    const recentAnalyses = ANALYSES_BY_SYMBOL[sym] ?? [];
    return {
      row,
      latestAnalysis: recentAnalyses[0] ?? null,
      recentAnalyses,
      recentSetups: SETUPS_BY_SYMBOL[sym] ?? [],
    };
  },
  getAnalysisById(id: number): OperatorAnalysisRow | null {
    for (const list of Object.values(ANALYSES_BY_SYMBOL)) {
      for (const a of list) if (a.id === id) return a;
    }
    return null;
  },
  getRecentSetups(_limit: number): OperatorSetupRow[] {
    return Object.values(SETUPS_BY_SYMBOL).flat().sort((a, b) => b.ts.localeCompare(a.ts));
  },
  getHealth(): OperatorHealth {
    return { ok: true, db: "ok", redis: "ok", scheduler: paused ? "paused" : "running" };
  },
  pause(): void { paused = true; emit(); },
  resume(): void { paused = false; emit(); },
  async tickNow(symbol: string): Promise<TickReport> {
    tickCount++;
    const row = SEED_ROWS.find((r) => r.symbol === symbol);
    if (row) row.at = Date.now();
    emit();
    return {
      symbol, fetched: 1, ingested: 1, skipped: false,
      verdict: row?.verdict ?? "TRADE", grade: row?.grade ?? "A",
      score: row?.score ?? 80, tradeClass: row?.tradeClass ?? "swing",
      htfBias: row?.htfBias ?? "bullish", durationMs: 240,
    };
  },
  subscribe(cb: () => void): () => void {
    subscribers.push(cb);
    return () => { const i = subscribers.indexOf(cb); if (i >= 0) subscribers.splice(i, 1); };
  },
  async backfillSymbol(symbol: string, opts?: { days?: number; force?: boolean }): Promise<BackfillReport[]> {
    return [{ symbol, tf: "1h", added: opts?.force ? 720 : 12, skipped: false, reason: opts?.force ? "force" : "gap" }];
  },
  tdKeys: stubTdKeys(),
  getDecisionGraph(id: number): OperatorDecisionGraphRow | null {
    return GRAPHS_LIST.find((g) => g.id === id) ?? null;
  },
  getDecisionGraphByAnalysis(analysisId: number): OperatorDecisionGraphRow | null {
    return GRAPHS_BY_ANALYSIS[analysisId] ?? null;
  },
  getDecisionGraphBySetup(setupId: number): OperatorDecisionGraphRow | null {
    return GRAPHS_BY_SETUP[setupId] ?? null;
  },
  listDecisionGraphs(opts: { symbol?: string; limit?: number }): OperatorDecisionGraphSummary[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
    const filtered = opts.symbol ? GRAPHS_LIST.filter((g) => g.symbol === opts.symbol) : GRAPHS_LIST;
    return filtered.slice(0, limit).map(summaryOf);
  },
};

function emit(): void { for (const cb of subscribers) try { cb(); } catch { /* swallow */ } }

// Drift the scheduler's "next tick" countdown so the UI feels alive.
setInterval(emit, 1500);

const port = Number(process.env.OP_DEMO_PORT ?? 9112);
startOperatorServer({ port, control }).then(({ port: actual }) => {
  // eslint-disable-next-line no-console
  console.log("operator demo: http://localhost:" + actual + "/");
}).catch((err) => {
  // eslint-disable-next-line no-console
  console.error("operator demo failed", err);
  process.exit(1);
});

process.on("SIGINT", () => { void stopOperatorServer().then(() => process.exit(0)); });

function stubTdKeys(): TdKeysControl {
  type Store = {
    id: number; label: string; apiKey: string; enabled: boolean; ratePerMin: number;
    createdAt: string; updatedAt: string;
  };
  const rows: Store[] = [];
  let nextId = 1;
  function mask(k: string): string {
    var tail = k.length >= 4 ? k.slice(-4) : k;
    return "••••" + tail;
  }
  function toRow(r: Store) {
    return {
      id: r.id, label: r.label, apiKeyHint: mask(r.apiKey),
      enabled: r.enabled, ratePerMin: r.ratePerMin,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    };
  }
  function statusFor(r: Store) {
    return {
      capacity: r.ratePerMin,
      available: r.enabled ? Math.max(0, r.ratePerMin - Math.floor(Math.random() * 3)) : 0,
      inFlight: 0,
      coolUntil: null,
      lastErrorAt: null,
      lastErrorMsg: null,
      usedThisMinute: r.enabled ? Math.floor(Math.random() * 3) : 0,
      totalCredits: r.enabled ? Math.floor(Math.random() * 200) + 50 : 0,
      totalRequests: r.enabled ? Math.floor(Math.random() * 80) + 20 : 0,
      totalRateLimited: 0,
      totalErrors: 0,
    };
  }
  // Seed two demo keys so the section is meaningful on first render.
  const now = new Date().toISOString();
  rows.push({
    id: nextId++, label: "primary", apiKey: "td_seed_primary_demo_AAAA",
    enabled: true, ratePerMin: 8, createdAt: now, updatedAt: now,
  });
  rows.push({
    id: nextId++, label: "secondary", apiKey: "td_seed_secondary_demo_BBBB",
    enabled: false, ratePerMin: 5, createdAt: now, updatedAt: now,
  });
  return {
    async list() {
      return rows.map((r) => ({ ...toRow(r), status: statusFor(r) }));
    },
    async create(input) {
      if (!input || !input.label || !input.apiKey) {
        throw new Error("label and apiKey required");
      }
      var ts = new Date().toISOString();
      var rec: Store = {
        id: nextId++, label: String(input.label), apiKey: String(input.apiKey),
        enabled: input.enabled !== false,
        ratePerMin: Number(input.ratePerMin) > 0 ? Number(input.ratePerMin) : 8,
        createdAt: ts, updatedAt: ts,
      };
      rows.push(rec);
      return toRow(rec);
    },
    async update(id, patch) {
      var r = rows.find((x) => x.id === id);
      if (!r) return null;
      if (patch.label != null) r.label = String(patch.label);
      if (patch.apiKey != null) r.apiKey = String(patch.apiKey);
      if (patch.enabled != null) r.enabled = !!patch.enabled;
      if (patch.ratePerMin != null && Number(patch.ratePerMin) > 0) r.ratePerMin = Number(patch.ratePerMin);
      r.updatedAt = new Date().toISOString();
      return toRow(r);
    },
    async remove(id) {
      var i = rows.findIndex((x) => x.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    async test(id) {
      var r = rows.find((x) => x.id === id);
      if (!r) return { ok: false, msg: "not_found" };
      if (!r.enabled) return { ok: false, msg: "disabled" };
      return { ok: true, plan: "Free", creditsUsed: 12, creditsLimit: 800 };
    },
    async testRaw(apiKey) {
      if (!apiKey || apiKey.length < 6) return { ok: false, msg: "key too short" };
      return { ok: true, plan: "Free", creditsUsed: 0, creditsLimit: 800 };
    },
    snapshot() { return rows.map((r) => ({ id: r.id, label: r.label, ...statusFor(r) })) as never; },
    async usage() { return []; },
    async usageSummary() {
      var enabled = rows.filter((r) => r.enabled).length;
      return {
        creditsUsed: enabled * 47,
        requests: enabled * 23,
        rateLimited: 0,
        errors: 0,
      };
    },
  };
}
