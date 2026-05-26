/**
 * Critic triage HTTP server (Phase 3 / Layer-D Web UI wedge).
 *
 * Zero-dep native http server exposing a small JSON API + a single static
 * HTML dashboard for triaging parent findings. Deliberately read-mostly:
 * the only writes are the three lifecycle ops (`wontfix`, `reopen`,
 * `resolve`). Everything else is GET.
 *
 * Endpoints:
 *   GET  /api/health                 → { ok: true }
 *   GET  /api/stats                  → cluster-level severity/status counts
 *   GET  /api/findings               → filterable list of parent findings
 *                                     query: minSeverity, status, layer,
 *                                            category, ruleId, limit
 *   GET  /api/findings/:id           → full finding (incl. body + enrichment)
 *   GET  /api/findings/:id/children  → child occurrences for a parent
 *   GET  /api/clusters/:cid          → { parent, children }
 *   POST /api/findings/:id/wontfix   body { until: ISO, reason?: string }
 *   POST /api/findings/:id/reopen
 *   POST /api/findings/:id/resolve
 *   GET  /                           → static dashboard HTML
 *
 * Bound to `CRITIC_TRIAGE_PORT` (default 9101) so it doesn't clash with
 * the existing /health server on 9100.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  listFindings,
  getFindingById,
  listChildren,
  getClusterView,
  getTriageStats,
  markWontfix,
  reopenFinding,
  resolveFinding,
  listTriggeredBy,
  type FindingFilter,
} from "../store/findings.js";
import type { Severity } from "../store/issueReport.js";
import { log } from "../../utils/log.js";
import { TRIAGE_DASHBOARD_HTML } from "./dashboard.js";

let server: Server | null = null;

const DEFAULT_PORT = 9101;

export interface TriageServerOptions {
  port?: number;
}

export async function startTriageServer(opts: TriageServerOptions = {}): Promise<number> {
  if (server) {
    const addr = server.address();
    return typeof addr === "object" && addr ? addr.port : (opts.port ?? DEFAULT_PORT);
  }
  const port = opts.port
    ?? Number(process.env.CRITIC_TRIAGE_PORT ?? DEFAULT_PORT);

  server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      log.error("triage handler crashed", { msg: (err as Error).message });
      sendJson(res, 500, { error: (err as Error).message });
    });
  });
  await new Promise<void>((resolve) => server!.listen(port, () => resolve()));
  const actual = (server.address() as { port: number } | null)?.port ?? port;
  log.info("critic triage server up", { port: actual });
  return actual;
}

export async function stopTriageServer(): Promise<void> {
  if (!server) return;
  await new Promise<void>((r) => server!.close(() => r()));
  server = null;
}

// ─── Routing ────────────────────────────────────────────────────────────────

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  const method = req.method ?? "GET";

  // CORS for local dashboard / curl convenience.
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
  if (method === "OPTIONS") { res.statusCode = 204; res.end(); return; }

  // GET /
  if (method === "GET" && path === "/") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
    res.end(TRIAGE_DASHBOARD_HTML);
    return;
  }

  // GET /api/health
  if (method === "GET" && path === "/api/health") {
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/stats
  if (method === "GET" && path === "/api/stats") {
    return sendJson(res, 200, await getTriageStats());
  }

  // GET /api/findings
  if (method === "GET" && path === "/api/findings") {
    const filter: FindingFilter = {
      minSeverity: pickSeverity(url.searchParams.get("minSeverity")),
      status: pickStatus(url.searchParams.get("status")),
      layer: pickLayer(url.searchParams.get("layer")),
      category: url.searchParams.get("category") ?? undefined,
      ruleId: url.searchParams.get("ruleId") ?? undefined,
      limit: pickInt(url.searchParams.get("limit"), 200, 1, 1000),
    };
    return sendJson(res, 200, await listFindings(filter));
  }

  // GET /api/findings/:id  &  /children  &  /triggers
  const findingMatch = /^\/api\/findings\/(\d+)(\/children|\/triggers|\/wontfix|\/reopen|\/resolve)?$/.exec(path);
  if (findingMatch) {
    const id = Number(findingMatch[1]);
    const sub = findingMatch[2];
    if (method === "GET" && !sub) {
      const row = await getFindingById(id);
      if (!row) return sendJson(res, 404, { error: "not found" });
      return sendJson(res, 200, row);
    }
    if (method === "GET" && sub === "/children") {
      return sendJson(res, 200, await listChildren(id));
    }
    if (method === "GET" && sub === "/triggers") {
      return sendJson(res, 200, await listTriggeredBy(id));
    }
    if (method === "POST" && sub === "/wontfix") {
      const body = await readJson(req);
      const untilStr = String(body?.until ?? "");
      const until = new Date(untilStr);
      if (Number.isNaN(until.getTime())) {
        return sendJson(res, 400, { error: "invalid `until` timestamp" });
      }
      const reason = typeof body?.reason === "string" ? body.reason : undefined;
      await markWontfix(id, until, reason);
      return sendJson(res, 200, { ok: true, findingId: id });
    }
    if (method === "POST" && sub === "/reopen") {
      await reopenFinding(id);
      return sendJson(res, 200, { ok: true, findingId: id });
    }
    if (method === "POST" && sub === "/resolve") {
      await resolveFinding(id);
      return sendJson(res, 200, { ok: true, findingId: id });
    }
    return sendJson(res, 405, { error: "method not allowed" });
  }

  // GET /api/clusters/:cid
  const clusterMatch = /^\/api\/clusters\/(.+)$/.exec(path);
  if (method === "GET" && clusterMatch) {
    const cid = decodeURIComponent(clusterMatch[1]);
    const view = await getClusterView(cid);
    if (!view) return sendJson(res, 404, { error: "not found" });
    return sendJson(res, 200, view);
  }

  // GET /api/events  — SSE live-refresh tick stream.
  if (method === "GET" && path === "/api/events") {
    return handleSse(req, res);
  }

  return sendJson(res, 404, { error: "not found" });
}

// ─── SSE ────────────────────────────────────────────────────────────────────

/**
 * Server-sent events tick stream. The dashboard subscribes once and uses
 * incoming `tick` events to refresh stats + list. We poll the cheap
 * `getTriageStats().totalAll + max(last_seen)` and emit on change.
 *
 * Heartbeat every `SSE_HEARTBEAT_MS` keeps proxies from killing idle
 * connections; the actual change-detection runs every `SSE_POLL_MS`.
 */
const SSE_POLL_MS = 2000;
const SSE_HEARTBEAT_MS = 15_000;

async function handleSse(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.statusCode = 200;
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-cache, no-transform");
  res.setHeader("connection", "keep-alive");
  res.setHeader("x-accel-buffering", "no");
  res.write(": ok\n\n");

  let lastSig = "";
  const sendTick = async () => {
    try {
      const s = await getTriageStats();
      const sig = `${s.totalAll}|${s.totalParents}|${JSON.stringify(s.byStatus)}`;
      if (sig !== lastSig) {
        lastSig = sig;
        res.write(`event: tick\ndata: ${JSON.stringify({ stats: s })}\n\n`);
      }
    } catch (err) {
      log.warn("sse tick poll failed", { msg: (err as Error).message });
    }
  };
  // First tick immediate so client paints fast.
  await sendTick();
  const pollT = setInterval(() => { void sendTick(); }, SSE_POLL_MS);
  const beatT = setInterval(() => res.write(`: hb ${Date.now()}\n\n`), SSE_HEARTBEAT_MS);
  const cleanup = () => { clearInterval(pollT); clearInterval(beatT); };
  req.on("close", cleanup);
  req.on("end", cleanup);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return null; }
}

function pickSeverity(v: string | null): Severity | undefined {
  if (v === "info" || v === "low" || v === "medium" || v === "high" || v === "critical") return v;
  return undefined;
}
function pickStatus(v: string | null): "open" | "wontfix" | "resolved" | "all" | undefined {
  if (v === "open" || v === "wontfix" || v === "resolved" || v === "all") return v;
  return undefined;
}
function pickLayer(v: string | null): "A" | "B" | "C" | "enricher" | undefined {
  if (v === "A" || v === "B" || v === "C" || v === "enricher") return v;
  return undefined;
}
function pickInt(v: string | null, def: number, min: number, max: number): number {
  if (v == null) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// Re-exports for testing.
export { handle as _handleForTest };
