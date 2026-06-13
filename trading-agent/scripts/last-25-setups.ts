// Quick query to enumerate the last 25 setups for forensic walkthrough.
// Run via: npx tsx scripts/last-25-setups.ts
import { getPool } from "../src/db/timescale.js";

(async () => {
  const p = getPool();
  const r = await p.query(`
    SELECT
      id, symbol, grade, direction, ts, exit_ts,
      entry, stop, target, rr, trade_class,
      status, outcome, realized_r, exit_price,
      payload->>'triggeredAt' AS triggered_at,
      payload->>'analysisId' AS analysis_id,
      payload->>'runId' AS run_id,
      payload->>'clientSetupId' AS client_setup_id,
      payload->>'rationale' AS rationale,
      payload->>'cancelReason' AS cancel_reason,
      payload->>'expiresAt' AS expires_at
    FROM setups
    ORDER BY id DESC
    LIMIT 25
  `);
  console.log(JSON.stringify(r.rows, null, 2));
  await p.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
