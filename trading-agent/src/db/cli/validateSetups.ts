#!/usr/bin/env node
/**
 * Setup history validator + cleaner.
 *
 * Two safe operations:
 *
 *   1. FAULTY-DATA cleanup (writes when --apply):
 *        - Open setups (status NULL/armed/triggered_open) with bad
 *          entry/stop/target/direction OR pre-status-machine NULL status
 *          → cancelled via lineage event_kind='cancelled' with payload
 *          {faultyReason}. Status flips to 'cancelled' atomically.
 *        - Open setups with valid data → full lifecycle replay (expiry,
 *          entry-touch, SL/TP detection) using the canonical primitives
 *          from the worker.
 *        - Closed/cancelled/expired setups with bad data → payload
 *          patched with {faultyData:true, faultyReason:'...'} so analytics
 *          can filter them out. Status / outcome NOT touched (terminal).
 *
 *   2. CLOSED-OUTCOME AUDIT (read-only, no DB writes regardless of --apply):
 *        For every closed setup with a recorded outcome, replays the
 *        candle window from the trigger candle forward and compares the
 *        first SL/TP touch against the recorded outcome. Mismatches are
 *        reported but never auto-corrected — terminal LLM/operator
 *        decisions are not silently overridden.
 *
 * Reuses the production primitives:
 *   - entryTouched          (worker/agentSetupReevaluator)
 *   - evaluateOutcome       (agent/postmortem/outcomeJob)
 *   - appendSetupLineage    (db/setupLineage) — atomic status flip
 *
 * Usage:
 *   npm run db:validate-setups                 # dry-run, all symbols
 *   npm run db:validate-setups -- --apply      # write corrections
 *   npm run db:validate-setups -- --symbol EUR/USD --apply
 *   npm run db:validate-setups -- --no-audit   # skip closed-outcome audit
 *   npm run db:validate-setups -- --tf 5min --limit 50000
 *   npm run db:validate-setups -- --verbose
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

// Load .env BEFORE any module reads process.env. Mirrors start-worker.ps1.
function loadDotEnv(): void {
  const path = resolve(process.cwd(), ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    process.env[m[1]] = v;
  }
}
loadDotEnv();

import { getPool, closePool, getCandlesSince } from "../timescale.js";
import { appendSetupLineage } from "../setupLineage.js";
import { entryTouched } from "../../worker/agentSetupReevaluator.js";
import { evaluateOutcome } from "../../agent/postmortem/outcomeJob.js";
import { loadConfig } from "../../config/env.js";
import { getProfile } from "../../optimization/profiles.js";
import { log } from "../../utils/log.js";
import type { OHLC, Timeframe } from "../../types.js";
import type { Outcome } from "../../agent/postmortem/postmortemSchema.js";

// ─── CLI args ──────────────────────────────────────────────────────────

interface CliArgs {
  apply: boolean;
  symbol: string | null;
  tf: Timeframe | null;
  limit: number;
  verbose: boolean;
  audit: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    symbol: null,
    tf: null,
    limit: 50_000,
    verbose: false,
    audit: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--verbose" || a === "-v") args.verbose = true;
    else if (a === "--no-audit") args.audit = false;
    else if (a === "--symbol") args.symbol = argv[++i] ?? null;
    else if (a === "--tf") args.tf = argv[++i] as Timeframe;
    else if (a === "--limit") args.limit = Number(argv[++i] ?? 50_000);
    else if (a === "--help" || a === "-h") {
      // eslint-disable-next-line no-console
      console.log(`Usage: validate-setups [--apply] [--symbol SYM] [--tf TF] [--limit N] [--verbose] [--no-audit]
  --apply           Write corrections (default: dry-run, no DB writes).
  --symbol  SYM     Restrict to a single symbol (e.g. "EUR/USD").
  --tf      TF      Candle timeframe to scan (default: profile.entryTimeframe).
  --limit   N       Max candles to scan per symbol (default: 50000).
  --no-audit        Skip the closed-outcome audit (faster).
  --verbose         Print per-setup detail.`);
      process.exit(0);
    }
  }
  if (!Number.isFinite(args.limit) || args.limit <= 0) args.limit = 50_000;
  return args;
}

// ─── Setup row ─────────────────────────────────────────────────────────

type SetupStatus = "armed" | "triggered_open" | "closed" | "cancelled" | "expired" | null;

interface SetupRow {
  id: number;
  symbol: string;
  ts: Date;
  direction: "long" | "short" | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  status: SetupStatus;
  outcome: Outcome | null;
  exit_price: number | null;
  exit_ts: Date | null;
  realized_r: number | null;
  payload: Record<string, unknown>;
}

async function listAllSetups(symbol: string | null): Promise<SetupRow[]> {
  const sql = symbol
    ? `SELECT id, symbol, ts, direction, entry, stop, target, status, outcome,
              exit_price, exit_ts, realized_r, payload
         FROM setups
        WHERE symbol = $1
        ORDER BY symbol, ts ASC`
    : `SELECT id, symbol, ts, direction, entry, stop, target, status, outcome,
              exit_price, exit_ts, realized_r, payload
         FROM setups
        ORDER BY symbol, ts ASC`;
  const args = symbol ? [symbol] : [];
  const { rows } = await getPool().query(sql, args);
  return rows.map((r: Record<string, unknown>) => ({
    id: r.id as number,
    symbol: r.symbol as string,
    ts: r.ts instanceof Date ? r.ts : new Date(String(r.ts)),
    direction: (r.direction as "long" | "short" | null) ?? null,
    entry: r.entry == null ? null : Number(r.entry),
    stop: r.stop == null ? null : Number(r.stop),
    target: r.target == null ? null : Number(r.target),
    status: (r.status as SetupStatus) ?? null,
    outcome: (r.outcome as Outcome | null) ?? null,
    exit_price: r.exit_price == null ? null : Number(r.exit_price),
    exit_ts:
      r.exit_ts == null
        ? null
        : r.exit_ts instanceof Date
          ? r.exit_ts
          : new Date(String(r.exit_ts)),
    realized_r: r.realized_r == null ? null : Number(r.realized_r),
    payload: (r.payload as Record<string, unknown> | null) ?? {},
  }));
}

function isOpen(s: SetupRow): boolean {
  return s.status === null || s.status === "armed" || s.status === "triggered_open";
}

// ─── Faulty-data check ─────────────────────────────────────────────────

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function checkFaulty(s: SetupRow): string | null {
  if (s.direction !== "long" && s.direction !== "short") return "missing direction";
  if (!isFiniteNum(s.entry)) return "missing/invalid entry";
  if (!isFiniteNum(s.stop)) return "missing/invalid stop";
  if (!isFiniteNum(s.target)) return "missing/invalid target";
  if ((s.entry as number) === (s.stop as number)) return "entry == stop (zero risk)";
  const dirSign = s.direction === "long" ? 1 : -1;
  const stopSide = ((s.entry as number) - (s.stop as number)) * dirSign; // >0 => stop on loss side
  const tgtSide = ((s.target as number) - (s.entry as number)) * dirSign; // >0 => target on win side
  if (stopSide <= 0) return `stop on wrong side of entry for ${s.direction}`;
  if (tgtSide <= 0) return `target on wrong side of entry for ${s.direction}`;
  return null;
}

// ─── Open-setup lifecycle replay ───────────────────────────────────────

type OpenAction =
  | { kind: "noop"; reason: string }
  | { kind: "faulty"; reason: string }
  | { kind: "expire"; expiredAt: string }
  | { kind: "trigger"; triggerCandleTs: string }
  | {
      kind: "close";
      outcome: Outcome;
      exitPrice: number;
      exitTs: string;
      realizedR: number | null;
      candleTs: string;
      triggeredAt?: string;
    };

function tsMs(c: OHLC): number {
  return Date.parse(c.timestamp);
}

function planOpen(setup: SetupRow, candles: OHLC[], now: Date): OpenAction {
  // 0. Faulty data short-circuit (no candle scan needed).
  const faulty = checkFaulty(setup);
  if (faulty) {
    // Pre-status-machine NULL-status rows commonly have all-null payloads;
    // tag the reason so we can distinguish them in the report.
    const reason = setup.status === null ? `pre_status_machine; ${faulty}` : faulty;
    return { kind: "faulty", reason };
  }

  const payload = setup.payload;
  const expiresAtRaw = payload.expiresAt;
  const expiresAtMs = typeof expiresAtRaw === "string" ? Date.parse(expiresAtRaw) : NaN;

  const lastReevalRaw = payload.lastReevalTs;
  const lastReevalMs = typeof lastReevalRaw === "string" ? Date.parse(lastReevalRaw) : 0;
  const createdMs = setup.ts.getTime();
  const reevalFloor = Math.max(
    Number.isFinite(lastReevalMs) ? lastReevalMs : 0,
    Number.isFinite(createdMs) ? createdMs : 0,
  );

  // Detect trigger: either already-recorded or replay the sweep.
  let triggeredAtMs: number | null = null;
  let triggerCandleTs: string | null = null;
  const alreadyTriggeredRaw = payload.triggeredAt ?? payload.triggerCandleTs;
  if (typeof alreadyTriggeredRaw === "string") {
    const m = Date.parse(alreadyTriggeredRaw);
    if (Number.isFinite(m)) {
      triggeredAtMs = m;
      triggerCandleTs = alreadyTriggeredRaw;
    }
  }
  const armedLike = setup.status === "armed" || setup.status === null;
  if (triggeredAtMs == null && armedLike) {
    for (const c of candles) {
      if (tsMs(c) <= reevalFloor) continue;
      if (entryTouched(setup.direction, setup.entry as number, c)) {
        triggeredAtMs = tsMs(c);
        triggerCandleTs = c.timestamp;
        break;
      }
    }
  }

  if (
    triggeredAtMs == null &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs <= now.getTime()
  ) {
    return { kind: "expire", expiredAt: new Date(expiresAtMs).toISOString() };
  }
  if (triggeredAtMs == null) {
    return { kind: "noop", reason: "armed; no entry touch yet" };
  }

  // SL/TP scan from triggerCandle (inclusive) onward.
  const lastChkRaw = payload.lastOutcomeCheckTs;
  const lastChkMs = typeof lastChkRaw === "string" ? Date.parse(lastChkRaw) : 0;
  const outcomeFloor = Math.max(
    Number.isFinite(lastChkMs) ? lastChkMs : 0,
    triggeredAtMs,
    createdMs,
  );

  const originalRiskRaw = payload.originalRisk;
  const originalRisk =
    isFiniteNum(originalRiskRaw) && originalRiskRaw > 0 ? originalRiskRaw : null;

  for (const c of candles) {
    if (tsMs(c) < outcomeFloor) continue;
    const o = evaluateOutcome(
      {
        direction: setup.direction,
        entry: setup.entry,
        stop: setup.stop,
        target: setup.target,
        payload,
      },
      c,
      originalRisk,
    );
    if (o) {
      const action: OpenAction = {
        kind: "close",
        outcome: o.outcome,
        exitPrice: o.exitPrice,
        exitTs: c.timestamp,
        realizedR: o.realizedR,
        candleTs: c.timestamp,
      };
      if (armedLike && triggerCandleTs) action.triggeredAt = triggerCandleTs;
      return action;
    }
  }

  if (armedLike && triggerCandleTs) return { kind: "trigger", triggerCandleTs };
  return { kind: "noop", reason: "open trade; SL/TP not yet hit" };
}

// ─── Closed-outcome audit (read-only) ──────────────────────────────────

interface AuditFinding {
  setupId: number;
  symbol: string;
  recorded: { outcome: Outcome | null; exitPrice: number | null; exitTs: string | null };
  replayed: { outcome: Outcome | null; exitPrice: number | null; candleTs: string | null };
  mismatch: "outcome" | "exit_ts" | "no_replay_candles" | "no_trigger_recorded";
}

function auditClosed(setup: SetupRow, candles: OHLC[]): AuditFinding | null {
  // Skip if data is faulty — already reported separately.
  if (checkFaulty(setup) != null) return null;
  if (setup.outcome == null) return null; // nothing to audit
  // Audit only mechanical outcomes; manual_close / invalidated are
  // explicit operator/system decisions, skip.
  if (setup.outcome !== "tp_hit" && setup.outcome !== "sl_hit") return null;

  // Need a known trigger time. For closed setups it's payload.triggeredAt;
  // if missing, fall back to setup.ts (assume entry was at creation).
  const payload = setup.payload;
  const tRaw = payload.triggeredAt ?? payload.triggerCandleTs;
  const tMs = typeof tRaw === "string" ? Date.parse(tRaw) : NaN;
  const haveTrigger = Number.isFinite(tMs);
  const floorMs = haveTrigger ? tMs : setup.ts.getTime();

  const originalRiskRaw = payload.originalRisk;
  const originalRisk =
    isFiniteNum(originalRiskRaw) && originalRiskRaw > 0 ? originalRiskRaw : null;

  let firedAt: OHLC | null = null;
  let firedOut: { outcome: Outcome; exitPrice: number; realizedR: number | null } | null = null;
  for (const c of candles) {
    if (tsMs(c) < floorMs) continue;
    const o = evaluateOutcome(
      {
        direction: setup.direction,
        entry: setup.entry,
        stop: setup.stop,
        target: setup.target,
        payload,
      },
      c,
      originalRisk,
    );
    if (o) {
      firedAt = c;
      firedOut = o;
      break;
    }
  }

  if (!firedAt || !firedOut) {
    return {
      setupId: setup.id,
      symbol: setup.symbol,
      recorded: {
        outcome: setup.outcome,
        exitPrice: setup.exit_price,
        exitTs: setup.exit_ts ? setup.exit_ts.toISOString() : null,
      },
      replayed: { outcome: null, exitPrice: null, candleTs: null },
      mismatch: "no_replay_candles",
    };
  }

  if (setup.outcome !== firedOut.outcome) {
    return {
      setupId: setup.id,
      symbol: setup.symbol,
      recorded: {
        outcome: setup.outcome,
        exitPrice: setup.exit_price,
        exitTs: setup.exit_ts ? setup.exit_ts.toISOString() : null,
      },
      replayed: {
        outcome: firedOut.outcome,
        exitPrice: firedOut.exitPrice,
        candleTs: firedAt.timestamp,
      },
      mismatch: haveTrigger ? "outcome" : "no_trigger_recorded",
    };
  }
  return null;
}

// ─── Apply: open-setup actions ─────────────────────────────────────────

async function patchPayload(setupId: number, patch: Record<string, unknown>): Promise<void> {
  await getPool().query(
    `UPDATE setups SET payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
    [setupId, JSON.stringify(patch)],
  );
}

async function recordOutcomeCols(
  setupId: number,
  cols: { outcome: Outcome; exitPrice: number; exitTs: Date; realizedR: number | null },
): Promise<void> {
  await getPool().query(
    `UPDATE setups
        SET outcome = $2, exit_price = $3, exit_ts = $4, realized_r = $5
      WHERE id = $1`,
    [setupId, cols.outcome, cols.exitPrice, cols.exitTs, cols.realizedR],
  );
}

async function applyOpenAction(setup: SetupRow, action: OpenAction, runId: string): Promise<void> {
  switch (action.kind) {
    case "noop":
      return;
    case "faulty": {
      await patchPayload(setup.id, {
        cancelled: true,
        cancelledAt: new Date().toISOString(),
        cancelledRunId: runId,
        faultyData: true,
        faultyReason: action.reason,
        cancelSource: "validateSetups",
      });
      const r = await appendSetupLineage({
        setupId: setup.id,
        eventKind: "cancelled",
        runId,
        source: "manual",
        payload: {
          symbol: setup.symbol,
          reason: "faulty_data",
          detail: action.reason,
          tool: "validateSetups",
        },
      });
      if (!r.ok) throw new Error(`lineage cancelled failed: ${r.error}`);
      return;
    }
    case "expire": {
      await patchPayload(setup.id, {
        expired: true,
        expiredAt: action.expiredAt,
        expiredRunId: runId,
        expireSource: "validateSetups",
      });
      const r = await appendSetupLineage({
        setupId: setup.id,
        eventKind: "expired",
        runId,
        source: "manual",
        at: new Date(action.expiredAt),
        payload: {
          symbol: setup.symbol,
          expiresAt: action.expiredAt,
          expiredAt: action.expiredAt,
          tool: "validateSetups",
        },
      });
      if (!r.ok) throw new Error(`lineage expired failed: ${r.error}`);
      return;
    }
    case "trigger": {
      await patchPayload(setup.id, {
        triggered: true,
        triggeredAt: action.triggerCandleTs,
        triggerCandleTs: action.triggerCandleTs,
        triggerRunId: runId,
        lastOutcomeCheckTs: action.triggerCandleTs,
        triggerSource: "validateSetups",
      });
      const r = await appendSetupLineage({
        setupId: setup.id,
        eventKind: "triggered",
        runId,
        source: "manual",
        at: new Date(action.triggerCandleTs),
        payload: {
          symbol: setup.symbol,
          direction: setup.direction,
          triggerCandleTs: action.triggerCandleTs,
          triggeredAt: action.triggerCandleTs,
          tool: "validateSetups",
        },
      });
      if (!r.ok) throw new Error(`lineage triggered failed: ${r.error}`);
      return;
    }
    case "close": {
      if (action.triggeredAt) {
        await patchPayload(setup.id, {
          triggered: true,
          triggeredAt: action.triggeredAt,
          triggerCandleTs: action.triggeredAt,
          triggerRunId: runId,
          lastOutcomeCheckTs: action.triggeredAt,
          triggerSource: "validateSetups",
        });
        const rt = await appendSetupLineage({
          setupId: setup.id,
          eventKind: "triggered",
          runId,
          source: "manual",
          at: new Date(action.triggeredAt),
          payload: {
            symbol: setup.symbol,
            direction: setup.direction,
            triggerCandleTs: action.triggeredAt,
            triggeredAt: action.triggeredAt,
            tool: "validateSetups",
          },
        });
        if (!rt.ok) throw new Error(`lineage triggered failed: ${rt.error}`);
      }
      const exitDate = new Date(action.exitTs);
      await recordOutcomeCols(setup.id, {
        outcome: action.outcome,
        exitPrice: action.exitPrice,
        exitTs: exitDate,
        realizedR: action.realizedR,
      });
      await patchPayload(setup.id, { lastOutcomeCheckTs: action.candleTs });
      const r = await appendSetupLineage({
        setupId: setup.id,
        eventKind: "closed",
        runId,
        source: "manual",
        at: exitDate,
        payload: {
          symbol: setup.symbol,
          outcome: action.outcome,
          exitPrice: action.exitPrice,
          exitTs: action.exitTs,
          realizedR: action.realizedR,
          candleTs: action.candleTs,
          entry: setup.entry,
          stop: setup.stop,
          target: setup.target,
          direction: setup.direction,
          tool: "validateSetups",
        },
      });
      if (!r.ok) throw new Error(`lineage closed failed: ${r.error}`);
      return;
    }
  }
}

async function flagTerminalFaulty(setup: SetupRow, reason: string): Promise<void> {
  // Don't change status for terminal rows — just patch payload so analytics
  // can filter them out without losing the historical record.
  await patchPayload(setup.id, {
    faultyData: true,
    faultyReason: reason,
    faultyMarkedAt: new Date().toISOString(),
    faultyMarkedBy: "validateSetups",
  });
}

// ─── Candle loader (paginated) ─────────────────────────────────────────

async function loadCandlesSinceWindow(
  symbol: string,
  tf: Timeframe,
  since: Date,
  hardCap: number,
): Promise<OHLC[]> {
  const out: OHLC[] = [];
  const PAGE = 1000;
  let cursor: Date | null = new Date(since.getTime() - 1);
  while (out.length < hardCap) {
    const batch = await getCandlesSince(symbol, tf, cursor, PAGE);
    if (batch.length === 0) break;
    for (const c of batch) {
      if (out.length >= hardCap) break;
      out.push(c);
    }
    if (batch.length < PAGE) break;
    cursor = new Date(batch[batch.length - 1].timestamp);
  }
  return out;
}

// ─── Main ──────────────────────────────────────────────────────────────

interface SymbolSummary {
  symbol: string;
  total: number;
  open: number;
  closed: number;
  cancelled: number;
  expired: number;
  nullStatus: number;
  candles: number;
  // open-setup actions
  faultyOpen: number;
  expiredOpen: number;
  triggeredOpen: number;
  closedTpOpen: number;
  closedSlOpen: number;
  closedInvalidOpen: number;
  noopOpen: number;
  // terminal faulty (payload-only flag)
  faultyTerminal: number;
  // audit findings (read-only)
  auditMismatchOutcome: number;
  auditMissingTrigger: number;
  auditNoCandles: number;
  failed: number;
}

function newSummary(symbol: string): SymbolSummary {
  return {
    symbol,
    total: 0,
    open: 0,
    closed: 0,
    cancelled: 0,
    expired: 0,
    nullStatus: 0,
    candles: 0,
    faultyOpen: 0,
    expiredOpen: 0,
    triggeredOpen: 0,
    closedTpOpen: 0,
    closedSlOpen: 0,
    closedInvalidOpen: 0,
    noopOpen: 0,
    faultyTerminal: 0,
    auditMismatchOutcome: 0,
    auditMissingTrigger: 0,
    auditNoCandles: 0,
    failed: 0,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const profile = getProfile(cfg.PROFILE);
  const tf: Timeframe = args.tf ?? (profile.entryTimeframe as Timeframe);
  const now = new Date();
  const runId = `validate-${Date.now()}`;

  log.info("validateSetups start", {
    apply: args.apply,
    symbol: args.symbol,
    tf,
    limit: args.limit,
    audit: args.audit,
    runId,
  });
  if (!args.apply) {
    // eslint-disable-next-line no-console
    console.log("DRY-RUN — no DB writes. Pass --apply to commit corrections.");
  }

  const setups = await listAllSetups(args.symbol);
  if (setups.length === 0) {
    log.info("validateSetups: no setups found");
    await closePool();
    return;
  }

  const bySymbol = new Map<string, SetupRow[]>();
  for (const s of setups) {
    const list = bySymbol.get(s.symbol) ?? [];
    list.push(s);
    bySymbol.set(s.symbol, list);
  }

  const summaries: SymbolSummary[] = [];
  const auditFindings: AuditFinding[] = [];
  let totalActions = 0;
  let totalFaultyTerminal = 0;

  for (const [symbol, group] of bySymbol) {
    const summary = newSummary(symbol);
    summary.total = group.length;
    for (const s of group) {
      if (isOpen(s)) summary.open++;
      else if (s.status === "closed") summary.closed++;
      else if (s.status === "cancelled") summary.cancelled++;
      else if (s.status === "expired") summary.expired++;
      if (s.status === null) summary.nullStatus++;
    }

    // Need candles from oldest setup -> now for both open replay AND audit.
    const oldest = group[0].ts;
    const margin = 60_000;
    const since = new Date(oldest.getTime() - margin);

    let candles: OHLC[] = [];
    try {
      candles = await loadCandlesSinceWindow(symbol, tf, since, args.limit);
    } catch (err) {
      log.warn("validateSetups: candle load failed", {
        symbol,
        tf,
        msg: (err as Error).message,
      });
    }
    summary.candles = candles.length;

    if (candles.length === 0) {
      log.warn("validateSetups: no candles for symbol; only faulty-data checks will fire", {
        symbol,
        tf,
        since: since.toISOString(),
      });
    }

    for (const setup of group) {
      try {
        if (isOpen(setup)) {
          // Full lifecycle replay.
          const action = planOpen(setup, candles, now);
          switch (action.kind) {
            case "faulty":
              summary.faultyOpen++;
              break;
            case "expire":
              summary.expiredOpen++;
              break;
            case "trigger":
              summary.triggeredOpen++;
              break;
            case "close":
              if (action.outcome === "tp_hit") summary.closedTpOpen++;
              else if (action.outcome === "sl_hit") summary.closedSlOpen++;
              else summary.closedInvalidOpen++;
              break;
            case "noop":
              summary.noopOpen++;
              break;
          }
          if (args.verbose || action.kind !== "noop") {
            const ageH = ((now.getTime() - setup.ts.getTime()) / 3_600_000).toFixed(1);
            const detail = (() => {
              switch (action.kind) {
                case "noop":
                  return `noop (${action.reason})`;
                case "faulty":
                  return `FAULTY: ${action.reason}`;
                case "expire":
                  return `EXPIRE @ ${action.expiredAt}`;
                case "trigger":
                  return `TRIGGER @ ${action.triggerCandleTs}`;
                case "close":
                  return `CLOSE ${action.outcome} @ ${action.exitTs} px=${action.exitPrice} R=${action.realizedR?.toFixed(2) ?? "n/a"}${action.triggeredAt ? ` (trig=${action.triggeredAt})` : ""}`;
              }
            })();
            // eslint-disable-next-line no-console
            console.log(
              `  [${setup.id}] ${setup.symbol} ${setup.direction ?? "?"} status=${setup.status ?? "<null>"} age=${ageH}h → ${detail}`,
            );
          }
          if (action.kind !== "noop") {
            totalActions++;
            if (args.apply) {
              try {
                await applyOpenAction(setup, action, runId);
              } catch (err) {
                log.warn("validateSetups: apply failed", {
                  setupId: setup.id,
                  symbol,
                  msg: (err as Error).message,
                });
                summary.failed++;
              }
            }
          }
        } else {
          // Terminal row — faulty-data flag only (no status change).
          const faulty = checkFaulty(setup);
          if (faulty != null) {
            const alreadyFlagged = setup.payload.faultyData === true;
            if (!alreadyFlagged) {
              summary.faultyTerminal++;
              totalFaultyTerminal++;
              if (args.verbose) {
                // eslint-disable-next-line no-console
                console.log(
                  `  [${setup.id}] ${setup.symbol} status=${setup.status} → FLAG faultyData (${faulty})`,
                );
              }
              if (args.apply) {
                try {
                  await flagTerminalFaulty(setup, faulty);
                } catch (err) {
                  log.warn("validateSetups: flag faulty failed", {
                    setupId: setup.id,
                    symbol,
                    msg: (err as Error).message,
                  });
                  summary.failed++;
                }
              }
            }
          }
          // Audit closed setups (read-only, regardless of --apply).
          if (args.audit && setup.status === "closed" && candles.length > 0) {
            const finding = auditClosed(setup, candles);
            if (finding != null) {
              if (finding.mismatch === "outcome") summary.auditMismatchOutcome++;
              else if (finding.mismatch === "no_trigger_recorded") summary.auditMissingTrigger++;
              else if (finding.mismatch === "no_replay_candles") summary.auditNoCandles++;
              auditFindings.push(finding);
            }
          }
        }
      } catch (err) {
        log.warn("validateSetups: row failed", {
          setupId: setup.id,
          symbol,
          msg: (err as Error).message,
        });
        summary.failed++;
      }
    }

    summaries.push(summary);
  }

  // ─── Final report ────────────────────────────────────────────────
  // eslint-disable-next-line no-console
  console.log("\n──── Summary by symbol ────");
  // eslint-disable-next-line no-console
  console.table(
    summaries.map((s) => ({
      symbol: s.symbol,
      total: s.total,
      open: s.open,
      closed: s.closed,
      cancelled: s.cancelled,
      expired: s.expired,
      nullStatus: s.nullStatus,
      candles: s.candles,
      faultyOpen: s.faultyOpen,
      expiredOpen: s.expiredOpen,
      triggeredOpen: s.triggeredOpen,
      closedTpOpen: s.closedTpOpen,
      closedSlOpen: s.closedSlOpen,
      noopOpen: s.noopOpen,
      faultyTerminal: s.faultyTerminal,
      failed: s.failed,
    })),
  );

  if (args.audit) {
    // eslint-disable-next-line no-console
    console.log("\n──── Closed-outcome audit (read-only) ────");
    // eslint-disable-next-line no-console
    console.table(
      summaries.map((s) => ({
        symbol: s.symbol,
        closed: s.closed,
        mismatchOutcome: s.auditMismatchOutcome,
        missingTrigger: s.auditMissingTrigger,
        noCandles: s.auditNoCandles,
      })),
    );

    if (auditFindings.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`\nAudit findings (${auditFindings.length}):`);
      for (const f of auditFindings) {
        // eslint-disable-next-line no-console
        console.log(
          `  [${f.setupId}] ${f.symbol}  recorded=${f.recorded.outcome}@${f.recorded.exitTs ?? "?"}  replayed=${f.replayed.outcome ?? "<no-touch>"}@${f.replayed.candleTs ?? "?"}  reason=${f.mismatch}`,
        );
      }
      // eslint-disable-next-line no-console
      console.log("\nAudit findings are NOT auto-corrected. Review and decide per-setup.");
    } else {
      // eslint-disable-next-line no-console
      console.log("No closed-outcome mismatches detected.");
    }
  }

  // eslint-disable-next-line no-console
  console.log(
    `\nTotal open-setup actions ${args.apply ? "applied" : "planned"}: ${totalActions}`,
  );
  // eslint-disable-next-line no-console
  console.log(
    `Total terminal-row faulty flags ${args.apply ? "written" : "would write"}: ${totalFaultyTerminal}`,
  );
  if (!args.apply && (totalActions > 0 || totalFaultyTerminal > 0)) {
    // eslint-disable-next-line no-console
    console.log("Re-run with --apply to commit these corrections.");
  }

  await closePool();
}

main().catch((err) => {
  log.error("validateSetups failed", {
    msg: (err as Error).message,
    stack: (err as Error).stack,
  });
  process.exit(1);
});
