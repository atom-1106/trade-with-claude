#!/usr/bin/env node
// Per-setup forensic dump: gathers setup row, lineage chain, postmortem,
// price action since arm, and graphiti facts (best-effort) — emits JSON
// on stdout. Used by the May-30 last-30-setups analysis.
//
//   node scripts/setup-forensics.cjs <setup_id>
//
// Reads PG conn from env or hardcoded localhost:5434/trading.

const { Client } = require("pg");
const http = require("node:http");

const SETUP_ID = Number(process.argv[2]);
if (!Number.isFinite(SETUP_ID)) {
  console.error("usage: node setup-forensics.cjs <setup_id>");
  process.exit(2);
}

const PG = {
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT || 5434),
  user: process.env.PGUSER || "trading",
  password: process.env.PGPASSWORD || "trading",
  database: process.env.PGDATABASE || "trading",
};

function postJson(path, body, timeoutMs = 15000) {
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
            resolve({ error: "parse_failed", raw: buf.slice(0, 500) });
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

(async () => {
  const c = new Client(PG);
  await c.connect();

  // 1. setup row
  const setupQ = await c.query(
    `SELECT id, symbol, ts, grade, direction, entry, stop, target, rr,
            trade_class, status, outcome, exit_price, exit_ts, realized_r,
            entry_risk_distance, close_source,
            payload
       FROM setups WHERE id = $1`,
    [SETUP_ID],
  );
  if (setupQ.rows.length === 0) {
    console.log(
      JSON.stringify({ error: "setup_not_found", setupId: SETUP_ID }),
    );
    await c.end();
    return;
  }
  const setup = setupQ.rows[0];

  // 2. lineage events (ordered)
  const lineageQ = await c.query(
    `SELECT id, version, event_kind, at, run_id, source, payload_json
       FROM setup_lineage
      WHERE setup_id = $1
      ORDER BY version ASC`,
    [SETUP_ID],
  );

  // 3. postmortem
  const pmQ = await c.query(
    `SELECT outcome, realized_r, hold_minutes, mfe, mae,
            mistakes_json, context_gaps_json, prompt_issues_json,
            tool_gaps_json, schema_gaps_json, what_went_right_json,
            counterfactual, confidence, generated_by_model, prompt_version, generated_at
       FROM setup_postmortems WHERE setup_id = $1`,
    [SETUP_ID],
  );

  // 4. price action — 1m candles from setup.ts → exit_ts (or +120 min if still open)
  const armedAt = setup.ts;
  const endAt =
    setup.exit_ts ?? new Date(new Date(armedAt).getTime() + 120 * 60 * 1000);
  const candlesQ = await c.query(
    `SELECT ts, open, high, low, close
       FROM candles
      WHERE symbol = $1 AND tf = '1min' AND ts >= $2 AND ts <= $3
      ORDER BY ts ASC
      LIMIT 600`,
    [setup.symbol, armedAt, endAt],
  );

  // 5. analyses row (LLM verdict for the same tick by run_id from created lineage)
  let analysisRow = null;
  const created = lineageQ.rows.find((r) => r.event_kind === "created");
  const createdRunId = created?.run_id ?? null;
  if (createdRunId) {
    const aQ = await c.query(
      `SELECT id, ts, verdict, grade, score, trade_class, htf_bias, payload
         FROM analyses
        WHERE payload->>'runId' = $1 OR payload->>'tickId' = $1
        ORDER BY ts DESC LIMIT 1`,
      [createdRunId],
    );
    analysisRow = aQ.rows[0] ?? null;
  }

  // 6. graphiti search (best-effort; ignored if unavailable)
  const clientSetupId = setup.payload?.clientSetupId ?? null;
  const symbol = setup.symbol;
  const q = clientSetupId
    ? `setup ${clientSetupId} ${symbol}`
    : `setup ${SETUP_ID} ${symbol} ${setup.direction}`;
  const graphiti = await postJson("/search", { query: q, limit: 10 }, 12000);

  const out = {
    setupId: SETUP_ID,
    setup,
    lineageCount: lineageQ.rows.length,
    lineage: lineageQ.rows,
    postmortem: pmQ.rows[0] ?? null,
    analysisRow,
    priceAction: {
      armedAt,
      endAt,
      candleCount: candlesQ.rows.length,
      candles: candlesQ.rows,
    },
    graphiti,
  };
  console.log(JSON.stringify(out));
  await c.end();
})().catch((e) => {
  console.error(JSON.stringify({ error: e.message, stack: e.stack }));
  process.exit(1);
});
