/**
 * Operator HTTP server for the main worker loop.
 *
 * Exposes a static dashboard at `/` and JSON APIs under `/api/*`. SSE stream
 * at `/api/events` pushes change notifications driven by the underlying
 * `WorkerControl.subscribe` hook.
 *
 * The server is intentionally framework-free (native `node:http`) and
 * dependency-injected via `WorkerControl` so it can be exercised in tests
 * with a pure in-memory mock.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";

import { OPERATOR_DASHBOARD_HTML } from "./dashboard.js";
import type { WorkerControl } from "./types.js";
import { getGlobalAgentTraceBuffer } from "../agentTraceBus.js";

export interface OperatorServerOptions {
  port?: number;
  control: WorkerControl;
}

const SSE_HEARTBEAT_MS = 15_000;

let server: Server | null = null;

/* ── helpers ──────────────────────────────────────────────────────────── */

function setCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, ct: string, body: string): void {
  setCors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", ct);
  res.end(body);
}

function notFound(res: ServerResponse): void {
  sendJson(res, 404, { error: "not_found" });
}

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error("invalid json: " + (e as Error).message)); }
    });
    req.on("error", reject);
  });
}

/* ── handler factory ──────────────────────────────────────────────────── */

export function createOperatorHandler(control: WorkerControl) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", "http://localhost");
    const path = url.pathname;

    if (method === "OPTIONS") { setCors(res); res.statusCode = 204; res.end(); return; }

    try {
      // ── Static dashboard ───────────────────────────────────────────────
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        // The HTML inlines the entire client JS, so a stale cached page
        // means stale JS forever. Force the browser to revalidate.
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        sendText(res, 200, "text/html; charset=utf-8", OPERATOR_DASHBOARD_HTML);
        return;
      }

      // ── Health ─────────────────────────────────────────────────────────
      if (method === "GET" && path === "/api/health") {
        const h = await control.getHealth();
        sendJson(res, h.ok ? 200 : 503, h);
        return;
      }

      // ── Status snapshot ────────────────────────────────────────────────
      if (method === "GET" && path === "/api/status") {
        sendJson(res, 200, control.getStatus());
        return;
      }

      // ── Symbol rows ────────────────────────────────────────────────────
      if (method === "GET" && path === "/api/symbols") {
        sendJson(res, 200, control.getSymbolRows());
        return;
      }

      // ── Per-symbol detail ──────────────────────────────────────────────
      const mSym = path.match(/^\/api\/symbols\/([^/]+)$/);
      if (method === "GET" && mSym) {
        const sym = decodeURIComponent(mSym[1]);
        const detail = control.getSymbolDetail(sym);
        if (!detail) { notFound(res); return; }
        sendJson(res, 200, detail);
        return;
      }

      // ── Analysis by id ─────────────────────────────────────────────────
      const mAna = path.match(/^\/api\/analyses\/(\d+)$/);
      if (method === "GET" && mAna) {
        const id = parseInt(mAna[1], 10);
        const a = control.getAnalysisById(id);
        if (!a) { notFound(res); return; }
        sendJson(res, 200, a);
        return;
      }

      // ── Recent setups ──────────────────────────────────────────────────
      if (method === "GET" && path === "/api/setups") {
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
        sendJson(res, 200, control.getRecentSetups(limit));
        return;
      }

      // ── Pending atlas-armed setups ─────────────────────────────────────
      // Atlas v2: lists active armed setups created by the LLM agent
      // (payload.atlas=true and none of cancelled/triggered/expired).
      // `?symbol=` filters; `?limit=` clamps to [1,200], default 50.
      if (method === "GET" && path === "/api/setups/pending") {
        if (!control.listPendingAtlasSetups) { sendJson(res, 200, []); return; }
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
        const symbol = url.searchParams.get("symbol") || undefined;
        const list = await control.listPendingAtlasSetups({ symbol, limit });
        sendJson(res, 200, list);
        return;
      }

      // ── Decision graphs ────────────────────────────────────────────────
      // Full per-trade reasoning lineage. Three lookup keys are supported:
      //   GET /api/decision-graphs?symbol=…&limit=…   → recent summaries
      //   GET /api/decision-graphs/:id                → graph by primary id
      //   GET /api/analyses/:id/decision-graph        → latest for analysis
      //   GET /api/setups/:id/decision-graph          → latest for setup
      if (method === "GET" && path === "/api/decision-graphs") {
        if (!control.listDecisionGraphs) { sendJson(res, 200, []); return; }
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
        const symbol = url.searchParams.get("symbol") || undefined;
        const list = await control.listDecisionGraphs({ symbol, limit });
        sendJson(res, 200, list);
        return;
      }
      const mGid = path.match(/^\/api\/decision-graphs\/(\d+)$/);
      if (method === "GET" && mGid) {
        if (!control.getDecisionGraph) { notFound(res); return; }
        const g = await control.getDecisionGraph(parseInt(mGid[1], 10));
        if (!g) { notFound(res); return; }
        sendJson(res, 200, g);
        return;
      }
      const mAnaG = path.match(/^\/api\/analyses\/(\d+)\/decision-graph$/);
      if (method === "GET" && mAnaG) {
        if (!control.getDecisionGraphByAnalysis) { notFound(res); return; }
        const g = await control.getDecisionGraphByAnalysis(parseInt(mAnaG[1], 10));
        if (!g) { notFound(res); return; }
        sendJson(res, 200, g);
        return;
      }
      const mSetG = path.match(/^\/api\/setups\/(\d+)\/decision-graph$/);
      if (method === "GET" && mSetG) {
        if (!control.getDecisionGraphBySetup) { notFound(res); return; }
        const g = await control.getDecisionGraphBySetup(parseInt(mSetG[1], 10));
        if (!g) { notFound(res); return; }
        sendJson(res, 200, g);
        return;
      }

      // ── Worker controls ────────────────────────────────────────────────
      if (method === "POST" && path === "/api/worker/pause") {
        control.pause();
        sendJson(res, 200, { ok: true, action: "pause" });
        return;
      }
      if (method === "POST" && path === "/api/worker/resume") {
        control.resume();
        sendJson(res, 200, { ok: true, action: "resume" });
        return;
      }
      const mTick = path.match(/^\/api\/worker\/tick\/([^/]+)$/);
      if (method === "POST" && mTick) {
        const sym = decodeURIComponent(mTick[1]);
        const report = await control.tickNow(sym);
        sendJson(res, 200, report);
        return;
      }
      const mBackfill = path.match(/^\/api\/worker\/backfill\/([^/]+)$/);
      if (method === "POST" && mBackfill) {
        const sym = decodeURIComponent(mBackfill[1]);
        const force = url.searchParams.get("force") === "true" || url.searchParams.get("force") === "1";
        const daysParam = url.searchParams.get("days");
        const days = daysParam ? Math.max(1, Math.min(365, parseInt(daysParam, 10) || 0)) || undefined : undefined;
        const reports = await control.backfillSymbol(sym, { days, force });
        const totalAdded = reports.reduce((a, r) => a + (r.added || 0), 0);
        sendJson(res, 200, { ok: true, action: "backfill", symbol: sym, days, force, totalAdded, reports });
        return;
      }

      // ── TwelveData multi-key pool ──────────────────────────────────────
      if (method === "GET" && path === "/api/td-keys") {
        sendJson(res, 200, await control.tdKeys.list());
        return;
      }
      if (method === "POST" && path === "/api/td-keys") {
        const body = await readJsonBody(req) as Partial<{ label: string; apiKey: string; enabled: boolean; ratePerMin: number }>;
        const label = typeof body.label === "string" ? body.label.trim() : "";
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        if (!label || !apiKey) { sendJson(res, 400, { error: "label and apiKey required" }); return; }
        const ratePerMin = typeof body.ratePerMin === "number" && body.ratePerMin > 0 ? Math.floor(body.ratePerMin) : undefined;
        const created = await control.tdKeys.create({
          label, apiKey,
          enabled: body.enabled === undefined ? true : !!body.enabled,
          ratePerMin,
        });
        sendJson(res, 201, created);
        return;
      }
      if (method === "POST" && path === "/api/td-keys/test-raw") {
        const body = await readJsonBody(req) as Partial<{ apiKey: string }>;
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        if (!apiKey) { sendJson(res, 400, { error: "apiKey required" }); return; }
        sendJson(res, 200, await control.tdKeys.testRaw(apiKey));
        return;
      }
      if (method === "GET" && path === "/api/td-keys/usage/summary") {
        const hours = Math.max(1, Math.min(24 * 30, parseInt(url.searchParams.get("windowHours") || "24", 10) || 24));
        const idStr = url.searchParams.get("id");
        const id = idStr ? parseInt(idStr, 10) : undefined;
        const sinceMs = Date.now() - hours * 3600_000;
        sendJson(res, 200, await control.tdKeys.usageSummary(sinceMs, id));
        return;
      }
      const mTdTest = path.match(/^\/api\/td-keys\/(\d+)\/test$/);
      if (method === "POST" && mTdTest) {
        const id = parseInt(mTdTest[1], 10);
        sendJson(res, 200, await control.tdKeys.test(id));
        return;
      }
      const mTdUsage = path.match(/^\/api\/td-keys\/(\d+)\/usage$/);
      if (method === "GET" && mTdUsage) {
        const id = parseInt(mTdUsage[1], 10);
        const sinceParam = url.searchParams.get("since");
        const untilParam = url.searchParams.get("until");
        const sinceMs = sinceParam ? Date.parse(sinceParam) : Date.now() - 24 * 3600_000;
        const untilMs = untilParam ? Date.parse(untilParam) : undefined;
        if (Number.isNaN(sinceMs) || (untilMs !== undefined && Number.isNaN(untilMs))) {
          sendJson(res, 400, { error: "invalid since/until" }); return;
        }
        sendJson(res, 200, await control.tdKeys.usage(id, sinceMs, untilMs));
        return;
      }
      const mTdId = path.match(/^\/api\/td-keys\/(\d+)$/);
      if (mTdId) {
        const id = parseInt(mTdId[1], 10);
        if (method === "PATCH") {
          const body = await readJsonBody(req) as Partial<{ label: string; apiKey: string; enabled: boolean; ratePerMin: number }>;
          const patch: { label?: string; apiKey?: string; enabled?: boolean; ratePerMin?: number } = {};
          if (typeof body.label === "string") patch.label = body.label.trim();
          if (typeof body.apiKey === "string" && body.apiKey.trim()) patch.apiKey = body.apiKey.trim();
          if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
          if (typeof body.ratePerMin === "number" && body.ratePerMin > 0) patch.ratePerMin = Math.floor(body.ratePerMin);
          const updated = await control.tdKeys.update(id, patch);
          if (!updated) { notFound(res); return; }
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const ok = await control.tdKeys.remove(id);
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      // ── Agent trace ring buffer ────────────────────────────────────────
      // Returns the last N events fanned in from every per-tick agent
      // emitter. `limit` clamps to [1, buffer capacity]; default 200.
      if (method === "GET" && path === "/api/agent/trace") {
        const buf = getGlobalAgentTraceBuffer();
        const all = buf.snapshot();
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam
          ? Math.max(1, Math.min(all.length || 1, parseInt(limitParam, 10) || all.length))
          : all.length;
        const events = limit >= all.length ? all : all.slice(all.length - limit);
        sendJson(res, 200, { count: events.length, total: all.length, events });
        return;
      }

      // ── SSE ────────────────────────────────────────────────────────────
      if (method === "GET" && path === "/api/events") {
        setCors(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.write(": ok\n\n");

        const send = (event: string, data: unknown): void => {
          try {
            res.write("event: " + event + "\n");
            res.write("data: " + JSON.stringify(data) + "\n\n");
          } catch { /* socket closed */ }
        };

        const unsub = control.subscribe(() => { send("change", { at: Date.now() }); });
        const hb = setInterval(() => {
          try { res.write(": hb\n\n"); } catch { /* ignore */ }
        }, SSE_HEARTBEAT_MS);

        const cleanup = (): void => {
          clearInterval(hb);
          try { unsub(); } catch { /* ignore */ }
          try { res.end(); } catch { /* ignore */ }
        };
        req.on("close", cleanup);
        req.on("error", cleanup);
        return;
      }

      notFound(res);
    } catch (err) {
      sendJson(res, 500, { error: "internal", msg: (err as Error).message });
    }
  };
}

/* ── start / stop ─────────────────────────────────────────────────────── */

export function startOperatorServer(opts: OperatorServerOptions): Promise<{ port: number; server: Server }> {
  const handler = createOperatorHandler(opts.control);
  const s = createServer((req, res) => { void handler(req, res); });
  server = s;
  const port = opts.port ?? Number(process.env.WORKER_OPERATOR_PORT ?? 9102);
  return new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen(port, () => {
      const addr = s.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ port: actualPort, server: s });
    });
  });
}

export async function stopOperatorServer(): Promise<void> {
  const s = server;
  server = null;
  if (!s) return;
  await new Promise<void>((resolve) => { s.close(() => resolve()); });
}

// Test-only re-export so unit tests can drive the handler without binding a port.
export const _handleForTest = createOperatorHandler;
