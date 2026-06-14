/**
 * DB helpers for MT5 live execution — session tracking, action audit, setup reads.
 */
import { getPool } from "../db/timescale.js";

export interface BrokerExecSessionRow {
  id: number;
  startedAt: Date;
  endedAt: Date | null;
  endedReason: string | null;
  lossCapUsd: number;
  peakLossUsd: number;
  enabledBy: string;
}

export interface SetupBrokerRow {
  id: number;
  symbol: string;
  status: string;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  entryRiskDistance: number | null;
  payload: Record<string, unknown>;
}

export async function getActiveBrokerSession(): Promise<BrokerExecSessionRow | null> {
  const { rows } = await getPool().query(
    `SELECT id, started_at, ended_at, ended_reason, loss_cap_usd, peak_loss_usd, enabled_by
     FROM broker_exec_session
     WHERE ended_at IS NULL
     ORDER BY started_at DESC
     LIMIT 1`,
  );
  if (!rows.length) return null;
  const r = rows[0] as Record<string, unknown>;
  return {
    id: r.id as number,
    startedAt: r.started_at as Date,
    endedAt: (r.ended_at as Date | null) ?? null,
    endedReason: (r.ended_reason as string | null) ?? null,
    lossCapUsd: Number(r.loss_cap_usd),
    peakLossUsd: Number(r.peak_loss_usd ?? 0),
    enabledBy: String(r.enabled_by ?? "dashboard"),
  };
}

export async function startBrokerSession(
  lossCapUsd: number,
  enabledBy = "dashboard",
): Promise<BrokerExecSessionRow> {
  const { rows } = await getPool().query(
    `INSERT INTO broker_exec_session (loss_cap_usd, enabled_by)
     VALUES ($1, $2)
     RETURNING id, started_at, ended_at, ended_reason, loss_cap_usd, peak_loss_usd, enabled_by`,
    [lossCapUsd, enabledBy],
  );
  const r = rows[0] as Record<string, unknown>;
  return {
    id: r.id as number,
    startedAt: r.started_at as Date,
    endedAt: null,
    endedReason: null,
    lossCapUsd: Number(r.loss_cap_usd),
    peakLossUsd: 0,
    enabledBy: String(r.enabled_by),
  };
}

export async function endBrokerSession(
  sessionId: number,
  reason: string,
): Promise<void> {
  await getPool().query(
    `UPDATE broker_exec_session SET ended_at = NOW(), ended_reason = $2 WHERE id = $1`,
    [sessionId, reason],
  );
}

export async function updateSessionPeakLoss(
  sessionId: number,
  peakLossUsd: number,
): Promise<void> {
  await getPool().query(
    `UPDATE broker_exec_session
     SET peak_loss_usd = GREATEST(peak_loss_usd, $2)
     WHERE id = $1`,
    [sessionId, peakLossUsd],
  );
}

export async function logBrokerAction(input: {
  setupId?: number | null;
  sessionId?: number | null;
  action: string;
  ticket?: number | null;
  result?: string | null;
  errorCode?: string | null;
  payload?: Record<string, unknown> | null;
}): Promise<void> {
  try {
    await getPool().query(
      `INSERT INTO broker_action_log (setup_id, session_id, action, ticket, result, error_code, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        input.setupId ?? null,
        input.sessionId ?? null,
        input.action,
        input.ticket ?? null,
        input.result ?? null,
        input.errorCode ?? null,
        input.payload ? JSON.stringify(input.payload) : null,
      ],
    );
  } catch {
    /* audit must not break broker path */
  }
}

export async function getSetupForBroker(setupId: number): Promise<SetupBrokerRow | null> {
  const { rows } = await getPool().query(
    `SELECT id, symbol, status, direction, entry, stop, target, entry_risk_distance, payload
     FROM setups WHERE id = $1`,
    [setupId],
  );
  if (!rows.length) return null;
  const r = rows[0] as Record<string, unknown>;
  return {
    id: r.id as number,
    symbol: r.symbol as string,
    status: String(r.status ?? ""),
    direction: (r.direction as string | null) ?? null,
    entry: r.entry != null ? Number(r.entry) : null,
    stop: r.stop != null ? Number(r.stop) : null,
    target: r.target != null ? Number(r.target) : null,
    entryRiskDistance:
      r.entry_risk_distance != null ? Number(r.entry_risk_distance) : null,
    payload: ((r.payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>,
  };
}

export async function listBrokerActiveSetups(): Promise<SetupBrokerRow[]> {
  const { rows } = await getPool().query(
    `SELECT id, symbol, status, direction, entry, stop, target, entry_risk_distance, payload
     FROM setups
     WHERE status IN ('armed', 'triggered_open')
       AND COALESCE(payload->>'cancelled', '') <> 'true'
       AND COALESCE(payload->>'expired', '') <> 'true'
     ORDER BY id ASC`,
  );
  return rows.map((r: Record<string, unknown>) => ({
    id: r.id as number,
    symbol: r.symbol as string,
    status: String(r.status ?? ""),
    direction: (r.direction as string | null) ?? null,
    entry: r.entry != null ? Number(r.entry) : null,
    stop: r.stop != null ? Number(r.stop) : null,
    target: r.target != null ? Number(r.target) : null,
    entryRiskDistance:
      r.entry_risk_distance != null ? Number(r.entry_risk_distance) : null,
    payload: ((r.payload as Record<string, unknown> | null) ?? {}) as Record<string, unknown>,
  }));
}

export async function mergeSetupPayloadBroker(
  setupId: number,
  brokerPatch: Record<string, unknown>,
): Promise<void> {
  await getPool().query(
    `UPDATE setups
     SET payload = jsonb_set(
       COALESCE(payload, '{}'::jsonb),
       '{broker}',
       COALESCE(payload->'broker', '{}'::jsonb) || $2::jsonb,
       true
     )
     WHERE id = $1`,
    [setupId, JSON.stringify(brokerPatch)],
  );
}
