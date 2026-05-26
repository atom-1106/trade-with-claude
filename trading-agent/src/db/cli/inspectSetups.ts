#!/usr/bin/env node
// One-off: print setup status distribution + a few sample rows.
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

async function main(): Promise<void> {
  const p = getPool();
  const total = await p.query(`SELECT COUNT(*)::int AS n FROM setups`);
  // eslint-disable-next-line no-console
  console.log("total setups:", total.rows[0].n);

  const byStatus = await p.query(
    `SELECT COALESCE(status,'<null>') AS status, COUNT(*)::int AS n
       FROM setups GROUP BY 1 ORDER BY 2 DESC`,
  );
  // eslint-disable-next-line no-console
  console.log("\nby status:");
  // eslint-disable-next-line no-console
  console.table(byStatus.rows);

  const byOutcome = await p.query(
    `SELECT COALESCE(outcome,'<null>') AS outcome, COUNT(*)::int AS n
       FROM setups GROUP BY 1 ORDER BY 2 DESC`,
  );
  // eslint-disable-next-line no-console
  console.log("\nby outcome:");
  // eslint-disable-next-line no-console
  console.table(byOutcome.rows);

  const cross = await p.query(
    `SELECT COALESCE(status,'<null>') AS status,
            COALESCE(outcome,'<null>') AS outcome,
            COUNT(*)::int AS n
       FROM setups GROUP BY 1,2 ORDER BY 3 DESC`,
  );
  // eslint-disable-next-line no-console
  console.log("\nstatus × outcome:");
  // eslint-disable-next-line no-console
  console.table(cross.rows);

  const atlas = await p.query(
    `SELECT COALESCE(payload->>'atlas','false') AS atlas, COUNT(*)::int AS n
       FROM setups GROUP BY 1`,
  );
  // eslint-disable-next-line no-console
  console.log("\nby atlas tag:");
  // eslint-disable-next-line no-console
  console.table(atlas.rows);

  const stuckArmed = await p.query(
    `SELECT id, symbol, ts, status, outcome,
            payload->>'expiresAt' AS expires_at,
            payload->>'triggered' AS p_triggered,
            payload->>'expired'   AS p_expired,
            payload->>'cancelled' AS p_cancelled,
            payload->>'atlas'     AS p_atlas
       FROM setups
      WHERE status IN ('armed','triggered_open')
         OR (status IS NULL AND outcome IS NULL)
      ORDER BY ts DESC LIMIT 10`,
  );
  // eslint-disable-next-line no-console
  console.log("\nrecent open / pre-status-machine rows (sample 10):");
  // eslint-disable-next-line no-console
  console.table(stuckArmed.rows);

  const sus = await p.query(
    `SELECT id, symbol, ts, status, outcome, exit_ts,
            payload->>'expiresAt' AS expires_at,
            payload->>'triggered' AS p_triggered,
            payload->>'expired'   AS p_expired
       FROM setups
      WHERE outcome IS NULL
        AND ts < NOW() - INTERVAL '7 days'
      ORDER BY ts DESC LIMIT 10`,
  );
  // eslint-disable-next-line no-console
  console.log("\nold setups with NULL outcome (>7d, sample 10):");
  // eslint-disable-next-line no-console
  console.table(sus.rows);

  await closePool();
}
main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("failed:", (err as Error).message);
  process.exit(1);
});
