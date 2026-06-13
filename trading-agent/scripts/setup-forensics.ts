// Forensic dump for a single setup id. Writes JSON to stdout.
// Pulls: setup row, lineage events, postmortem, originating analysis snapshot,
// candle window (1m + 15m around setup), and graphiti search for the setup.
//
// Run via: npx tsx scripts/setup-forensics.ts <id>

import { getPool, getCandlesBetween } from "../src/db/timescale.js";

async function main() {
  const id = Number(process.argv[2]);
  if (!Number.isFinite(id)) {
    console.error("usage: setup-forensics.ts <id>");
    process.exit(2);
  }
  const p = getPool();

  const setupQ = await p.query(
    `SELECT * FROM setups WHERE id = $1`, [id],
  );
  if (setupQ.rows.length === 0) {
    console.error("setup not found");
    process.exit(1);
  }
  const setup = setupQ.rows[0];

  const lineageQ = await p.query(
    `SELECT id, version, event_kind, at, source, run_id, payload_json
     FROM setup_lineage WHERE setup_id = $1 ORDER BY version ASC`, [id],
  );

  const postmortemQ = await p.query(
    `SELECT * FROM setup_postmortems WHERE setup_id = $1 LIMIT 1`, [id],
  );

  // Originating analysis (for the rationale + tool calls + verdict).
  // analysis_id stored as text in payload; also try matching run_id.
  const analysisId = setup.payload?.analysisId ?? null;
  const runId = setup.payload?.runId ?? null;
  let analysisQ: { rows: unknown[] } = { rows: [] };
  if (analysisId) {
    analysisQ = await p.query(
      `SELECT id, symbol, ts, verdict, grade, score, htf_bias, payload
       FROM setup_analyses WHERE id = $1::int LIMIT 1`,
      [Number(analysisId)],
    ).catch(async () => {
      // table name may differ — try analyses
      return await p.query(
        `SELECT id, symbol, ts, payload FROM analyses WHERE id = $1::int LIMIT 1`,
        [Number(analysisId)],
      ).catch(() => ({ rows: [] }));
    });
  }
  if (analysisQ.rows.length === 0 && runId) {
    analysisQ = await p.query(
      `SELECT id, symbol, ts, payload FROM analyses WHERE payload->>'runId' = $1 LIMIT 1`,
      [String(runId)],
    ).catch(() => ({ rows: [] }));
  }

  // Candle window: 30m before arm to 30m after exit (or now).
  const armTs = setup.ts as Date;
  const exitTs = (setup.exit_ts as Date | null) ?? new Date();
  const winStart = new Date(armTs.getTime() - 30 * 60_000);
  const winEnd = new Date(exitTs.getTime() + 30 * 60_000);
  const m1 = await getCandlesBetween(setup.symbol, "1min", winStart, winEnd, 5000)
    .catch((e: Error) => { console.error("m1 fetch failed", e.message); return []; });
  const m15 = await getCandlesBetween(setup.symbol, "15min", winStart, winEnd, 500)
    .catch((e: Error) => { console.error("m15 fetch failed", e.message); return []; });

  // Compute MFE / MAE from trigger (or arm) to exit (or now).
  const startTs = (setup.payload?.triggeredAt
    ? new Date(setup.payload.triggeredAt)
    : armTs) as Date;
  const computeStart = startTs.getTime();
  const computeEnd = exitTs.getTime();
  const inWindow = m1.filter(
    (c) => Date.parse(c.timestamp) >= computeStart && Date.parse(c.timestamp) <= computeEnd,
  );
  const dirSign = setup.direction === "long" ? 1 : -1;
  const entry = Number(setup.entry);
  const stop = Number(setup.stop);
  const riskPerR = Math.abs(entry - stop) || 1;
  let mfeR = 0, maeR = 0, mfePrice = entry, maePrice = entry;
  for (const c of inWindow) {
    const high = Number(c.high), low = Number(c.low);
    const fav = setup.direction === "long" ? high : low;
    const adv = setup.direction === "long" ? low : high;
    const favR = (dirSign * (fav - entry)) / riskPerR;
    const advR = (dirSign * (adv - entry)) / riskPerR;
    if (favR > mfeR) { mfeR = favR; mfePrice = fav; }
    if (advR < maeR) { maeR = advR; maePrice = adv; }
  }

  const out = {
    setup,
    lineage: lineageQ.rows,
    postmortem: postmortemQ.rows[0] ?? null,
    analysis: analysisQ.rows[0] ?? null,
    candleStats: {
      m1Count: m1.length,
      m15Count: m15.length,
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      computeStart: startTs.toISOString(),
      computeEnd: exitTs.toISOString(),
      mfeR: Number(mfeR.toFixed(3)),
      maeR: Number(maeR.toFixed(3)),
      mfePrice,
      maePrice,
      firstM1Ts: m1[0]?.timestamp ?? null,
      lastM1Ts: m1[m1.length - 1]?.timestamp ?? null,
    },
    // Compact m1 sample: every 5th bar to keep output readable.
    m1Sample: m1.filter((_, i) => i % 5 === 0).map((c) => ({
      ts: c.timestamp,
      o: Number(c.open), h: Number(c.high), l: Number(c.low), c: Number(c.close),
    })),
    m15: m15.map((c) => ({
      ts: c.timestamp,
      o: Number(c.open), h: Number(c.high), l: Number(c.low), c: Number(c.close),
    })),
  };
  console.log(JSON.stringify(out, null, 2));
  await p.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
