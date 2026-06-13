#!/usr/bin/env node
// One-setup deep analyzer used by the May-31 post-fix walkthrough.
// Emits a single JSON blob with everything an analyst needs to judge
// the trade in isolation:
//   setup row + lineage chain + postmortem + 1m candles since arm
//   + the actual LLM analyses payload at create + every mutation
//   (so we can read the LLM rationale / mc.session / htf.bias / armed
//   geometry it actually saw, not a reconstruction).
//   + best-effort graphiti facts.
//
//   node scripts/setup-deep.cjs <setup_id>
const { Client } = require("pg");
const http = require("node:http");

const SETUP_ID = Number(process.argv[2]);
if (!Number.isFinite(SETUP_ID)) {
  console.error("usage: node setup-deep.cjs <setup_id>");
  process.exit(2);
}
const PG = {
  host: "localhost",
  port: 5434,
  user: "trading",
  password: "trading",
  database: "trading",
};

function postJson(path, body, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        host: "localhost",
        port: 8765,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => {
          buf += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(buf));
          } catch {
            resolve({ error: "parse_failed" });
          }
        });
      },
    );
    req.on("error", (e) => resolve({ error: e.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ error: "timeout" });
    });
    req.write(data);
    req.end();
  });
}

function trunc(s, n = 600) {
  if (s == null) return null;
  const t = typeof s === "string" ? s : JSON.stringify(s);
  return t.length > n ? t.slice(0, n) + "…" : t;
}

(async () => {
  const c = new Client(PG);
  await c.connect();

  const sQ = await c.query(`SELECT * FROM setups WHERE id = $1`, [SETUP_ID]);
  if (!sQ.rows.length) {
    console.log(JSON.stringify({ error: "not_found", id: SETUP_ID }));
    await c.end();
    return;
  }
  const s = sQ.rows[0];

  const lQ = await c.query(
    `SELECT id, version, event_kind, at, run_id, source, payload_json FROM setup_lineage WHERE setup_id = $1 ORDER BY version ASC`,
    [SETUP_ID],
  );
  const lineage = lQ.rows;

  const pmQ = await c.query(
    `SELECT * FROM setup_postmortems WHERE setup_id = $1`,
    [SETUP_ID],
  );
  const pm = pmQ.rows[0] ?? null;

  // Gather every analyses row in the lineage time window — we will
  // correlate each lineage event to the closest analyses row by ts
  // (analyses use tick-runId, lineage events use tool-runId so direct
  // runId match doesn't work).
  const lineageStart = lineage[0]?.at ?? s.ts;
  const lineageEnd = lineage[lineage.length - 1]?.at ?? s.exit_ts ?? new Date();
  const allAnalysesQ = await c.query(
    `SELECT id, ts, verdict, grade, score, trade_class, htf_bias, payload
       FROM analyses
      WHERE symbol = $1
        AND ts >= $2::timestamptz - interval '2 minutes'
        AND ts <= $3::timestamptz + interval '2 minutes'
      ORDER BY ts ASC`,
    [s.symbol, lineageStart, lineageEnd],
  );
  const allAnalyses = allAnalysesQ.rows;
  function findAnalysisFor(eventAtIso) {
    const eventMs = new Date(eventAtIso).getTime();
    let best = null,
      bestDelta = Infinity;
    for (const a of allAnalyses) {
      const d = Math.abs(new Date(a.ts).getTime() - eventMs);
      if (d < bestDelta) {
        bestDelta = d;
        best = a;
      }
    }
    // require analysis within 5 minutes of the lineage event
    if (best && bestDelta <= 5 * 60 * 1000) return best;
    return null;
  }

  // price action 1m since arm → exit/cancel/expire/now+4h
  const armedAt = s.ts;
  const closed = lineage.find((l) => l.event_kind === "closed");
  const cancelled = lineage.find((l) => l.event_kind === "cancelled");
  const expired = lineage.find((l) => l.event_kind === "expired");
  const endAt =
    s.exit_ts ??
    closed?.at ??
    cancelled?.at ??
    expired?.at ??
    new Date(new Date(armedAt).getTime() + 4 * 3600 * 1000);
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
  const entryRiskDist =
    s.entry_risk_distance ??
    (s.entry != null && s.stop != null
      ? Math.abs(Number(s.entry) - Number(s.stop))
      : null);
  let nearestApproachR = null;
  if (s.entry != null && entryRiskDist) {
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
      ? Number((best / entryRiskDist).toFixed(3))
      : null;
  }
  let endRSignedFavor = null;
  if (candles.length && s.entry != null && entryRiskDist) {
    const lastClose = Number(candles[candles.length - 1].close);
    const dirSign = s.direction === "long" ? 1 : -1;
    endRSignedFavor = Number(
      (((lastClose - Number(s.entry)) * dirSign) / entryRiskDist).toFixed(3),
    );
  }

  const created = lineage.find((l) => l.event_kind === "created");
  const cidQ =
    created?.payload_json?.clientSetupId ?? s.payload?.clientSetupId ?? null;
  const graphiti = await postJson(
    "/search",
    { query: `setup ${cidQ ?? SETUP_ID} ${s.symbol} ${s.direction}`, limit: 8 },
    4000,
  );

  // For each lineage event with a run_id, pull a focused slice of the
  // LLM context — not the full bundle (too big), but enough to judge
  // what the agent was reasoning over:
  //   deterministic.session, deterministic.htfBias, deterministic.volatility,
  //   deterministic.microstructure, deterministic.finalVerdict
  //   agentEnvelope.analysis, agentEnvelope.armedSetups, agentEnvelope.setupMutations,
  //   agentEnvelope.immediateAction, agentEnvelope.managementNotes, agentEnvelope.uncertaintyFlags
  function compressAnalysis(a) {
    const p = a.payload ?? {};
    const det = p.deterministic ?? {};
    const env = p.agentEnvelope ?? {};
    return {
      analysisId: a.id,
      ts: a.ts,
      verdict: a.verdict,
      trade_class: a.trade_class,
      htf_bias: a.htf_bias,
      score: a.score,
      grade: a.grade,
      det: {
        session: det.session ?? null,
        htfBias: det.htfBias ?? null,
        volatility: det.volatility ?? null,
        microstructure: det.microstructure
          ? {
              range: det.microstructure.range,
              dailyRange: det.microstructure.dailyRange,
              mcSession: det.microstructure.session,
            }
          : null,
        finalVerdict: det.finalVerdict ?? null,
      },
      envelope: {
        analysis: trunc(env.analysis, 800),
        armedSetups: env.armedSetups ?? [],
        setupMutations: env.setupMutations ?? [],
        immediateAction: env.immediateAction ?? null,
        managementNotes: trunc(env.managementNotes, 400),
        uncertaintyFlags: env.uncertaintyFlags ?? [],
      },
      agentMeta: p.agentMeta
        ? {
            turns: p.agentMeta.turns,
            tools: p.agentMeta.tools,
            usdCost: p.agentMeta.usdCost,
            model: p.agentMeta.model,
            durationMs: p.agentMeta.durationMs,
          }
        : null,
    };
  }
  const llmContextByEvent = lineage.map((l) => {
    const a = findAnalysisFor(l.at);
    return {
      version: l.version,
      eventKind: l.event_kind,
      at: l.at,
      runId: l.run_id,
      source: l.source,
      eventPayload: l.payload_json,
      analysis: a ? compressAnalysis(a) : null,
    };
  });

  const out = {
    setupId: SETUP_ID,
    setup: {
      id: s.id,
      symbol: s.symbol,
      ts: s.ts,
      direction: s.direction,
      entry: s.entry,
      stop: s.stop,
      target: s.target,
      rr: s.rr,
      status: s.status,
      outcome: s.outcome,
      exit_price: s.exit_price,
      exit_ts: s.exit_ts,
      realized_r: s.realized_r,
      close_source: s.close_source,
      entry_risk_distance: entryRiskDist,
      payload: s.payload,
    },
    lineageCount: lineage.length,
    postmortem: pm,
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
    llmContextByEvent,
    graphiti,
  };
  console.log(JSON.stringify(out, null, 2));
  await c.end();
})().catch((e) => {
  console.error(JSON.stringify({ error: e.message, stack: e.stack }));
  process.exit(1);
});
