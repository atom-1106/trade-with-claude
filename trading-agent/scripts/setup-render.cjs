// Compact renderer for setup-deep.cjs JSON output.
// usage: node setup-render.cjs <path-to-json>
const fs = require("node:fs");
const p = process.argv[2];
const o = JSON.parse(fs.readFileSync(p, "utf8"));
const s = o.setup;
const pa = o.priceAction;
const pm = o.postmortem;

function trunc(x, n) {
  if (x == null) return null;
  const t = typeof x === "string" ? x : JSON.stringify(x);
  return t.length > n ? t.slice(0, n) + "…" : t;
}

console.log(
  `\n========== SETUP #${s.id} ${s.symbol} ${s.direction} ==========`,
);
console.log(
  `armed_at=${s.ts} status=${s.status} outcome=${s.outcome ?? "-"} realized_r=${s.realized_r ?? "-"} close_source=${s.close_source ?? "-"}`,
);
console.log(
  `entry=${s.entry} stop=${s.stop} target=${s.target} rr=${s.rr} risk=${s.entry_risk_distance}`,
);
console.log(
  `grade=${s.payload?.grade ?? "?"} thesis-keys: ` +
    `evidenceIds=${s.payload?.evidenceIds?.length ?? 0} confluenceCount=${s.payload?.confluenceCount} premiseVerb=${s.payload?.premiseVerb}`,
);
const adj = (s.payload?.appliedAdjustments || [])
  .map((a) => `${a.kind}(${a.detail?.reason ?? ""})`)
  .join(" | ");
if (adj) console.log(`appliedAdjustments: ${adj}`);
console.log(`rationale: ${trunc(s.payload?.rationale, 600)}`);

console.log(
  `\nPRICE: bars=${pa.bars} hi=${pa.windowHigh}@${pa.windowHighAt} lo=${pa.windowLow}@${pa.windowLowAt} nearestApproachR=${pa.nearestApproachFromEntryR} endRFavor=${pa.endRFavor}`,
);

if (pm) {
  console.log(`\nPOSTMORTEM:`);
  console.log(
    `  outcome=${pm.outcome} realized_r=${pm.realized_r} mfe=${pm.mfe} mae=${pm.mae} confidence=${pm.confidence}`,
  );
  if (pm.counterfactual)
    console.log(`  counterfactual: ${trunc(pm.counterfactual, 500)}`);
  const tagFields = [
    ["mistakes", pm.mistakes_json],
    ["context_gaps", pm.context_gaps_json],
    ["prompt_issues", pm.prompt_issues_json],
    ["tool_gaps", pm.tool_gaps_json],
    ["schema_gaps", pm.schema_gaps_json],
    ["what_went_right", pm.what_went_right_json],
  ];
  for (const [k, v] of tagFields) {
    if (Array.isArray(v) && v.length) {
      console.log(`  ${k}: ${trunc(v, 600)}`);
    }
  }
}

console.log(`\nLINEAGE (${o.lineageCount} events):`);
for (const e of o.llmContextByEvent) {
  const ep = e.eventPayload || {};
  const env = e.analysis?.envelope || {};
  const tag = `v${e.version} ${e.eventKind} ${e.at} (${e.source ?? "-"})`;
  console.log(`  -- ${tag}`);
  if (ep.thinkingDelta)
    console.log(`     thinking: ${trunc(ep.thinkingDelta, 350)}`);
  if (ep.reason) console.log(`     reason: ${ep.reason}`);
  if (ep.cancelIntent) console.log(`     cancelIntent: ${ep.cancelIntent}`);
  if (ep.priorStatus) console.log(`     priorStatus: ${ep.priorStatus}`);
  if (env.analysis && env.analysis !== ep.thinkingDelta)
    console.log(`     analysis: ${trunc(env.analysis, 350)}`);
  if (env.immediateAction)
    console.log(`     action: ${trunc(env.immediateAction, 250)}`);
  if (env.managementNotes)
    console.log(`     mgmt: ${trunc(env.managementNotes, 250)}`);
  if (env.uncertaintyFlags && env.uncertaintyFlags.length)
    console.log(`     flags: ${trunc(env.uncertaintyFlags, 200)}`);
  // Show liveStatus / unrealizedR if present in event payload
  if (ep.priceContext)
    console.log(`     priceCtx: ${trunc(ep.priceContext, 300)}`);
}

const g = o.graphiti;
if (g && !g.error) {
  console.log(`\nGRAPHITI: ${typeof g === "object" ? trunc(g, 400) : g}`);
} else {
  console.log(`\nGRAPHITI: unreachable`);
}
