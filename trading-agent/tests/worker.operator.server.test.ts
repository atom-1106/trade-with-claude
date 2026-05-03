/**
 * Operator HTTP server tests. Drives `_handleForTest` directly with a mock
 * `WorkerControl` so we don't need a live scheduler/db/redis.
 *
 * Includes the "served HTML must not contain backtick or dollar-brace" and
 * "must contain EventSource and refreshAll" regression invariants that have
 * caught two prior breakages.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import { _handleForTest } from "../src/worker/operator/server.js";
import { OPERATOR_DASHBOARD_HTML } from "../src/worker/operator/dashboard.js";
import type {
  WorkerControl, OperatorStatus, OperatorSymbolRow,
  OperatorAnalysisRow, OperatorSetupRow, OperatorHealth,
  TdKeysControl,
} from "../src/worker/operator/types.js";
import type { TickReport } from "../src/worker/tick.js";

/* ── tiny http test rig ───────────────────────────────────────────────── */

interface Captured { status: number; body: string; headers: Record<string, string> }

function mockReq(method: string, path: string, body?: string): IncomingMessage {
  const sock = new Socket();
  const req = new IncomingMessage(sock);
  req.method = method;
  req.url = path;
  req.headers = body ? { "content-type": "application/json" } : {};
  if (body) {
    process.nextTick(() => { req.emit("data", Buffer.from(body)); req.emit("end"); });
  } else {
    process.nextTick(() => { req.emit("end"); });
  }
  return req;
}

function captureRes(): { res: ServerResponse; done: Promise<Captured> } {
  const sock = new Socket();
  const req = new IncomingMessage(sock);
  const res = new ServerResponse(req);
  let body = "";
  let resolved = false;
  const done = new Promise<Captured>((resolve) => {
    const original = res.end.bind(res);
    (res as unknown as { end: (chunk?: unknown) => unknown }).end = (chunk?: unknown) => {
      if (typeof chunk === "string") body += chunk;
      else if (chunk instanceof Buffer) body += chunk.toString("utf8");
      const headers: Record<string, string> = {};
      const raw = (res as unknown as { getHeaders(): Record<string, string | string[]> }).getHeaders();
      for (const [k, v] of Object.entries(raw)) headers[k] = Array.isArray(v) ? v.join(",") : String(v);
      if (!resolved) { resolved = true; resolve({ status: res.statusCode, body, headers }); }
      return original();
    };
    const origWrite = res.write.bind(res);
    (res as unknown as { write: (chunk?: unknown) => boolean }).write = (chunk?: unknown) => {
      if (typeof chunk === "string") body += chunk;
      else if (chunk instanceof Buffer) body += chunk.toString("utf8");
      return origWrite(chunk as never);
    };
  });
  return { res, done };
}

/* ── mock control ─────────────────────────────────────────────────────── */

function makeMockControl(opts: Partial<{
  status: OperatorStatus;
  rows: OperatorSymbolRow[];
  detail: ReturnType<WorkerControl["getSymbolDetail"]>;
  setups: OperatorSetupRow[];
  analysis: OperatorAnalysisRow | null;
  health: OperatorHealth;
}> = {}): WorkerControl & {
  paused: boolean; resumed: boolean; ticked: string[]; backfilled: Array<{ symbol: string; days?: number; force?: boolean }>; subscribers: Array<() => void>;
} {
  const subscribers: Array<() => void> = [];
  const obj = {
    paused: false, resumed: false, ticked: [] as string[], backfilled: [] as Array<{ symbol: string; days?: number; force?: boolean }>, subscribers,
    getStatus(): OperatorStatus {
      return opts.status ?? {
        running: true, paused: false, startedAt: 1, uptimeMs: 1000,
        intervalMs: 60000, maxConcurrency: 2, profile: "default",
        symbols: ["EUR/USD"], tickCount: 5, errorCount: 0,
        lastTickAt: 100, lastBatchMs: 200, nextTickAt: 1000,
      };
    },
    getSymbolRows(): OperatorSymbolRow[] {
      return opts.rows ?? [{
        symbol: "EUR/USD", verdict: "TRADE", grade: "A", score: 87, tradeClass: "swing",
        htfBias: "bullish", fetched: 4, ingested: 1, skipped: false, durationMs: 320, at: Date.now(),
      }];
    },
    getSymbolDetail(sym: string) {
      if (opts.detail !== undefined) return opts.detail;
      const row = this.getSymbolRows().find((r) => r.symbol === sym);
      if (!row) return null;
      return { row, latestAnalysis: opts.analysis ?? null, recentAnalyses: [], recentSetups: [] };
    },
    getAnalysisById(id: number): OperatorAnalysisRow | null {
      if (opts.analysis && opts.analysis.id === id) return opts.analysis;
      return null;
    },
    getRecentSetups(_limit: number): OperatorSetupRow[] {
      return opts.setups ?? [];
    },
    getHealth(): OperatorHealth {
      return opts.health ?? { ok: true, db: "ok", redis: "ok", scheduler: "running" };
    },
    pause(): void { obj.paused = true; },
    resume(): void { obj.resumed = true; obj.paused = false; },
    async tickNow(symbol: string): Promise<TickReport> {
      obj.ticked.push(symbol);
      return { symbol, fetched: 1, ingested: 0, skipped: false, verdict: "TRADE", grade: "A", durationMs: 100 };
    },
    async backfillSymbol(symbol: string, opts?: { days?: number; force?: boolean }) {
      obj.backfilled.push({ symbol, days: opts?.days, force: opts?.force });
      return [
        { symbol, tf: "1h" as const, added: 42, skipped: false, reason: "force" },
        { symbol, tf: "4h" as const, added: 7, skipped: false, reason: "gap" },
      ];
    },
    subscribe(cb: () => void): () => void {
      subscribers.push(cb);
      return () => { const i = subscribers.indexOf(cb); if (i >= 0) subscribers.splice(i, 1); };
    },
    tdKeys: makeMockTdKeysControl(),
  };
  return obj;
}

function makeMockTdKeysControl(): TdKeysControl {
  type Row = { id: number; label: string; apiKey: string; enabled: boolean; ratePerMin: number; createdAt: string; updatedAt: string };
  const rows: Row[] = [];
  let next = 1;
  return {
    list: vi.fn(async () => rows.map((r) => ({ id: r.id, label: r.label, apiKeyHint: "••••" + r.apiKey.slice(-4), enabled: r.enabled, ratePerMin: r.ratePerMin, createdAt: r.createdAt, updatedAt: r.updatedAt, status: null }))),
    create: vi.fn(async (input: { label: string; apiKey: string; enabled?: boolean; ratePerMin?: number }) => {
      const r: Row = { id: next++, label: input.label, apiKey: input.apiKey, enabled: input.enabled !== false, ratePerMin: input.ratePerMin ?? 8, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      rows.push(r);
      return { id: r.id, label: r.label, apiKeyHint: "••••" + r.apiKey.slice(-4), enabled: r.enabled, ratePerMin: r.ratePerMin, createdAt: r.createdAt, updatedAt: r.updatedAt };
    }),
    update: vi.fn(async (id: number, patch: { label?: string; apiKey?: string; enabled?: boolean; ratePerMin?: number }) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return null;
      if (patch.label !== undefined) r.label = patch.label;
      if (patch.apiKey !== undefined) r.apiKey = patch.apiKey;
      if (patch.enabled !== undefined) r.enabled = patch.enabled;
      if (patch.ratePerMin !== undefined) r.ratePerMin = patch.ratePerMin;
      r.updatedAt = new Date().toISOString();
      return { id: r.id, label: r.label, apiKeyHint: "••••" + r.apiKey.slice(-4), enabled: r.enabled, ratePerMin: r.ratePerMin, createdAt: r.createdAt, updatedAt: r.updatedAt };
    }),
    remove: vi.fn(async (id: number) => { const i = rows.findIndex((x) => x.id === id); if (i < 0) return false; rows.splice(i, 1); return true; }),
    test: vi.fn(async (id: number) => rows.find((x) => x.id === id) ? { ok: true, plan: "Free", creditsUsed: 0, creditsLimit: 800 } : { ok: false, msg: "not found" }),
    testRaw: vi.fn(async (_apiKey: string) => ({ ok: true, plan: "Free", creditsUsed: 0, creditsLimit: 800 })),
    snapshot: vi.fn(() => []),
    usage: vi.fn(async (_id: number, _since: number, _until?: number) => []),
    usageSummary: vi.fn(async (_since: number, _id?: number) => ({ creditsUsed: 0, requests: 0, rateLimited: 0, errors: 0 })),
  };
}

async function call(handler: ReturnType<typeof _handleForTest>, method: string, path: string, body?: string): Promise<Captured> {
  const req = mockReq(method, path, body);
  const { res, done } = captureRes();
  await handler(req, res);
  return done;
}

/* ── tests ────────────────────────────────────────────────────────────── */

describe("worker/operator/server — static dashboard", () => {
  it("serves the dashboard HTML at /", async () => {
    const handler = _handleForTest(makeMockControl());
    const r = await call(handler, "GET", "/");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.body).toContain("Trading Worker");
  });

  it("regression: served HTML contains EventSource('/api/events') and refreshAll()", () => {
    expect(OPERATOR_DASHBOARD_HTML).toContain('EventSource("/api/events")');
    expect(OPERATOR_DASHBOARD_HTML).toContain("function refreshAll()");
  });

  it("regression: served HTML contains no backtick or dollar-brace markers", () => {
    // The browser must be able to parse the inline <script> as plain JS.
    // Backticks or ${ would either break parsing or evaluate as templates.
    expect(OPERATOR_DASHBOARD_HTML.includes("`")).toBe(false);
    expect(OPERATOR_DASHBOARD_HTML.includes("${")).toBe(false);
  });

  it("regression: dashboard reuses the critic theme (sevbar + accent vars)", () => {
    // Sanity check that the visual theme propagated from critic dashboard.
    expect(OPERATOR_DASHBOARD_HTML).toContain("--accent:");
    expect(OPERATOR_DASHBOARD_HTML).toContain(".sevbar");
  });
});

describe("worker/operator/server — JSON apis", () => {
  let mock: ReturnType<typeof makeMockControl>;
  let handler: ReturnType<typeof _handleForTest>;
  beforeEach(() => {
    mock = makeMockControl();
    handler = _handleForTest(mock);
  });

  it("GET /api/health → 200 + ok=true when healthy", async () => {
    const r = await call(handler, "GET", "/api/health");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).ok).toBe(true);
  });

  it("GET /api/health → 503 when not ok", async () => {
    const m = makeMockControl({ health: { ok: false, db: "error", redis: "ok", scheduler: "running" } });
    const r = await call(_handleForTest(m), "GET", "/api/health");
    expect(r.status).toBe(503);
  });

  it("GET /api/status → snapshot", async () => {
    const r = await call(handler, "GET", "/api/status");
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.profile).toBe("default");
    expect(j.symbols).toEqual(["EUR/USD"]);
  });

  it("GET /api/symbols → row array", async () => {
    const r = await call(handler, "GET", "/api/symbols");
    expect(r.status).toBe(200);
    const rows = JSON.parse(r.body);
    expect(rows[0].symbol).toBe("EUR/USD");
    expect(rows[0].verdict).toBe("TRADE");
  });

  it("GET /api/symbols/:s → detail", async () => {
    const r = await call(handler, "GET", "/api/symbols/EUR%2FUSD");
    expect(r.status).toBe(200);
    const d = JSON.parse(r.body);
    expect(d.row.symbol).toBe("EUR/USD");
  });

  it("GET /api/symbols/:s → 404 for unknown", async () => {
    const m = makeMockControl({ detail: null });
    const r = await call(_handleForTest(m), "GET", "/api/symbols/UNK");
    expect(r.status).toBe(404);
  });

  it("GET /api/setups respects ?limit", async () => {
    const setups: OperatorSetupRow[] = Array.from({ length: 3 }, (_, i) => ({
      id: i + 1, symbol: "EUR/USD", ts: new Date().toISOString(),
      grade: "A", direction: "long", entry: 1.1, stop: 1.09, target: 1.12, rr: 2,
      trade_class: "swing", payload: null,
    }));
    const m = makeMockControl({ setups });
    const r = await call(_handleForTest(m), "GET", "/api/setups?limit=10");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).length).toBe(3);
  });

  it("GET /api/setups/pending returns [] when control.listPendingAtlasSetups is absent", async () => {
    const m = makeMockControl();
    // Sanity: mock control does NOT define listPendingAtlasSetups.
    expect(m.listPendingAtlasSetups).toBeUndefined();
    const r = await call(_handleForTest(m), "GET", "/api/setups/pending");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual([]);
  });

  it("GET /api/setups/pending dispatches to listPendingAtlasSetups with parsed limit/symbol", async () => {
    const pending: OperatorSetupRow[] = [{
      id: 11, symbol: "EUR/USD", ts: new Date().toISOString(),
      grade: "A", direction: "long", entry: 1.10, stop: 1.09, target: 1.12, rr: 2,
      trade_class: "swing",
      payload: { atlas: true, clientSetupId: "atlas-1", trigger: { type: "price_touch", level: 1.10 } },
    }];
    const calls: Array<{ symbol?: string; limit?: number }> = [];
    const m = makeMockControl();
    m.listPendingAtlasSetups = vi.fn(async (opts) => { calls.push(opts); return pending; });

    const r = await call(_handleForTest(m), "GET", "/api/setups/pending?symbol=EUR%2FUSD&limit=25");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body).toHaveLength(1);
    expect(body[0].id).toBe(11);
    expect(body[0].payload.atlas).toBe(true);
    expect(calls).toEqual([{ symbol: "EUR/USD", limit: 25 }]);
  });

  it("GET /api/setups/pending clamps limit to [1,200] and defaults to 50 when missing", async () => {
    const seen: Array<{ symbol?: string; limit?: number }> = [];
    const m = makeMockControl();
    m.listPendingAtlasSetups = vi.fn(async (opts) => { seen.push(opts); return []; });

    await call(_handleForTest(m), "GET", "/api/setups/pending");
    await call(_handleForTest(m), "GET", "/api/setups/pending?limit=9999");
    await call(_handleForTest(m), "GET", "/api/setups/pending?limit=0");

    expect(seen[0].limit).toBe(50);
    expect(seen[1].limit).toBe(200);
    expect(seen[2].limit).toBe(50); // 0 → fallback to default
    expect(seen.every((s) => s.symbol === undefined)).toBe(true);
  });

  it("GET /api/analyses/:id returns 404 when missing", async () => {
    const r = await call(handler, "GET", "/api/analyses/999");
    expect(r.status).toBe(404);
  });
});

describe("worker/operator/server — control actions", () => {
  it("POST /api/worker/pause invokes control.pause()", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/worker/pause");
    expect(r.status).toBe(200);
    expect(mock.paused).toBe(true);
  });
  it("POST /api/worker/resume invokes control.resume()", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/worker/resume");
    expect(r.status).toBe(200);
    expect(mock.resumed).toBe(true);
  });
  it("POST /api/worker/tick/:s invokes control.tickNow() and returns the report", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/worker/tick/EUR%2FUSD");
    expect(r.status).toBe(200);
    const rep = JSON.parse(r.body);
    expect(rep.symbol).toBe("EUR/USD");
    expect(rep.verdict).toBe("TRADE");
    expect(mock.ticked).toEqual(["EUR/USD"]);
  });
  it("POST /api/worker/backfill/:s invokes control.backfillSymbol() and returns reports", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/worker/backfill/EUR%2FUSD");
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.ok).toBe(true);
    expect(j.action).toBe("backfill");
    expect(j.symbol).toBe("EUR/USD");
    expect(j.totalAdded).toBe(49);
    expect(j.reports).toHaveLength(2);
    expect(mock.backfilled).toEqual([{ symbol: "EUR/USD", days: undefined, force: false }]);
  });
  it("POST /api/worker/backfill/:s honours ?force=1 and ?days=7", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/worker/backfill/EUR%2FUSD?force=1&days=7");
    expect(r.status).toBe(200);
    expect(mock.backfilled).toEqual([{ symbol: "EUR/USD", days: 7, force: true }]);
  });
});

describe("worker/operator/server — misc", () => {
  it("OPTIONS preflight returns 204 + CORS", async () => {
    const r = await call(_handleForTest(makeMockControl()), "OPTIONS", "/api/status");
    expect(r.status).toBe(204);
    expect(r.headers["access-control-allow-origin"]).toBe("*");
  });
  it("unknown route → 404", async () => {
    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/nope");
    expect(r.status).toBe(404);
  });
});

describe("worker/operator/server — agent trace", () => {
  it("GET /api/agent/trace returns empty events when buffer is empty", async () => {
    const { _resetAgentTraceBus } = await import("../src/worker/agentTraceBus.js");
    _resetAgentTraceBus();
    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/agent/trace");
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.events).toEqual([]);
    expect(j.count).toBe(0);
    expect(j.total).toBe(0);
  });

  it("GET /api/agent/trace returns events fanned in via the global bus", async () => {
    const {
      _resetAgentTraceBus, getGlobalAgentTraceBus,
    } = await import("../src/worker/agentTraceBus.js");
    _resetAgentTraceBus();
    const bus = getGlobalAgentTraceBus();
    bus.emit({
      kind: "tick_start",
      ts: "2025-01-15T10:00:00.000Z",
      symbol: "EUR/USD",
      runId: "r-op-1",
      agentMode: "claude_code",
      model: "claude-opus-4",
    });
    bus.emit({
      kind: "tick_end",
      ts: "2025-01-15T10:00:01.000Z",
      runId: "r-op-1",
      symbol: "EUR/USD",
      outcome: "ok",
      totalTurns: 1,
      totalTools: 0,
      totalPromptTokens: 10,
      totalCompletionTokens: 5,
      totalUsdCost: 0.0001,
      durationMs: 1234,
    });

    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/agent/trace");
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.count).toBe(2);
    expect(j.total).toBe(2);
    expect(j.events.length).toBe(2);
    expect(j.events[0].kind).toBe("tick_start");
    expect(j.events[1].kind).toBe("tick_end");
  });

  it("GET /api/agent/trace?limit=N returns the N most recent events", async () => {
    const {
      _resetAgentTraceBus, getGlobalAgentTraceBus,
    } = await import("../src/worker/agentTraceBus.js");
    _resetAgentTraceBus();
    const bus = getGlobalAgentTraceBus();
    for (let i = 0; i < 5; i++) {
      bus.emit({
        kind: "tick_start",
        ts: "2025-01-15T10:00:00.000Z",
        symbol: "EUR/USD",
        runId: "r-" + i,
        agentMode: "claude_code",
        model: "claude-opus-4",
      });
    }

    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/agent/trace?limit=2");
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.count).toBe(2);
    expect(j.total).toBe(5);
    expect(j.events.map((e: { runId: string }) => e.runId)).toEqual(["r-3", "r-4"]);
  });
});

describe("worker/operator/server — decision graphs", () => {
  function graphRow(id: number, analysisId: number, opts: Partial<{ setupId: number | null; symbol: string; verdict: string }> = {}) {
    return {
      id, analysis_id: analysisId, setup_id: opts.setupId ?? null,
      symbol: opts.symbol ?? "EUR/USD", ts: new Date().toISOString(),
      profile: "default", entry_tf: "1h",
      final_verdict: opts.verdict ?? "TRADE",
      aborted_at: null, abort_reason: null,
      steps_completed: 14, total_steps: 14, total_ms: 320, run_id: "r-" + id,
      nodes: [{ id: "start" }], edges: [], step_traces: [], gate_log: [], scores: { finalScore: 88, confluenceCount: 4 }, summary: null,
    };
  }

  it("GET /api/decision-graphs returns [] when listDecisionGraphs is not implemented", async () => {
    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/decision-graphs");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual([]);
  });

  it("GET /api/decision-graphs forwards to control.listDecisionGraphs", async () => {
    const mock = makeMockControl();
    let received: { symbol?: string; limit?: number } | null = null;
    mock.listDecisionGraphs = (opts) => { received = opts; return [graphRow(1, 101) as never]; };
    const r = await call(_handleForTest(mock), "GET", "/api/decision-graphs?symbol=EUR/USD&limit=5");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.length).toBe(1);
    expect(body[0].id).toBe(1);
    expect(received).toEqual({ symbol: "EUR/USD", limit: 5 });
  });

  it("GET /api/decision-graphs/:id returns the graph", async () => {
    const mock = makeMockControl();
    mock.getDecisionGraph = (id) => (id === 7 ? (graphRow(7, 101) as never) : null);
    const r = await call(_handleForTest(mock), "GET", "/api/decision-graphs/7");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).id).toBe(7);
  });

  it("GET /api/decision-graphs/:id → 404 when missing", async () => {
    const mock = makeMockControl();
    mock.getDecisionGraph = () => null;
    const r = await call(_handleForTest(mock), "GET", "/api/decision-graphs/999");
    expect(r.status).toBe(404);
  });

  it("GET /api/analyses/:id/decision-graph dispatches to getDecisionGraphByAnalysis", async () => {
    const mock = makeMockControl();
    let asked: number | null = null;
    mock.getDecisionGraphByAnalysis = (aid) => { asked = aid; return graphRow(11, aid) as never; };
    const r = await call(_handleForTest(mock), "GET", "/api/analyses/101/decision-graph");
    expect(r.status).toBe(200);
    expect(asked).toBe(101);
    expect(JSON.parse(r.body).analysis_id).toBe(101);
  });

  it("GET /api/setups/:id/decision-graph dispatches to getDecisionGraphBySetup", async () => {
    const mock = makeMockControl();
    let asked: number | null = null;
    mock.getDecisionGraphBySetup = (sid) => { asked = sid; return graphRow(22, 101, { setupId: sid }) as never; };
    const r = await call(_handleForTest(mock), "GET", "/api/setups/21/decision-graph");
    expect(r.status).toBe(200);
    expect(asked).toBe(21);
    expect(JSON.parse(r.body).setup_id).toBe(21);
  });

  it("GET /api/analyses/:id/decision-graph → 404 when not implemented", async () => {
    const r = await call(_handleForTest(makeMockControl()), "GET", "/api/analyses/101/decision-graph");
    expect(r.status).toBe(404);
  });
});

describe("worker/operator/server � TwelveData key pool", () => {
  it("GET /api/td-keys returns the rows + status from control.tdKeys", async () => {
    const mock = makeMockControl();
    await mock.tdKeys.create({ label: "primary", apiKey: "long-key-aaaa1111", ratePerMin: 8, enabled: true });
    const r = await call(_handleForTest(mock), "GET", "/api/td-keys");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(Array.isArray(body)).toBe(true);
    expect(body[0]).toMatchObject({ label: "primary", ratePerMin: 8, enabled: true });
    expect(typeof body[0].apiKeyHint).toBe("string");
  });

  it("POST /api/td-keys creates a new row", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/td-keys", JSON.stringify({ label: "k1", apiKey: "long-secret-key-001", ratePerMin: 12 }));
    expect(r.status).toBe(201);
    const body = JSON.parse(r.body);
    expect(body.label).toBe("k1");
    expect(body.ratePerMin).toBe(12);
  });

  it("POST /api/td-keys returns 400 when label or apiKey missing", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/td-keys", JSON.stringify({ label: "k1" }));
    expect(r.status).toBe(400);
  });

  it("PATCH /api/td-keys/:id updates an existing row", async () => {
    const mock = makeMockControl();
    const created = await mock.tdKeys.create({ label: "x", apiKey: "long-secret-key-001", ratePerMin: 8, enabled: true });
    const r = await call(_handleForTest(mock), "PATCH", "/api/td-keys/" + created.id, JSON.stringify({ enabled: false, ratePerMin: 20 }));
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.enabled).toBe(false);
    expect(body.ratePerMin).toBe(20);
  });

  it("PATCH /api/td-keys/:id ? 404 for unknown id", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "PATCH", "/api/td-keys/9999", JSON.stringify({ enabled: false }));
    expect(r.status).toBe(404);
  });

  it("DELETE /api/td-keys/:id removes the row", async () => {
    const mock = makeMockControl();
    const created = await mock.tdKeys.create({ label: "x", apiKey: "long-secret-key-001" });
    const r = await call(_handleForTest(mock), "DELETE", "/api/td-keys/" + created.id);
    expect(r.status).toBe(200);
    const list = await call(_handleForTest(mock), "GET", "/api/td-keys");
    expect(JSON.parse(list.body)).toHaveLength(0);
  });

  it("POST /api/td-keys/:id/test invokes control.tdKeys.test", async () => {
    const mock = makeMockControl();
    const created = await mock.tdKeys.create({ label: "x", apiKey: "long-secret-key-001" });
    const r = await call(_handleForTest(mock), "POST", "/api/td-keys/" + created.id + "/test");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.ok).toBe(true);
    expect(body.plan).toBe("Free");
  });

  it("POST /api/td-keys/test-raw validates a raw key", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/td-keys/test-raw", JSON.stringify({ apiKey: "long-secret-key-001" }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).ok).toBe(true);
  });

  it("POST /api/td-keys/test-raw ? 400 when apiKey missing", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "POST", "/api/td-keys/test-raw", JSON.stringify({}));
    expect(r.status).toBe(400);
  });

  it("GET /api/td-keys/:id/usage returns array", async () => {
    const mock = makeMockControl();
    const created = await mock.tdKeys.create({ label: "x", apiKey: "long-secret-key-001" });
    const r = await call(_handleForTest(mock), "GET", "/api/td-keys/" + created.id + "/usage");
    expect(r.status).toBe(200);
    expect(Array.isArray(JSON.parse(r.body))).toBe(true);
  });

  it("GET /api/td-keys/usage/summary returns totals", async () => {
    const mock = makeMockControl();
    const r = await call(_handleForTest(mock), "GET", "/api/td-keys/usage/summary?windowHours=12");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body).toHaveProperty("creditsUsed");
    expect(body).toHaveProperty("requests");
  });
});
