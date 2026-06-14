#!/usr/bin/env tsx
/** Cancel stale mt5-lifecycle-walkthrough setups left in armed/triggered_open. */
try { (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env"); } catch { /* optional */ }

import { getPool } from "../src/db/timescale.js";

async function main(): Promise<void> {
  const { rows } = await getPool().query<{ id: number; status: string; symbol: string }>(
    `SELECT id, status, symbol FROM setups
     WHERE status IN ('armed', 'triggered_open')
       AND (
         trade_class = 'mt5_walkthrough'
         OR payload->>'walkthrough' IS NOT NULL
         OR payload->>'clientSetupId' LIKE 'tool-walk-%'
         OR payload->>'clientSetupId' LIKE '%mt5-walk-%'
       )
     ORDER BY id`,
  );
  if (!rows.length) {
    console.log("No stale walkthrough setups found.");
    return;
  }
  const ids = rows.map((r) => r.id);
  await getPool().query(
    `UPDATE setups SET status='cancelled' WHERE id = ANY($1::int[])`,
    [ids],
  );
  console.log(`Cancelled ${ids.length} walkthrough setup(s):`, rows);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
