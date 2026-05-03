/**
 * WorkerControl is the dependency-injected boundary between the operator HTTP
 * server and whatever is driving the worker. The real implementation wraps
 * `src/worker/scheduler.ts` + DB queries; tests + the demo provide an
 * in-memory mock.
 */
import type { TickReport } from "../tick.js";
import type { BackfillReport } from "../../ingest/backfill.js";
import type { KeyStatus, ValidateResult } from "../../ingest/twelvedataKeyPool.js";

export interface OperatorStatus {
  running: boolean;
  paused: boolean;
  startedAt: number;
  uptimeMs: number;
  intervalMs: number;
  maxConcurrency: number;
  profile: string;
  symbols: string[];
  tickCount: number;
  errorCount: number;
  lastTickAt: number | null;
  lastBatchMs: number | null;
  nextTickAt: number | null;
}

export interface OperatorSymbolRow {
  symbol: string;
  verdict: string;
  grade?: string | null;
  score?: number | null;
  tradeClass?: string | null;
  htfBias?: string | null;
  fetched: number;
  ingested: number;
  skipped: boolean;
  durationMs: number;
  reason?: string;
  error?: string;
  at: number;
}

export interface OperatorAnalysisRow {
  id: number;
  symbol: string;
  ts: string;
  profile: string;
  verdict: string;
  grade: string | null;
  score: number | null;
  trade_class: string | null;
  htf_bias: string | null;
  payload: Record<string, unknown> | null;
}

export interface OperatorSetupRow {
  id: number;
  symbol: string;
  ts: string;
  grade: string;
  direction: string;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  trade_class: string | null;
  payload: Record<string, unknown> | null;
}

export interface OperatorHealth {
  ok: boolean;
  db: "ok" | "error" | "unknown";
  redis: "ok" | "error" | "unknown";
  scheduler: "running" | "paused" | "stopped";
  errors?: string[];
}

/**
 * Compact summary of a stored decision graph (no nodes/edges) used for
 * listings.
 */
export interface OperatorDecisionGraphSummary {
  id: number;
  analysis_id: number;
  setup_id: number | null;
  symbol: string;
  ts: string;
  profile: string;
  entry_tf: string;
  final_verdict: string;
  aborted_at: string | null;
  abort_reason: string | null;
  steps_completed: number;
  total_steps: number;
  total_ms: number;
  run_id: string | null;
}

/**
 * Full stored decision graph row as returned to the UI. The four big JSON
 * fields are passed through verbatim (already validated client-side by the
 * builder).
 */
export interface OperatorDecisionGraphRow extends OperatorDecisionGraphSummary {
  nodes: unknown;
  edges: unknown;
  step_traces: unknown;
  gate_log: unknown;
  scores: unknown;
  summary: unknown;
}

export interface WorkerControl {
  getStatus(): OperatorStatus;
  getSymbolRows(): OperatorSymbolRow[];
  getSymbolDetail(symbol: string): {
    row: OperatorSymbolRow | null;
    latestAnalysis: OperatorAnalysisRow | null;
    recentAnalyses: OperatorAnalysisRow[];
    recentSetups: OperatorSetupRow[];
  } | null;
  getAnalysisById(id: number): OperatorAnalysisRow | null;
  getRecentSetups(limit: number): OperatorSetupRow[];
  getHealth(): Promise<OperatorHealth> | OperatorHealth;
  pause(): void;
  resume(): void;
  tickNow(symbol: string): Promise<TickReport>;
  /**
   * Backfill historical candles for a symbol across the profile's timeframes.
   * Defaults: `days` from config (`BACKFILL_DAYS`), `force=false` (gap-fill only).
   */
  backfillSymbol(symbol: string, opts?: { days?: number; force?: boolean }): Promise<BackfillReport[]>;
  subscribe(cb: () => void): () => void;

  /** Latest decision graph for the given analysis row, or null. */
  getDecisionGraphByAnalysis?(analysisId: number): Promise<OperatorDecisionGraphRow | null> | OperatorDecisionGraphRow | null;
  /** Latest decision graph linked to the given setup row, or null. */
  getDecisionGraphBySetup?(setupId: number): Promise<OperatorDecisionGraphRow | null> | OperatorDecisionGraphRow | null;
  /** Stored graph by primary id, or null. */
  getDecisionGraph?(id: number): Promise<OperatorDecisionGraphRow | null> | OperatorDecisionGraphRow | null;
  /** Recent decision graph summaries, optionally filtered by symbol. */
  listDecisionGraphs?(opts: { symbol?: string; limit?: number }): Promise<OperatorDecisionGraphSummary[]> | OperatorDecisionGraphSummary[];

  /**
   * Atlas v2 — active armed atlas-tagged setups (not cancelled/triggered/expired).
   * Optionally filtered by symbol. Backed by the `setups` table with
   * `payload->>'atlas' = 'true'`. Sorted newest first.
   */
  listPendingAtlasSetups?(opts: { symbol?: string; limit?: number }): Promise<OperatorSetupRow[]> | OperatorSetupRow[];

  /** TwelveData multi-key pool management. */
  tdKeys: TdKeysControl;
}

/** Row as exposed to the UI — `apiKey` is masked except in `apiKeyHint`. */
export interface TdKeyRow {
  id: number;
  label: string;
  /** Always masked. Full value never leaves the server in this field. */
  apiKeyHint: string;        // "••••<last4>"
  enabled: boolean;
  ratePerMin: number;
  createdAt: string;
  updatedAt: string;
}

/** Combined row + live runtime status for the UI table. */
export interface TdKeyRowWithStatus extends TdKeyRow {
  status: TdKeyLiveStatus | null;
}

export interface TdKeyLiveStatus {
  capacity: number;
  available: number;
  inFlight: number;
  coolUntil: number | null;
  lastErrorAt: number | null;
  lastErrorMsg: string | null;
  usedThisMinute: number;
  totalCredits: number;
  totalRequests: number;
  totalRateLimited: number;
  totalErrors: number;
}

export interface TdKeyTestResult {
  ok: boolean;
  msg?: string;
  plan?: string;
  creditsUsed?: number;
  creditsLimit?: number;
}

export interface TdKeyUsageBucket {
  bucketTs: string;
  creditsUsed: number;
  requests: number;
  rateLimited: number;
  errors: number;
}

export interface TdKeyUsageSummary {
  creditsUsed: number;
  requests: number;
  rateLimited: number;
  errors: number;
}

export interface TdKeysControl {
  list(): Promise<TdKeyRowWithStatus[]>;
  create(input: { label: string; apiKey: string; enabled?: boolean; ratePerMin?: number }): Promise<TdKeyRow>;
  update(id: number, patch: { label?: string; apiKey?: string; enabled?: boolean; ratePerMin?: number }): Promise<TdKeyRow | null>;
  remove(id: number): Promise<boolean>;
  test(id: number): Promise<TdKeyTestResult>;
  testRaw(apiKey: string): Promise<TdKeyTestResult>;
  /** Live snapshot of all keys (no DB hit). */
  snapshot(): KeyStatus[];
  /** Per-minute usage bucket array for one key. */
  usage(id: number, sinceMs: number, untilMs?: number): Promise<TdKeyUsageBucket[]>;
  /** Aggregated totals for all keys (or one key) since `sinceMs`. */
  usageSummary(sinceMs: number, id?: number): Promise<TdKeyUsageSummary>;
}

/** Re-export the live status shape so callers don't need a deep import. */
export type { KeyStatus, ValidateResult };
