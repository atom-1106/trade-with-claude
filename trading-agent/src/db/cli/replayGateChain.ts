#!/usr/bin/env node
/*
 * audit-fix-plan-may26: replayGateChain CLI
 *
 * Replays one or more setup ids through the *current* gateChain.ts logic
 * using whatever GateContext-shaped data can be reconstructed from the
 * row's payload + its v1 lineage event. Emits a CSV diff per setup so we
 * can size the impact of a new gate before flipping GATE_STRICT_V1 in
 * prod.
 *
 * Usage:
 *   bun run src/db/cli/replayGateChain.ts <setupId> [setupId ...]
 *   bun run src/db/cli/replayGateChain.ts --since 2026-05-25
 *
 * Output columns (one row per setup id):
 *   id,symbol,direction,entry,stop,target,rr,
 *   originalOutcome,replayOk,replayReason,replayTerminal,replayAdjustments
 *
 * Context fields not reconstructible from the persisted row are passed
 * as null/undefined; gates that depend on them are skipped (the chain
 * tolerates missing optional fields). This makes the CLI honest: it
 * reports only the gates that *can* be replayed deterministically.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
function loadDotEnv(): void {
  const p = resolve(process.cwd(), ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}
loadDotEnv();
import { getPool, closePool } from "../timescale.js";
import { runGateChain, type GateContext } from "../../worker/gateChain.js";
import type { ArmedSetup } from "../../agent/contracts/agentEnvelope.js";

interface SetupRow {
  id: number;
  symbol: string;
  direction: "long" | "short" | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  outcome: string | null;
  realized_r: number | null;
  payload: Record<string, unknown> | null;
  rationale: string | null;
  expires_at: string | null;
  size_hint: number | null;
}

interface LineageCreate {
  payload_json: Record<string, unknown> | null;
}

async function loadSetups(ids: number[], since: string | null, until: string | null = null): Promise<SetupRow[]> {
  const p = getPool();
  let sql = `
    SELECT id, symbol, direction, entry, stop, target, rr,
           outcome, realized_r, payload,
           (payload->>'rationale') AS rationale,
           NULL::text AS expires_at, NULL::numeric AS size_hint
      FROM setups
  `;
  const params: unknown[] = [];
  if (ids.length > 0) {
    sql += ` WHERE id = ANY($1::int[])`;
    params.push(ids);
  } else if (since) {
    sql += ` WHERE ts >= $1::timestamptz`;
    params.push(since);
    if (until) {
      sql += ` AND ts < $${params.length + 1}::timestamptz`;
      params.push(until);
    }
  } else {
    throw new Error("must supply setup ids or --since");
  }
  sql += ` ORDER BY id ASC`;
  const { rows } = await p.query(sql, params);
  return rows.map((r) => ({
    id: Number(r.id),
    symbol: String(r.symbol),
    direction: r.direction as "long" | "short" | null,
    entry: r.entry != null ? Number(r.entry) : null,
    stop: r.stop != null ? Number(r.stop) : null,
    target: r.target != null ? Number(r.target) : null,
    rr: r.rr != null ? Number(r.rr) : null,
    outcome: r.outcome,
    realized_r: r.realized_r != null ? Number(r.realized_r) : null,
    payload: (r.payload as Record<string, unknown> | null) ?? null,
    rationale: r.rationale,
    expires_at: r.expires_at ?? null,
    size_hint: r.size_hint != null ? Number(r.size_hint) : null,
  }));
}

async function loadCreatePayload(id: number): Promise<LineageCreate | null> {
  const p = getPool();
  const { rows } = await p.query(
    `SELECT payload_json
       FROM setup_lineage
      WHERE setup_id = $1 AND event_kind = 'created'
      ORDER BY at ASC
      LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  return { payload_json: (rows[0].payload_json as Record<string, unknown> | null) ?? null };
}

function buildArmedFromRow(row: SetupRow, create: LineageCreate | null): ArmedSetup | null {
  if (!row.direction || row.entry == null || row.stop == null || row.target == null) return null;
  // Prefer create-time geometry over current (trailed) columns for an
  // honest replay of "what the gate would have seen at arm time".
  const cp = (create?.payload_json ?? {}) as Record<string, unknown>;
  const entry = typeof cp.entry === "number" ? cp.entry : row.entry;
  const stopLoss = typeof cp.stopLoss === "number"
    ? cp.stopLoss
    : typeof cp.stop === "number" ? cp.stop : row.stop;
  const takeProfit = typeof cp.takeProfit === "number"
    ? cp.takeProfit
    : typeof cp.target === "number" ? cp.target : row.target;
  const riskRewardR = typeof cp.riskRewardR === "number"
    ? cp.riskRewardR
    : (row.rr ?? Math.abs(takeProfit - entry) / Math.max(Math.abs(entry - stopLoss), 1e-9));
  const clientSetupId = typeof cp.clientSetupId === "string"
    ? cp.clientSetupId
    : `replay-${row.id}`;
  return {
    clientSetupId,
    symbol: row.symbol,
    direction: row.direction,
    entry,
    stopLoss,
    takeProfit,
    riskRewardR,
    expiresAt: row.expires_at ?? new Date(Date.now() + 60 * 60_000).toISOString(),
    rationale: row.rationale ?? "",
    sizeHint: row.size_hint ?? undefined,
  };
}

function buildContextFromRow(
  row: SetupRow,
  create: LineageCreate | null,
): GateContext {
  const cp = (create?.payload_json ?? {}) as Record<string, unknown>;
  const extras = (cp.extras as Record<string, unknown> | undefined) ?? {};
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const minRr = num(extras.minRr) ?? num(extras.effectiveMinRr) ?? 2.0;
  const configuredMinRr = num(extras.configuredMinRr) ?? 2.0;
  return {
    symbol: row.symbol,
    lockout: { blocked: false, window: null, message: "", minutesUntilUnlock: null },
    hasHtfAmbiguous: false,
    hasTrendMatureLate: false,
    htfBias: null,
    confluenceCount: null,
    freshHtfFvgId: null,
    blockHtfAmbiguous: false,
    blockTrendMatureLateLongs: false,
    activeDirections: new Set(),
    envelopeDirections: new Set(),
    directionLastTsMs: {},
    directionActiveSetupId: {},
    minRr,
    configuredMinRr,
    minStopDistance: num(extras.minStopDistance),
    spot: num(extras.spot),
    atr1m: num(extras.atr1m),
    stretchCandidates: Array.isArray(extras.stretchCandidates)
      ? (extras.stretchCandidates as unknown[]).filter((x): x is number => typeof x === "number")
      : [],
    findZoneBand: () => null,
    recentLossCount: 0,
    circuitBreakerLossThreshold: 0,
    circuitBreakerWindowHours: 2,
    now: () => Date.now(),
    // audit-fix-plan-may26 new optional fields. When extras carry them,
    // the new H2/H3/M3 gates fire during replay; otherwise skipped.
    htfRangePositionPct: num(extras.htfRangePositionPct),
    htfRangePolarityThreshold: num(extras.htfRangePolarityThreshold) ?? undefined,
    htfRangeOverrideBucketPct: num(extras.htfRangeOverrideBucketPct),
    spotAtCreate: num(extras.spotAtCreate) ?? num(extras.spot),
    distanceToCitedZone: num(extras.distanceToCitedZone),
    ltfAtr: num(extras.ltfAtr) ?? num(extras.atr1m),
    recentPolarityFlips: Array.isArray(extras.recentPolarityFlips)
      ? (extras.recentPolarityFlips as Array<{
          low: number; high: number;
          recordedPolarity: "support" | "resistance"; flippedAtIso: string;
        }>)
      : [],
    polarityWindowMinutes: num(extras.polarityWindowMinutes) ?? undefined,
  };
}

function csvEscape(v: unknown): string {
  if (v == null) return "";
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let since: string | null = null;
  let until: string | null = null;
  let matrix = false;
  const ids: number[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--since" && args[i + 1]) {
      since = args[++i];
    } else if (args[i] === "--until" && args[i + 1]) {
      until = args[++i];
    } else if (args[i] === "--matrix") {
      matrix = true;
    } else {
      const n = Number(args[i]);
      if (Number.isFinite(n)) ids.push(n);
    }
  }
  if (ids.length === 0 && !since) {
    // eslint-disable-next-line no-console
    console.error("usage: replayGateChain.ts <setupId> [setupId ...]  |  --since <iso> [--until <iso>] [--matrix]");
    process.exitCode = 2;
    return;
  }

  // GATE_STRICT_V1 defaults to true for the replay so new gates DO fire;
  // set GATE_STRICT_V1=false on the env to compare against pre-wave-1.
  if (process.env.GATE_STRICT_V1 == null) process.env.GATE_STRICT_V1 = "true";

  const rows = await loadSetups(ids, since, until);

  // I15 (2026-05-30 forensic): flag-matrix mode. Re-runs the same row
  // batch under multiple env-flag combinations so we can size impact of
  // each new flag (I6 dead-session, I12 regime soften) before flipping
  // it on in prod. Adds a `flagSet` column to the CSV.
  const matrixCombos: Array<{ name: string; env: Record<string, string | undefined> }> = matrix
    ? [
        { name: "baseline", env: { GATE_STRICT_V1: "true", GATE_DISABLE_DEAD_SESSION: undefined, GATE_REGIME_SOFTEN_HIGH_RR: undefined } },
        { name: "no_dead_session", env: { GATE_STRICT_V1: "true", GATE_DISABLE_DEAD_SESSION: "true", GATE_REGIME_SOFTEN_HIGH_RR: undefined } },
        { name: "regime_soften", env: { GATE_STRICT_V1: "true", GATE_DISABLE_DEAD_SESSION: undefined, GATE_REGIME_SOFTEN_HIGH_RR: "true" } },
        { name: "all_on", env: { GATE_STRICT_V1: "true", GATE_DISABLE_DEAD_SESSION: undefined, GATE_REGIME_SOFTEN_HIGH_RR: "true" } },
      ]
    : [{ name: "current", env: {} }];

  const headers = [
    "flagSet",
    "id", "symbol", "direction", "entry", "stop", "target", "rr",
    "originalOutcome", "originalRealizedR",
    "replayOk", "replayReason", "replayTerminal",
    "replayMessage", "replayAdjustments",
  ];
  // eslint-disable-next-line no-console
  console.log(headers.join(","));
  let blocked = 0;
  let total = 0;
  for (const combo of matrixCombos) {
    // Snapshot + apply env, restore after the inner loop.
    const snap: Record<string, string | undefined> = {};
    for (const k of Object.keys(combo.env)) {
      snap[k] = process.env[k];
      if (combo.env[k] === undefined) delete process.env[k];
      else process.env[k] = combo.env[k];
    }
    try {
      for (const row of rows) {
        const create = await loadCreatePayload(row.id);
        const armed = buildArmedFromRow(row, create);
        if (!armed) continue;
        const ctx = buildContextFromRow(row, create);
        const result = runGateChain(armed, ctx);
        const out = [
          combo.name,
          row.id, row.symbol, row.direction, armed.entry, armed.stopLoss,
          armed.takeProfit, armed.riskRewardR.toFixed(2),
          row.outcome, row.realized_r,
          result.ok,
          result.ok ? "" : result.reason,
          result.ok ? "" : String(result.terminal),
          result.ok ? "" : result.message,
          result.ok
            ? result.appliedAdjustments.map((a) => a.kind).join("|")
            : "",
        ];
        if (!result.ok) blocked++;
        total++;
        // eslint-disable-next-line no-console
        console.log(out.map(csvEscape).join(","));
      }
    } finally {
      for (const k of Object.keys(snap)) {
        if (snap[k] === undefined) delete process.env[k];
        else process.env[k] = snap[k];
      }
    }
  }
  // eslint-disable-next-line no-console
  console.error(`# replayed=${total} blocked=${blocked} matrix=${matrix} GATE_STRICT_V1=${process.env.GATE_STRICT_V1}`);
}

main()
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error("replayGateChain failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
