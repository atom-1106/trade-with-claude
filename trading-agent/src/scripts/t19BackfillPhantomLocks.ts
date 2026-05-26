/**
 * T19 (2026-05-22) — one-off backfill for phantom slLocked/lockedR rows.
 *
 * Before T19, `computeLiveSetupStatus` reported in-trade metrics
 * (unrealizedR / mfeR / maeR) for armed (never-filled) setups using
 * naive (entry - spot)/risk math. The LLM followed the (correct) T15
 * lock-in-MFE rule on those phantom metrics and "trailed to BE+",
 * which `proposeMutate` accepted because the armed-cross-entry guard
 * did not yet exist. Result: rows like #432 with `slLocked=true` +
 * non-null `lockedR` + `rr=0`, despite never having been triggered.
 *
 * This script:
 *   1. Finds setups where `payload.slLocked === true` but the lineage
 *      contains no `event_kind in ('triggered','triggered_open')` row
 *      AND no `payload.triggeredAt` was ever stamped.
 *   2. Resets `payload.slLocked = false`, removes `lockedR`, and
 *      restores rr from the original arming geometry when possible.
 *   3. Appends a `correction` lineage row so the audit trail shows
 *      the cleanup.
 *
 * Dry-run by default. Pass `--apply` to write changes.
 *
 * Usage:
 *   $env:DATABASE_URL='postgres://...' ; node dist/scripts/t19BackfillPhantomLocks.js
 *   $env:DATABASE_URL='postgres://...' ; node dist/scripts/t19BackfillPhantomLocks.js --apply
 */

import { Client } from "pg";

const APPLY = process.argv.includes("--apply");

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL not set");
  const c = new Client({ connectionString: url });
  await c.connect();

  // Find candidates: slLocked=true and never triggered.
  const { rows: candidates } = await c.query(`
    SELECT s.id, s.symbol, s.direction, s.entry, s.stop, s.target,
           s.rr, s.status, s.payload
      FROM setups s
     WHERE (s.payload->>'slLocked')::text = 'true'
       AND (s.payload->>'triggeredAt') IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM setup_lineage l
          WHERE l.setup_id = s.id
            AND l.event_kind IN ('triggered','triggered_open')
       )
     ORDER BY s.id
  `);

  console.log(`Found ${candidates.length} phantom-locked setup(s).\n`);
  if (candidates.length === 0) { await c.end(); return; }

  let touched = 0;
  for (const r of candidates) {
    const id = r.id as number;
    const payload = (r.payload as Record<string, unknown>) ?? {};
    const initialStop = payload.initialStop as number | undefined;
    const entry = r.entry as number | null;
    const target = r.target as number | null;
    const dir = r.direction as string | null;

    // Recompute rr from arming geometry when possible.
    let restoredRr: number | null = null;
    if (entry != null && target != null && initialStop != null && (dir === "long" || dir === "short")) {
      const reward = Math.abs(target - entry);
      const risk = Math.abs(entry - initialStop);
      if (risk > 0) restoredRr = +(reward / risk).toFixed(2);
    }

    const newPayload = { ...payload };
    delete newPayload.lockedR;
    newPayload.slLocked = false;
    newPayload.t19Correction = {
      at: new Date().toISOString(),
      priorSlLocked: true,
      priorLockedR: payload.lockedR ?? null,
      restoredRr,
      note: "Phantom lock cleared: setup was never triggered; pre-T19 liveStatus bug reported in-trade metrics on an armed pending order.",
    };

    console.log(`  #${id} ${r.symbol} ${dir} entry=${entry} stop=${r.stop} status=${r.status}`);
    console.log(`       priorLockedR=${payload.lockedR ?? "null"} → restoredRr=${restoredRr ?? "n/a"}`);

    if (APPLY) {
      await c.query(
        `UPDATE setups
            SET payload = $2::jsonb,
                rr = COALESCE($3, rr)
          WHERE id = $1`,
        [id, JSON.stringify(newPayload), restoredRr],
      );
      await c.query(
        `INSERT INTO setup_lineage (setup_id, version, event_kind, at, source, payload_json)
         VALUES (
           $1,
           COALESCE((SELECT MAX(version) FROM setup_lineage WHERE setup_id=$1), 0) + 1,
           'updated',
           NOW(),
           'script:t19BackfillPhantomLocks',
           $2::jsonb
         )`,
        [id, JSON.stringify({ reason: "t19_phantom_lock_cleared", restoredRr, priorLockedR: payload.lockedR ?? null, correction: true })],
      );
      touched++;
    }
  }

  console.log(`\n${APPLY ? "Applied" : "DRY RUN"}: ${APPLY ? touched : candidates.length} setup(s) ${APPLY ? "corrected" : "would be corrected"}.`);
  if (!APPLY) console.log("Re-run with --apply to write changes.");
  await c.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
