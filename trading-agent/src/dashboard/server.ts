/**
 * Main Dashboard HTTP server.
 *
 * Hosts a thin shell page (sidebar + iframe panels) that links into the
 * existing Critic Triage and Trading Worker Operator subsystem servers.
 * The shell does not proxy requests; it embeds the subsystems directly via
 * iframes and runs cross-origin fetches against their CORS-enabled
 * `/api/*` endpoints to populate the Overview panel KPIs.
 *
 * Endpoints:
 *   GET  /                 → main dashboard HTML
 *   GET  /api/health       → shell + subsystem reachability snapshot
 *   GET  /api/config       → JSON view of resolved subsystem URLs
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect as netConnect } from "node:net";

import { buildMainDashboardHtml } from "./shell.js";
import { applyUpdate, applyUpdateToDb, loadSnapshot, loadSnapshotFromDb, type ConfigStoreOptions } from "./configStore.js";
import { readAuditLog as dbReadAuditLog } from "../config/dbStore.js";
import { readFileSync, existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
  ProcessSupervisor,
  defaultProcessDefs,
  type ProcessName,
} from "./processSupervisor.js";
import {
  checkRateLimit,
  rateLimitKey,
  runLlmTest,
  validateRequest as validateLlmTestRequest,
} from "./llmTest.js";
import {
  getSetupLineage as defaultGetSetupLineage,
  getSetupSummary as defaultGetSetupSummary,
  listActiveWatchlist as defaultListActiveWatchlist,
  listClosedSetupsWithPostmortems as defaultListClosedReviews,
  listImprovementCandidates as defaultListImprovementCandidates,
  listSetupHistory as defaultListSetupHistory,
  upsertImprovementCandidateState as defaultUpsertImprovementCandidateState,
  type SetupLineageRow,
  type SetupSummary,
  type SetupHistoryFilters,
  type SetupHistoryResult,
  type ActiveWatchlistRow,
  type ClosedSetupReviewRow,
  type ListClosedSetupReviewsInput,
  type ImprovementCandidateRow,
  type ImprovementCandidateKind,
  type ImprovementCandidateStatus,
  type ListImprovementCandidatesInput,
  type UpsertImprovementCandidateStateInput,
  listSymbolProfiles,
  createSymbolProfile,
  updateSymbolProfile,
  deleteSymbolProfile,
  activateSymbolProfile,
} from "../db/queries.js";
import { writeOverlay as dbWriteOverlay } from "../config/dbStore.js";
import { getRedis, k as redisKeys } from "../db/redis.js";
import {
  buildRootCauseSynthesis as defaultBuildRootCauseSynthesis,
  type RootCauseSynthesis,
} from "../critic/layers/rootCause.js";

/**
 * DB dependency surface for the new Phase 2.5 dashboard endpoints. Tests
 * inject in-memory implementations; production wiring uses the queries.js
 * defaults below.
 */
export interface DashboardDataDeps {
  getSetupLineage(setupId: number): Promise<SetupLineageRow[]>;
  getSetupSummary(setupId: number): Promise<SetupSummary | null>;
  listActiveWatchlist(limit?: number): Promise<ActiveWatchlistRow[]>;
  listClosedSetupsWithPostmortems(input: ListClosedSetupReviewsInput): Promise<ClosedSetupReviewRow[]>;
  listSetupHistory(input: SetupHistoryFilters): Promise<SetupHistoryResult>;
  listImprovementCandidates(input: ListImprovementCandidatesInput): Promise<ImprovementCandidateRow[]>;
  upsertImprovementCandidateState(input: UpsertImprovementCandidateStateInput): Promise<void>;
  buildRootCauseSynthesis(input: { setupId: number }): Promise<RootCauseSynthesis>;
}

const KIND_VALUES: readonly ImprovementCandidateKind[] = [
  "mistake", "context_gap", "prompt_issue", "tool_gap", "schema_gap",
];
const STATUS_VALUES: readonly ImprovementCandidateStatus[] = [
  "open", "investigating", "shipped", "rejected", "duplicate_of",
];

export interface MainDashboardOptions {
  port?: number;
  criticUrl?: string;
  operatorUrl?: string;
  /** Test hook — overlay file path + env source for the config store. */
  configStore?: ConfigStoreOptions;
  /** When provided, exposes /api/processes start/stop/restart/logs for the
   *  managed worker + critic child processes. Test hook accepts a pre-built
   *  supervisor; production callers usually pass `supervisorCwd` instead. */
  supervisor?: ProcessSupervisor;
  /** Project root for the default supervisor process defs (the trading-agent
   *  directory). When set and `supervisor` is omitted, the server constructs
   *  a default supervisor wired to `npm run worker:dev` / `critic:dev`. */
  supervisorCwd?: string;
  /** Phase 2.5 dashboard pages — DB dependency injection. Tests pass
   *  mocks; production omits to use the real queries.js helpers. */
  dataDeps?: Partial<DashboardDataDeps>;
}

const DEFAULT_PORT = 9100;
const DEFAULT_CRITIC = "http://localhost:9101";
const DEFAULT_OPERATOR = "http://localhost:9102";

let server: Server | null = null;

function setCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

async function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error("body_too_large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendText(
  res: ServerResponse,
  status: number,
  ct: string,
  body: string,
): void {
  setCors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", ct);
  res.end(body);
}

async function pingJson(url: string, timeoutMs = 1500): Promise<{ ok: boolean; status?: number; error?: string }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Cheap TCP-connect probe used to detect processes started outside the
 * supervisor (e.g. by an operator running `npm run worker:dev` in another
 * terminal). Returns true iff the TCP handshake completes within
 * `timeoutMs`. Never throws.
 */
function probePort(host: string, port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const sock = netConnect({ host, port });
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once("connect", () => { clearTimeout(timer); finish(true); });
    sock.once("error",   () => { clearTimeout(timer); finish(false); });
  });
}

/**
 * Read the dashboard's overlay file (`.config-overlay.json`) and return its
 * string entries. Used by the supervisor's envProvider so every spawn of
 * worker/critic picks up the latest UI-saved values without requiring the
 * dashboard process to be restarted. Silently returns `{}` on any parse or
 * IO failure — supervisor still has process.env + def.env to fall back on.
 */
function readOverlayEnv(cwd: string): Record<string, string> {
  try {
    const p = resolvePath(cwd, ".config-overlay.json");
    if (!existsSync(p)) return {};
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v !== "") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function createMainDashboardHandler(opts: MainDashboardOptions) {
  const criticUrl = opts.criticUrl || DEFAULT_CRITIC;
  const operatorUrl = opts.operatorUrl || DEFAULT_OPERATOR;
  const html = buildMainDashboardHtml({ criticUrl, operatorUrl });
  const supervisor: ProcessSupervisor | null =
    opts.supervisor
      ?? (opts.supervisorCwd
        ? new ProcessSupervisor({
            defs: defaultProcessDefs({ cwd: opts.supervisorCwd }),
            envProvider: () => readOverlayEnv(opts.supervisorCwd!),
          })
        : null);
  const dataDeps: DashboardDataDeps = {
    getSetupLineage: opts.dataDeps?.getSetupLineage ?? defaultGetSetupLineage,
    getSetupSummary: opts.dataDeps?.getSetupSummary ?? defaultGetSetupSummary,
    listSetupHistory: opts.dataDeps?.listSetupHistory ?? defaultListSetupHistory,
    listActiveWatchlist: opts.dataDeps?.listActiveWatchlist ?? defaultListActiveWatchlist,
    listClosedSetupsWithPostmortems:
      opts.dataDeps?.listClosedSetupsWithPostmortems ?? defaultListClosedReviews,
    listImprovementCandidates:
      opts.dataDeps?.listImprovementCandidates ?? defaultListImprovementCandidates,
    upsertImprovementCandidateState:
      opts.dataDeps?.upsertImprovementCandidateState ?? defaultUpsertImprovementCandidateState,
    buildRootCauseSynthesis:
      opts.dataDeps?.buildRootCauseSynthesis ?? defaultBuildRootCauseSynthesis,
  };

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", "http://localhost");
    const path = url.pathname;

    if (method === "OPTIONS") { setCors(res); res.statusCode = 204; res.end(); return; }

    try {
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        sendText(res, 200, "text/html; charset=utf-8", html);
        return;
      }
      if (method === "GET" && path === "/api/config") {
        sendJson(res, 200, { criticUrl, operatorUrl });
        return;
      }
      if (method === "GET" && path === "/api/config/all") {
        // In tests the caller supplies a synthetic env + overlayPath — keep
        // the file-backed code path for hermetic isolation. In production
        // (no overlayPath supplied) read straight from `app_config`.
        if (opts.configStore && opts.configStore.overlayPath) {
          sendJson(res, 200, loadSnapshot(opts.configStore));
        } else {
          try {
            const snap = await loadSnapshotFromDb({ env: opts.configStore?.env });
            sendJson(res, 200, snap);
          } catch (e) {
            sendJson(res, 500, { error: "config_db_read_failed", message: e instanceof Error ? e.message : String(e) });
          }
        }
        return;
      }
      if (method === "POST" && path === "/api/config/update") {
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const key = String(body.key ?? "");
          const value = body.value == null ? "" : String(body.value);
          if (!key) { sendJson(res, 400, { error: "missing_key" }); return; }
          if (key === "MT5_LIVE_EXECUTION_ENABLED") {
            const { handleLiveExecutionToggle } = await import("./brokerLiveExecution.js");
            const enabled = /^(1|true|yes|on)$/i.test(value.trim());
            const result = await handleLiveExecutionToggle(enabled);
            if (!result.ok) {
              sendJson(res, 400, { ok: false, key, error: result.error ?? "toggle_failed" });
              return;
            }
            sendJson(res, 200, { ok: true, key, origin: "overlay", restartRequired: false });
            return;
          }
          if (opts.configStore && opts.configStore.overlayPath) {
            const result = applyUpdate(key, value, opts.configStore);
            if (!result.ok) { sendJson(res, 400, result); return; }
            sendJson(res, 200, result);
          } else {
            const result = await applyUpdateToDb(key, value, { env: opts.configStore?.env, actor: "dashboard" });
            if (!result.ok) { sendJson(res, 400, result); return; }
            sendJson(res, 200, result);
          }
        } catch (e) {
          sendJson(res, 400, { error: "bad_request", message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // ── /api/config/audit ────────────────────────────────────────────
      // Returns the change history from `app_config_audit`, newest first.
      // Optional query params: `key` (filter by config key), `limit`
      // (1..500, default 100). Disabled when running in test/file mode
      // because there is no DB to query.
      if (method === "GET" && path === "/api/config/audit") {
        if (opts.configStore && opts.configStore.overlayPath) {
          sendJson(res, 200, { entries: [] });
          return;
        }
        try {
          const key = url.searchParams.get("key") || undefined;
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
          const entries = await dbReadAuditLog({ key, limit: Number.isFinite(limit) ? limit : 100 });
          sendJson(res, 200, { entries });
        } catch (e) {
          sendJson(res, 500, { error: "config_audit_read_failed", message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      if (method === "POST" && path === "/api/mt5/test") {
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const { handleMt5Test } = await import("./brokerLiveExecution.js");
          const result = await handleMt5Test(body);
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      if (method === "GET" && path === "/api/broker/execution-panel") {
        try {
          const { getExecutionPanelPayload } = await import("./brokerLiveExecution.js");
          sendJson(res, 200, await getExecutionPanelPayload());
        } catch (e) {
          sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      if (method === "POST" && path === "/api/broker/live-execution") {
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const enabled = body.enabled === true || /^(1|true|yes|on)$/i.test(String(body.enabled ?? ""));
          const { handleLiveExecutionToggle } = await import("./brokerLiveExecution.js");
          const result = await handleLiveExecutionToggle(enabled);
          if (!result.ok) {
            sendJson(res, 400, result);
            return;
          }
          sendJson(res, 200, { ok: true, enabled });
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // ── /api/llm/test ─────────────────────────────────────────────────
      // Live connectivity probe for either Reasoner or Critic provider
      // configurations. Accepts UNSAVED creds in the body so the operator
      // can verify before persisting. Never mutates overlay/WAL/cost state.
      if (method === "POST" && path === "/api/llm/test") {
        const ip = rateLimitKey(req as unknown as { socket?: { remoteAddress?: string } | null; headers?: Record<string, unknown> });
        const rl = checkRateLimit(ip);
        if (!rl.ok) {
          sendJson(res, 429, { ok: false, errorCode: "rate_limited", retryAfterMs: rl.retryAfterMs });
          return;
        }
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const v = validateLlmTestRequest(body);
          if (!v.ok) { sendJson(res, 400, { ok: false, errorCode: "bad_request", errorMessage: v.error }); return; }
          const result = await runLlmTest(v.req);
          sendJson(res, 200, result);
        } catch (e) {
          sendJson(res, 400, { ok: false, errorCode: "bad_request", errorMessage: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // Process supervisor endpoints (only when a supervisor is wired).
      if (path === "/api/processes/restart-affected" && method === "POST") {
        if (!supervisor) { sendJson(res, 503, { error: "supervisor_disabled" }); return; }
        // Restart both managed children so any newly-saved overlay values
        // propagate. Cheap (~3-5s) and covers the common case where a
        // single key may affect either subsystem.
        const targets: ProcessName[] = ["worker", "critic"];
        const results = await Promise.all(
          targets.map(async (n) => {
            try {
              const snap = await supervisor.restart(n);
              return { name: n, ok: true, status: snap.status, pid: snap.pid };
            } catch (e) {
              return { name: n, ok: false, error: e instanceof Error ? e.message : String(e) };
            }
          }),
        );
        sendJson(res, 200, { ok: results.every((r) => r.ok), results });
        return;
      }
      if (path === "/api/processes" && method === "GET") {
        if (!supervisor) { sendJson(res, 503, { error: "supervisor_disabled" }); return; }
        const list = supervisor.list();
        // Detect externally-started processes (started outside the supervisor,
        // e.g. via `npm run worker:dev` in another terminal). If the
        // process's advertised port is reachable while the supervisor's
        // own state says stopped/crashed, override the snapshot to show
        // a running-but-external state so the UI matches reality.
        const augmented = await Promise.all(
          list.map(async (p) => {
            if (p.status === "running" || p.status === "starting") return p;
            if (!p.servesPort) return p;
            const reachable = await probePort("127.0.0.1", p.servesPort, 250);
            if (!reachable) return p;
            return {
              ...p,
              status: "running" as const,
              external: true,
              pid: null,
              uptimeMs: null,
            };
          }),
        );
        sendJson(res, 200, { processes: augmented });
        return;
      }
      const procMatch = path.match(/^\/api\/processes\/(worker|critic)(?:\/(start|stop|restart|logs))?$/);
      if (procMatch) {
        if (!supervisor) { sendJson(res, 503, { error: "supervisor_disabled" }); return; }
        const name = procMatch[1] as ProcessName;
        const action = procMatch[2];
        if (method === "GET" && (!action || action === "logs")) {
          if (action === "logs") {
            const tail = Number(url.searchParams.get("tail") ?? 100);
            sendJson(res, 200, { name, logs: supervisor.logs(name, tail) });
            return;
          }
          sendJson(res, 200, supervisor.snapshot(name));
          return;
        }
        if (method === "POST" && action === "start") {
          sendJson(res, 200, supervisor.start(name));
          return;
        }
        if (method === "POST" && action === "stop") {
          const snap = await supervisor.stop(name);
          sendJson(res, 200, snap);
          return;
        }
        if (method === "POST" && action === "restart") {
          const snap = await supervisor.restart(name);
          sendJson(res, 200, snap);
          return;
        }
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      // ── Phase 2.5 dashboard pages — Setup Timeline / Watchlist /
      // Reviews / Improvement Backlog. All read-only except the backlog
      // status mutation. DB calls go through `dataDeps` so tests inject
      // in-memory fakes.
      if (method === "GET" && path === "/api/setups/timeline") {
        const setupId = Number(url.searchParams.get("setupId"));
        if (!Number.isFinite(setupId) || setupId <= 0) {
          sendJson(res, 400, { error: "bad_setup_id" });
          return;
        }
        const lineage = await dataDeps.getSetupLineage(setupId);
        sendJson(res, 200, { setupId, lineage });
        return;
      }
      if (method === "GET" && path === "/api/setups/watchlist") {
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
        const setups = await dataDeps.listActiveWatchlist(limit);
        sendJson(res, 200, { setups });
        return;
      }
      if (method === "GET" && path === "/api/setups/reviews") {
        const outcome = url.searchParams.get("outcome") || undefined;
        const mistake = url.searchParams.get("mistake") || undefined;
        const contextGap = url.searchParams.get("context_gap") || undefined;
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
        const setups = await dataDeps.listClosedSetupsWithPostmortems({
          outcome, mistake, context_gap: contextGap, limit,
        });
        sendJson(res, 200, { setups });
        return;
      }
      if (method === "GET" && path === "/api/setups/history") {
        const symbol = url.searchParams.get("symbol") || undefined;
        const outcome = url.searchParams.get("outcome") || undefined;
        const status = url.searchParams.get("status") || undefined;
        const fromRaw = url.searchParams.get("dateFrom");
        const toRaw = url.searchParams.get("dateTo");
        const parseDate = (v: string | null): Date | undefined => {
          if (!v) return undefined;
          const d = new Date(v);
          return Number.isFinite(d.getTime()) ? d : undefined;
        };
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
        const offset = clampInt(url.searchParams.get("offset"), 0, 0, 100000);
        const result = await dataDeps.listSetupHistory({
          symbol, outcome, status,
          dateFrom: parseDate(fromRaw),
          dateTo: parseDate(toRaw),
          limit, offset,
        });
        sendJson(res, 200, result);
        return;
      }
      // ── /api/setups/rejections ────────────────────────────────────────
      // Atlas v2.5 — recent armed-setup rejections from the persistence
      // guardrails (RR floor, duplicate direction, noise stop, insert
      // errors). Surfaces silent failures that previously only appeared
      // in worker.err.log. Read-only LRANGE of the Redis ring buffer.
      // Optional `limit` (1..200, default 50) and `reason` filter.
      if (method === "GET" && path === "/api/setups/rejections") {
        try {
          const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
          const reasonFilter = url.searchParams.get("reason") || undefined;
          const r = getRedis();
          const raw = await r.lrange(redisKeys.setupRejectionsRecent, 0, limit * 4 - 1);
          const sinceMs = (() => {
            const v = url.searchParams.get("sinceMs");
            const n = v ? Number.parseInt(v, 10) : NaN;
            return Number.isFinite(n) && n > 0 ? Date.now() - n : 0;
          })();
          const items: Array<Record<string, unknown>> = [];
          const counts: Record<string, number> = {};
          for (const s of raw) {
            try {
              const o = JSON.parse(s) as Record<string, unknown>;
              const tsMs = typeof o.ts === "string" ? Date.parse(o.ts) : 0;
              if (sinceMs && tsMs && tsMs < sinceMs) continue;
              if (reasonFilter && o.reason !== reasonFilter) continue;
              const reason = String(o.reason ?? "unknown");
              counts[reason] = (counts[reason] ?? 0) + 1;
              if (items.length < limit) items.push(o);
            } catch {
              // ignore malformed entries
            }
          }
          sendJson(res, 200, { items, counts, total: raw.length });
        } catch (e) {
          sendJson(res, 500, {
            error: "rejections_read_failed",
            message: e instanceof Error ? e.message : String(e),
          });
        }
        return;
      }
      if (method === "GET" && path === "/api/improvement-candidates") {
        const kindRaw = url.searchParams.get("kind");
        const statusRaw = url.searchParams.get("status");
        const kind = kindRaw && (KIND_VALUES as readonly string[]).includes(kindRaw)
          ? (kindRaw as ImprovementCandidateKind) : undefined;
        const status = statusRaw && (STATUS_VALUES as readonly string[]).includes(statusRaw)
          ? (statusRaw as ImprovementCandidateStatus) : undefined;
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
        const candidates = await dataDeps.listImprovementCandidates({ kind, status, limit });
        sendJson(res, 200, { candidates });
        return;
      }
      if (method === "POST" && path === "/api/improvement-candidates/state") {
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const kind = String(body.kind ?? "");
          const klass = String(body.class ?? "");
          const status = String(body.status ?? "");
          if (!(KIND_VALUES as readonly string[]).includes(kind)) {
            sendJson(res, 400, { error: "bad_kind" }); return;
          }
          if (!klass) { sendJson(res, 400, { error: "missing_class" }); return; }
          if (!(STATUS_VALUES as readonly string[]).includes(status)) {
            sendJson(res, 400, { error: "bad_status" }); return;
          }
          const dupKind = body.duplicate_of_kind == null ? null : String(body.duplicate_of_kind);
          const dupClass = body.duplicate_of_class == null ? null : String(body.duplicate_of_class);
          if (status === "duplicate_of") {
            if (!dupKind || !(KIND_VALUES as readonly string[]).includes(dupKind) || !dupClass) {
              sendJson(res, 400, { error: "duplicate_of_requires_kind_and_class" });
              return;
            }
          }
          await dataDeps.upsertImprovementCandidateState({
            kind: kind as ImprovementCandidateKind,
            class: klass,
            status: status as ImprovementCandidateStatus,
            notes: body.notes == null ? null : String(body.notes),
            duplicate_of_kind: dupKind as ImprovementCandidateKind | null,
            duplicate_of_class: dupClass,
          });
          sendJson(res, 200, { ok: true });
        } catch (e) {
          sendJson(res, 400, { error: "bad_request", message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      if (method === "GET" && path === "/api/agent-scripts") {
        sendJson(res, 410, { error: "gone", message: "agent-scripts endpoint removed; use Claude Code session logs instead" });
        return;
      }
      const summaryMatch = path.match(/^\/api\/setups\/(\d+)\/summary$/);
      if (method === "GET" && summaryMatch) {
        const id = Number(summaryMatch[1]);
        if (!Number.isFinite(id) || id <= 0) { sendJson(res, 400, { error: "bad_setup_id" }); return; }
        const summary = await dataDeps.getSetupSummary(id);
        if (!summary) { sendJson(res, 404, { error: "not_found" }); return; }
        sendJson(res, 200, { setupId: id, summary });
        return;
      }
      const rootCauseMatch = path.match(/^\/api\/setups\/(\d+)\/root-cause$/);
      if (method === "GET" && rootCauseMatch) {
        const id = Number(rootCauseMatch[1]);
        if (!Number.isFinite(id) || id <= 0) { sendJson(res, 400, { error: "bad_setup_id" }); return; }
        try {
          const synthesis = await dataDeps.buildRootCauseSynthesis({ setupId: id });
          sendJson(res, 200, { setupId: id, synthesis });
        } catch (e) {
          sendJson(res, 500, { error: "synthesis_failed", message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      const agentScriptMatch = path.match(/^\/api\/agent-scripts\/(\d+)$/);
      if (method === "GET" && agentScriptMatch) {
        sendJson(res, 410, { error: "gone", message: "agent-scripts endpoint removed; use Claude Code session logs instead" });
        return;
      }

      if (method === "GET" && path === "/api/health") {
        const [critic, operator] = await Promise.all([
          pingJson(joinPath(criticUrl, "api/stats")),
          pingJson(joinPath(operatorUrl, "api/health")),
        ]);
        const ok = critic.ok && operator.ok;
        sendJson(res, ok ? 200 : 503, {
          ok,
          critic: { url: criticUrl, ...critic },
          operator: { url: operatorUrl, ...operator },
          ts: Date.now(),
        });
        return;
      }

      // ── Symbol Profiles ──────────────────────────────────────────────
      // Named watchlists managed from the Config tab. Activating a profile
      // writes its CSV to app_config.SYMBOLS (via the same writeOverlay
      // pipeline used by the Config tab) and restarts the worker so the
      // new symbol list takes effect immediately.
      if (path === "/api/symbol-profiles" && method === "GET") {
        try {
          const profiles = await listSymbolProfiles();
          sendJson(res, 200, { profiles });
        } catch (e) {
          sendJson(res, 500, { error: "db_error", message: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      if (path === "/api/symbol-profiles" && method === "POST") {
        try {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const name = String(body.name ?? "");
          const symbols = String(body.symbols ?? "");
          const profile = await createSymbolProfile(name, symbols);
          sendJson(res, 200, { profile });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const status = /name_required|symbols_required|duplicate|unique/i.test(msg) ? 400 : 500;
          sendJson(res, status, { error: "create_failed", message: msg });
        }
        return;
      }
      const spcMatch = path.match(/^\/api\/symbol-profiles\/(\d+)(?:\/(activate))?$/);
      if (spcMatch) {
        const id = Number(spcMatch[1]);
        const action = spcMatch[2];
        if (action === "activate" && method === "POST") {
          try {
            const profile = await activateSymbolProfile(id);
            if (!profile) { sendJson(res, 404, { error: "not_found" }); return; }
            // Push the new symbol list into app_config so the worker's 2s
            // config cache picks it up. Same actor string the dashboard
            // uses for direct edits, so the audit log reads naturally.
            await dbWriteOverlay("SYMBOLS", profile.symbols, "dashboard:symbol-profile");
            // Restart the worker so the new SYMBOLS list takes effect now
            // instead of on the next 5-min tick. Critic is unaffected.
            let restarted = false;
            let restartError: string | undefined;
            if (supervisor) {
              try { await supervisor.restart("worker"); restarted = true; }
              catch (e) { restartError = e instanceof Error ? e.message : String(e); }
            }
            sendJson(res, 200, { ok: true, profile, restarted, restartError });
          } catch (e) {
            sendJson(res, 500, { error: "activate_failed", message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        if (!action && method === "PATCH") {
          try {
            const raw = await readBody(req);
            const body = raw ? JSON.parse(raw) : {};
            const patch: { name?: string; symbols?: string } = {};
            if (typeof body.name === "string") patch.name = body.name;
            if (typeof body.symbols === "string") patch.symbols = body.symbols;
            const profile = await updateSymbolProfile(id, patch);
            if (!profile) { sendJson(res, 404, { error: "not_found" }); return; }
            // If we just edited the currently-active profile's symbol list,
            // mirror the change into app_config.SYMBOLS so the live worker
            // tracks it. Worker restart is intentionally NOT triggered here
            // — operators can hit Activate again for an immediate reload.
            let symbolsApplied = false;
            if (profile.isActive && patch.symbols !== undefined) {
              await dbWriteOverlay("SYMBOLS", profile.symbols, "dashboard:symbol-profile");
              symbolsApplied = true;
            }
            sendJson(res, 200, { profile, symbolsApplied });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const status = /name_required|symbols_required|duplicate|unique/i.test(msg) ? 400 : 500;
            sendJson(res, status, { error: "update_failed", message: msg });
          }
          return;
        }
        if (!action && method === "DELETE") {
          try {
            const ok = await deleteSymbolProfile(id);
            if (!ok) { sendJson(res, 404, { error: "not_found" }); return; }
            sendJson(res, 200, { ok: true });
          } catch (e) {
            sendJson(res, 500, { error: "delete_failed", message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
      }

      // Proxy TwelveData key-pool endpoints to the operator server so the
      // Config tab can manage keys same-origin.
      if (path.startsWith("/api/td-keys")) {
        await proxyToOperator(req, res, operatorUrl, path + (url.search || ""));
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: "internal_error", message: err instanceof Error ? err.message : String(err) });
    }
  };
}

function joinPath(base: string, suffix: string): string {
  const b = base.endsWith("/") ? base.slice(0, -1) : base;
  const s = suffix.startsWith("/") ? suffix.slice(1) : suffix;
  return b + "/" + s;
}

function clampInt(raw: string | null, def: number, min: number, max: number): number {
  if (raw == null) return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

async function proxyToOperator(
  req: IncomingMessage,
  res: ServerResponse,
  operatorUrl: string,
  pathWithQuery: string,
): Promise<void> {
  const target = joinPath(operatorUrl, pathWithQuery.replace(/^\//, ""));
  const method = (req.method || "GET").toUpperCase();
  const init: RequestInit = { method, headers: { "Content-Type": "application/json" } };
  if (method !== "GET" && method !== "HEAD") {
    try { init.body = await readBody(req); } catch { /* ignore */ }
  }
  try {
    const r = await fetch(target, init);
    const ct = r.headers.get("content-type") || "application/json; charset=utf-8";
    const txt = await r.text();
    setCors(res);
    res.statusCode = r.status;
    res.setHeader("Content-Type", ct);
    res.end(txt);
  } catch (e) {
    sendJson(res, 502, { error: "upstream_unreachable", message: e instanceof Error ? e.message : String(e) });
  }
}

export function startMainDashboard(opts: MainDashboardOptions = {}): Promise<{ port: number; url: string }> {
  if (server) throw new Error("main dashboard already running");
  const port = opts.port ?? DEFAULT_PORT;
  const handler = createMainDashboardHandler(opts);
  return new Promise((resolve, reject) => {
    const s = createServer((req, res) => { void handler(req, res); });
    s.once("error", reject);
    s.listen(port, () => {
      server = s;
      resolve({ port, url: "http://localhost:" + port });
    });
  });
}

export function stopMainDashboard(): Promise<void> {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => { server = null; resolve(); });
  });
}

// Test hook — exposes the handler factory without binding a port.
export const _handleForTest = createMainDashboardHandler;
