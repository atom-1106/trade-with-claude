// Compact per-setup digest: facts only, no candle dumps.
// Run via: npx tsx scripts/setup-digest.ts <id> [...ids]

import { getPool, getCandlesBetween } from "../src/db/timescale.js";

interface Lite { timestamp: string; open: number; high: number; low: number; close: number }

async function digest(p: { query: (q: string, args?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, id: number) {
  const setup = (await p.query(`SELECT * FROM setups WHERE id = $1`, [id])).rows[0];
  if (!setup) return { id, error: "not_found" };
  const lineage = (await p.query(
    `SELECT version, event_kind, at, source, run_id, payload_json
     FROM setup_lineage WHERE setup_id = $1 ORDER BY version ASC`, [id],
  )).rows;
  const postmortem = (await p.query(
    `SELECT outcome, realized_r, hold_minutes, mfe, mae, confidence,
            mistakes_json AS mistakes,
            context_gaps_json AS context_gaps,
            prompt_issues_json AS prompt_issues,
            tool_gaps_json AS tool_gaps,
            schema_gaps_json AS schema_gaps,
            what_went_right_json AS what_went_right,
            counterfactual
     FROM setup_postmortems WHERE setup_id = $1 LIMIT 1`, [id],
  )).rows[0] ?? null;

  const direction = setup.direction as string;
  const entry = Number(setup.entry);
  const stop = Number(setup.stop);
  const target = Number(setup.target);
  const armTs = setup.ts as Date;
  const exitTs = (setup.exit_ts as Date | null) ?? new Date();
  const triggeredAt = (setup.payload as Record<string, unknown>)?.triggeredAt as string | null | undefined;
  const computeStartIso = triggeredAt ?? armTs.toISOString();
  const computeStartMs = Date.parse(computeStartIso);
  const computeEndMs = exitTs.getTime();
  // Window from arm-30m to exit+60m to catch what-if-we-held outcomes.
  const winStart = new Date(armTs.getTime() - 30 * 60_000);
  const winEnd = new Date(exitTs.getTime() + 4 * 60 * 60_000);
  const m1 = await getCandlesBetween(setup.symbol as string, "1min", winStart, winEnd, 5000)
    .catch(() => [] as Lite[]) as unknown as Lite[];

  const dirSign = direction === "long" ? 1 : -1;
  const riskPerR = Math.abs(entry - stop) || 1;
  let mfeR = 0, maeR = 0, mfeTs = "", maeTs = "";
  // What-if-held: scan the FULL post-arm window for ultimate MFE/MAE outside trade lifetime
  let postExitMfeR = 0, postExitMaeR = 0;
  let tpHitTs: string | null = null;
  let slHitTs: string | null = null;
  for (const c of m1) {
    const ms = Date.parse(c.timestamp);
    if (ms < Date.parse(armTs.toISOString())) continue;
    const high = Number(c.high), low = Number(c.low);
    const fav = direction === "long" ? high : low;
    const adv = direction === "long" ? low : high;
    const favR = (dirSign * (fav - entry)) / riskPerR;
    const advR = (dirSign * (adv - entry)) / riskPerR;
    // Within the live trade window:
    if (ms >= computeStartMs && ms <= computeEndMs) {
      if (favR > mfeR) { mfeR = favR; mfeTs = c.timestamp; }
      if (advR < maeR) { maeR = advR; maeTs = c.timestamp; }
    }
    // Beyond exit (what-if held)
    if (ms > computeEndMs) {
      if (favR > postExitMfeR) postExitMfeR = favR;
      if (advR < postExitMaeR) postExitMaeR = advR;
    }
    // First TP/SL touch from arm (regardless of fill)
    const tpHit = direction === "long" ? high >= target : low <= target;
    const slHit = direction === "long" ? low <= stop : high >= stop;
    if (!tpHitTs && tpHit) tpHitTs = c.timestamp;
    if (!slHitTs && slHit) slHitTs = c.timestamp;
  }

  return {
    id: setup.id,
    symbol: setup.symbol,
    direction,
    grade: setup.grade,
    status: setup.status,
    outcome: setup.outcome,
    realized_r: setup.realized_r,
    entry, stop, target,
    rr_planned: setup.rr,
    armTs: armTs.toISOString(),
    triggeredAt,
    exitTs: setup.exit_ts ?? null,
    exitPrice: setup.exit_price,
    rationale: (setup.payload as Record<string, unknown>)?.rationale as string,
    evidenceIds: (setup.payload as Record<string, unknown>)?.evidenceIds as string[] | undefined,
    cancelReason: (setup.payload as Record<string, unknown>)?.cancelReason as string | undefined,
    lineageEvents: lineage.map((l) => ({
      v: l.version,
      kind: l.event_kind,
      at: l.at,
      src: l.source,
      reason: (l.payload_json as Record<string, unknown>)?.reason
           ?? (l.payload_json as Record<string, unknown>)?.thinkingDelta
           ?? (l.payload_json as Record<string, unknown>)?.cancelIntent,
    })),
    closeReason: (lineage.find((l) => (l.event_kind === "cancelled" || l.event_kind === "closed"))?.payload_json as Record<string, unknown>)?.reason ?? null,
    closeIntent: (lineage.find((l) => l.event_kind === "cancelled" || l.event_kind === "closed")?.payload_json as Record<string, unknown>)?.cancelIntent ?? null,
    earlyCancelOutcome: (lineage.find((l) => (l.event_kind === "cancelled" || l.event_kind === "closed"))?.payload_json as Record<string, unknown>)?.earlyCancelOutcome ?? null,
    postmortem,
    candleStats: {
      m1Count: m1.length,
      mfeR: Number(mfeR.toFixed(2)),
      mfeTs,
      maeR: Number(maeR.toFixed(2)),
      maeTs,
      postExitMfeR: Number(postExitMfeR.toFixed(2)),
      postExitMaeR: Number(postExitMaeR.toFixed(2)),
      tpHitTs,
      slHitTs,
      tpHitMins: tpHitTs ? Math.round((Date.parse(tpHitTs) - Date.parse(armTs.toISOString())) / 60000) : null,
      slHitMins: slHitTs ? Math.round((Date.parse(slHitTs) - Date.parse(armTs.toISOString())) / 60000) : null,
    },
  };
}

(async () => {
  const ids = process.argv.slice(2).map(Number).filter(Number.isFinite);
  if (ids.length === 0) { console.error("usage: setup-digest.ts <id> [...]"); process.exit(2); }
  const p = getPool();
  const out = [];
  for (const id of ids) out.push(await digest(p as never, id));
  console.log(JSON.stringify(out, null, 2));
  await p.end();
})().catch((e) => { console.error(e); process.exit(1); });
