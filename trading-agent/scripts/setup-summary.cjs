#!/usr/bin/env node
// Per-setup *summary* extractor — reads the dump produced by
// setup-forensics.cjs and emits a tight JSON summary suitable for
// in-prompt analysis. Run for one id at a time so the upstream walk
// (May-30 last-30-setups analysis) consumes them in sequence.
//
//   node scripts/setup-summary.cjs <setup_id>
//
// Output: single-line JSON with the fields needed to judge "was the
// thesis sound, did the lifecycle handle it well, what was the lesson".

const { Client } = require("pg");

const SETUP_ID = Number(process.argv[2]);
if (!Number.isFinite(SETUP_ID)) {
  console.error("usage: node setup-summary.cjs <setup_id>");
  process.exit(2);
}

const PG = {
  host: "localhost",
  port: 5434,
  user: "trading",
  password: "trading",
  database: "trading",
};

function trunc(s, n = 240) {
  if (s == null) return null;
  const t = String(s);
  return t.length > n ? t.slice(0, n) + "…" : t;
}

(async () => {
  const c = new Client(PG);
  await c.connect();

  const sQ = await c.query(
    `SELECT id, symbol, ts, direction, entry, stop, target, rr, status, outcome,
            exit_price, exit_ts, realized_r, entry_risk_distance, close_source,
            payload
       FROM setups WHERE id = $1`,
    [SETUP_ID],
  );
  if (sQ.rows.length === 0) {
    console.log(JSON.stringify({ error: "not_found", id: SETUP_ID }));
    await c.end();
    return;
  }
  const s = sQ.rows[0];

  const lQ = await c.query(
    `SELECT version, event_kind, at, source, payload_json
       FROM setup_lineage WHERE setup_id = $1 ORDER BY version ASC`,
    [SETUP_ID],
  );
  const lineage = lQ.rows;

  const created = lineage.find((l) => l.event_kind === "created");
  const triggered = lineage.find((l) => l.event_kind === "triggered");
  const cancelled = lineage.find((l) => l.event_kind === "cancelled");
  const expired = lineage.find((l) => l.event_kind === "expired");
  const closed = lineage.find((l) => l.event_kind === "closed");
  const updates = lineage.filter((l) => l.event_kind === "updated");

  const pmQ = await c.query(
    `SELECT * FROM setup_postmortems WHERE setup_id = $1`,
    [SETUP_ID],
  );
  const pm = pmQ.rows[0] ?? null;

  const armedAt = s.ts;
  const endAt =
    s.exit_ts ??
    cancelled?.at ??
    expired?.at ??
    new Date(new Date(armedAt).getTime() + 4 * 60 * 60 * 1000);
  const cQ = await c.query(
    `SELECT ts, open, high, low, close FROM candles
      WHERE symbol = $1 AND tf = '1min' AND ts >= $2 AND ts <= $3
      ORDER BY ts ASC`,
    [s.symbol, armedAt, endAt],
  );
  const candles = cQ.rows;
  let hi = -Infinity,
    lo = Infinity,
    hiT = null,
    loT = null;
  for (const k of candles) {
    const h = Number(k.high),
      l = Number(k.low);
    if (h > hi) {
      hi = h;
      hiT = k.ts;
    }
    if (l < lo) {
      lo = l;
      loT = k.ts;
    }
  }
  // distance-to-entry-in-R (helpful when cancelled never-filled)
  const entryRiskDist =
    s.entry_risk_distance ?? Math.abs((s.entry ?? 0) - (s.stop ?? 0));
  let nearestApproachR = null;
  if (s.entry && entryRiskDist > 0) {
    let best = Infinity;
    for (const k of candles) {
      const h = Number(k.high),
        l = Number(k.low);
      if (l <= s.entry && s.entry <= h) {
        best = 0;
        break;
      }
      const d = s.entry < l ? l - s.entry : s.entry - h;
      if (d < best) best = d;
    }
    nearestApproachR = Number.isFinite(best)
      ? Number((best / entryRiskDist).toFixed(2))
      : null;
  }
  // R-from-spot at end (signed, in trade-favor direction)
  let endRSignedFavor = null;
  if (candles.length && s.entry && entryRiskDist > 0) {
    const lastClose = Number(candles[candles.length - 1].close);
    const dirSign = s.direction === "long" ? 1 : -1;
    endRSignedFavor = Number(
      (((lastClose - s.entry) * dirSign) / entryRiskDist).toFixed(2),
    );
  }

  const summary = {
    id: SETUP_ID,
    symbol: s.symbol,
    direction: s.direction,
    ts: s.ts,
    entry: s.entry,
    stop: s.stop,
    target: s.target,
    rrTarget: s.rr ? Number(s.rr.toFixed(2)) : null,
    status: s.status,
    outcome: s.outcome,
    realizedR: s.realized_r != null ? Number(s.realized_r.toFixed(2)) : null,
    closeSource: s.close_source,
    entryRiskDistance: entryRiskDist,
    rationale: trunc(created?.payload_json?.rationale, 600),
    clientSetupId: created?.payload_json?.clientSetupId,
    premiseVerb: created?.payload_json?.premiseVerb ?? null,
    expiresAt: created?.payload_json?.expiresAt ?? null,
    appliedAdjustments: created?.payload_json?.appliedAdjustments ?? [],
    extras: created?.payload_json?.extras ?? null,
    lineage: lineage.map((l) => ({
      v: l.version,
      k: l.event_kind,
      at: l.at,
      src: l.source,
    })),
    triggerAt: triggered?.at ?? null,
    triggerCandle:
      triggered?.payload_json?.triggerCandleTs ??
      triggered?.payload_json?.triggeredAt ??
      null,
    cancelAt: cancelled?.at ?? null,
    cancelReason:
      cancelled?.payload_json?.cancelReason ??
      cancelled?.payload_json?.reason ??
      cancelled?.payload_json?.cancelIntent ??
      null,
    cancelDetail: trunc(
      cancelled?.payload_json?.detail ?? cancelled?.payload_json?.note ?? null,
      300,
    ),
    expiredAt: expired?.at ?? null,
    nearestApproachFromEntry:
      expired?.payload_json?.nearestApproachFromEntry ??
      cancelled?.payload_json?.nearestApproachFromEntry ??
      null,
    updatesCount: updates.length,
    updates: updates.map((u) => ({
      at: u.at,
      patch: trunc(
        JSON.stringify(
          u.payload_json?.patch ?? u.payload_json?.mutation ?? u.payload_json,
        ),
        200,
      ),
    })),
    closedAt: closed?.at ?? null,
    closedReason: trunc(
      closed?.payload_json?.reason ??
        closed?.payload_json?.cancelIntent ??
        null,
      300,
    ),
    earlyCancelExit: closed?.payload_json?.earlyCancelOutcome ?? null,
    organicClose: closed?.payload_json?.outcome
      ? {
          outcome: closed.payload_json.outcome,
          exitPrice: closed.payload_json.exitPrice,
          realizedR: closed.payload_json.realizedR,
          firstTouchTs: closed.payload_json.firstTouchTs,
          detectionLagMs: closed.payload_json.detectionLagMs,
        }
      : null,
    postmortem: pm
      ? {
          outcome: pm.outcome,
          mfe: pm.mfe != null ? Number(pm.mfe.toFixed(2)) : null,
          mae: pm.mae != null ? Number(pm.mae.toFixed(2)) : null,
          holdMinutes: pm.hold_minutes,
          mistakes: pm.mistakes_json,
          contextGaps: pm.context_gaps_json,
          promptIssues: pm.prompt_issues_json,
          toolGaps: pm.tool_gaps_json,
          schemaGaps: pm.schema_gaps_json,
          whatWentRight: pm.what_went_right_json,
          counterfactual: trunc(pm.counterfactual, 600),
          confidence: pm.confidence,
        }
      : null,
    priceAction: {
      armedAt,
      endAt,
      bars: candles.length,
      windowHigh: Number.isFinite(hi) ? hi : null,
      windowHighAt: hiT,
      windowLow: Number.isFinite(lo) ? lo : null,
      windowLowAt: loT,
      nearestApproachFromEntryR: nearestApproachR,
      endRFavor: endRSignedFavor,
    },
  };
  console.log(JSON.stringify(summary));
  await c.end();
})().catch((e) => {
  console.error(JSON.stringify({ error: e.message, stack: e.stack }));
  process.exit(1);
});
