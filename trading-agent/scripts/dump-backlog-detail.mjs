import pg from "pg";
const c = new pg.Client({ connectionString: process.env.TIMESCALE_URL });
await c.connect();

// Pull all BTC/USD postmortems with full evidence
const r = await c.query(`
  select sp.setup_id, sp.outcome,
         sp.mistakes_json, sp.context_gaps_json, sp.tool_gaps_json,
         sp.prompt_issues_json, sp.schema_gaps_json, sp.what_went_right_json,
         s.payload
  from setup_postmortems sp
  join setups s on s.id = sp.setup_id
  where s.symbol = 'BTC/USD'
  order by sp.setup_id
`);

for (const row of r.rows) {
  console.log("==== setup", row.setup_id, "outcome=", row.outcome);
  const p = row.payload || {};
  console.log(
    "  payload: side=",
    p.side,
    "entry=",
    p.entry,
    "sl=",
    p.stopLoss,
    "tp=",
    p.takeProfit,
    "trigger=",
    JSON.stringify(p.trigger),
  );
  if (row.mistakes_json?.length)
    console.log("  mistakes =>", JSON.stringify(row.mistakes_json, null, 2));
  if (row.context_gaps_json?.length)
    console.log(
      "  context_gaps =>",
      JSON.stringify(row.context_gaps_json, null, 2),
    );
  if (row.tool_gaps_json?.length)
    console.log("  tool_gaps =>", JSON.stringify(row.tool_gaps_json, null, 2));
  if (row.prompt_issues_json?.length)
    console.log(
      "  prompt_issues =>",
      JSON.stringify(row.prompt_issues_json, null, 2),
    );
  if (row.schema_gaps_json?.length)
    console.log(
      "  schema_gaps =>",
      JSON.stringify(row.schema_gaps_json, null, 2),
    );
}

await c.end();
