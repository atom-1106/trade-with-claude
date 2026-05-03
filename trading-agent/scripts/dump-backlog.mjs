// One-shot reporter: pulls improvement_candidates + recent BTC/USD postmortems.
// Usage: TIMESCALE_URL=... node trading-agent/scripts/dump-backlog.mjs
import pg from "pg";
const { Client } = pg;

const url = process.env.TIMESCALE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("set TIMESCALE_URL");
  process.exit(1);
}

const c = new Client({ connectionString: url });
await c.connect();

console.log("\n=== improvement_candidates (occurrence DESC) ===");
const r1 = await c.query(`
  SELECT kind, class, occurrence_count, distinct_setups,
         to_char(first_seen,'YYYY-MM-DD HH24:MI') AS first_seen,
         to_char(last_seen,'YYYY-MM-DD HH24:MI')  AS last_seen,
         round(avg_confidence::numeric, 2) AS avg_conf,
         status
    FROM improvement_candidates
   ORDER BY occurrence_count DESC, last_seen DESC
`);
console.table(r1.rows);

console.log("\n=== latest BTC/USD postmortems (last 10) ===");
const r2 = await c.query(`
  SELECT p.setup_id, s.symbol,
         to_char(p.generated_at,'YYYY-MM-DD HH24:MI') AS gen_at,
         p.outcome, p.confidence,
         jsonb_array_length(coalesce(p.mistakes_json,'[]'::jsonb))      AS n_mistakes,
         jsonb_array_length(coalesce(p.context_gaps_json,'[]'::jsonb))  AS n_ctx,
         jsonb_array_length(coalesce(p.prompt_issues_json,'[]'::jsonb)) AS n_prompt,
         jsonb_array_length(coalesce(p.tool_gaps_json,'[]'::jsonb))     AS n_tool,
         jsonb_array_length(coalesce(p.schema_gaps_json,'[]'::jsonb))   AS n_schema
    FROM setup_postmortems p
    JOIN setups s ON s.id = p.setup_id
   WHERE s.symbol = 'BTC/USD'
   ORDER BY p.generated_at DESC
   LIMIT 10
`);
console.table(r2.rows);

console.log("\n=== raw findings for BTC/USD (most recent 5 postmortems) ===");
const r3 = await c.query(`
  SELECT p.setup_id, p.outcome, p.confidence,
         p.mistakes_json, p.context_gaps_json,
         p.prompt_issues_json, p.tool_gaps_json, p.schema_gaps_json,
         p.what_went_right_json
    FROM setup_postmortems p
    JOIN setups s ON s.id = p.setup_id
   WHERE s.symbol = 'BTC/USD'
   ORDER BY p.generated_at DESC
   LIMIT 5
`);
for (const row of r3.rows) {
  console.log(
    "---- setup",
    row.setup_id,
    "outcome=",
    row.outcome,
    "conf=",
    row.confidence,
  );
  for (const k of [
    "mistakes_json",
    "context_gaps_json",
    "prompt_issues_json",
    "tool_gaps_json",
    "schema_gaps_json",
    "what_went_right_json",
  ]) {
    const v = row[k];
    if (Array.isArray(v) && v.length) {
      console.log("  ", k, "=>");
      for (const e of v) console.log("    -", JSON.stringify(e));
    }
  }
}

await c.end();
