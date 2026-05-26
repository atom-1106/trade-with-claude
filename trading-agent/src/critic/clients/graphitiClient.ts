/**
 * Atlas v2 Phase 2.5c — Typed client for the graphiti-projector sidecar.
 *
 * Two operations:
 *   - `health()` — liveness + capability check.
 *   - `search({query, filters, limit})` — cross-setup pattern lookup.
 *
 * Critical contract: this module NEVER throws on network/timeout/HTTP
 * failure. It returns `{ pattern_lookup_unavailable: true, results: [] }`
 * so callers (the critic) can degrade gracefully and still emit findings.
 *
 * Test seam: `_setGraphitiFetch(fn|null)` lets tests inject a fake fetch.
 */
import { loadConfig } from "../../config/env.js";
import { log } from "../../utils/log.js";

export interface GraphitiSearchRequest {
  query: string;
  filters?: Record<string, unknown>;
  limit?: number;
}

export interface GraphitiSearchResult {
  fact: string | null;
  valid_at?: string | null;
  invalid_at?: string | null;
  score?: number | null;
  metadata?: Record<string, unknown>;
}

export interface GraphitiSearchResponse {
  results: GraphitiSearchResult[];
  pattern_lookup_unavailable: boolean;
}

export interface GraphitiHealth {
  ok: boolean;
  graphiti_configured: boolean;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchOverride: FetchLike | null = null;

export function _setGraphitiFetch(fn: FetchLike | null): void {
  fetchOverride = fn;
}

function getFetch(): FetchLike {
  if (fetchOverride) return fetchOverride;
  if (typeof fetch === "undefined") {
    throw new Error("global fetch is not available; node 18+ required");
  }
  return fetch as unknown as FetchLike;
}

/** Fire a request with a hard timeout. AbortController guarantees the promise
 *  resolves/rejects within `timeoutMs` even if the server hangs. */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await getFetch()(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

const UNAVAILABLE: GraphitiSearchResponse = {
  results: [],
  pattern_lookup_unavailable: true,
};

/** Search for patterns. Always resolves; never throws. */
export async function searchGraphiti(req: GraphitiSearchRequest): Promise<GraphitiSearchResponse> {
  const cfg = loadConfig();
  // 2026-05-15: when GRAPHITI_ENABLED=false the projector is intentionally
  // not running. Returning `pattern_lookup_unavailable: true` here would
  // surface a red "Graphiti down" warning in the dashboard for a configured
  // normal mode. Short-circuit with a clean empty response — the SQL-only
  // root-cause path is the expected behaviour, not a degraded one.
  if (!cfg.GRAPHITI_ENABLED) {
    return { results: [], pattern_lookup_unavailable: false };
  }
  const url = `${cfg.GRAPHITI_PROJECTOR_URL.replace(/\/+$/, "")}/search`;
  const body = JSON.stringify({
    query: req.query,
    filters: req.filters ?? {},
    limit: Math.max(1, Math.min(50, req.limit ?? 10)),
  });
  let res: Response;
  try {
    res = await fetchWithTimeout(
      url,
      { method: "POST", headers: { "content-type": "application/json" }, body },
      cfg.GRAPHITI_QUERY_TIMEOUT_MS,
    );
  } catch (err) {
    log.info("graphiti search unreachable; degrading", {
      err: (err as Error).message,
      timeoutMs: cfg.GRAPHITI_QUERY_TIMEOUT_MS,
    });
    return UNAVAILABLE;
  }
  if (!res.ok) {
    log.info("graphiti search non-2xx; degrading", { status: res.status });
    return UNAVAILABLE;
  }
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    log.info("graphiti search invalid json; degrading", { err: (err as Error).message });
    return UNAVAILABLE;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { results?: unknown }).results)
  ) {
    return UNAVAILABLE;
  }
  const p = parsed as GraphitiSearchResponse;
  return {
    results: p.results,
    pattern_lookup_unavailable: Boolean(p.pattern_lookup_unavailable),
  };
}

/** Liveness check; resolves to `{ok:false, graphiti_configured:false}` on
 *  any error so callers get a uniform shape. */
export async function getGraphitiHealth(): Promise<GraphitiHealth> {
  const cfg = loadConfig();
  const url = `${cfg.GRAPHITI_PROJECTOR_URL.replace(/\/+$/, "")}/health`;
  try {
    const res = await fetchWithTimeout(
      url,
      { method: "GET" },
      Math.min(cfg.GRAPHITI_QUERY_TIMEOUT_MS, 1500),
    );
    if (!res.ok) return { ok: false, graphiti_configured: false };
    const data = (await res.json()) as Partial<GraphitiHealth>;
    return {
      ok: Boolean(data.ok),
      graphiti_configured: Boolean(data.graphiti_configured),
    };
  } catch {
    return { ok: false, graphiti_configured: false };
  }
}
