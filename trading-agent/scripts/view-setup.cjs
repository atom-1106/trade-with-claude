// Human-readable per-setup viewer for the May-30 analysis walk-through.
// Reads tmp-summaries.jsonl and prints one setup at a time.
//   node scripts/view-setup.cjs <id>
const fs = require("fs");
const id = Number(process.argv[2]);
const lines = fs
  .readFileSync("tmp-summaries.jsonl", "utf8")
  .replace(/^\uFEFF/, "")
  .split(/\r?\n/)
  .filter(Boolean);
const all = lines.map((l) => JSON.parse(l));
const s = all.find((x) => x.id === id);
if (!s) {
  console.error("not found:", id);
  process.exit(2);
}
const fmt = (v) => (v == null ? "—" : v);
const j = (v) => (v == null ? "—" : JSON.stringify(v));
const lineageStr = s.lineage
  .map((l) => `v${l.v}:${l.k}@${l.at.toString().slice(11, 19)}`)
  .join(" → ");
console.log(
  `══ S${s.id} ${s.symbol} ${s.direction} (cid=${s.clientSetupId}) ══`,
);
console.log(`Created  : ${s.ts}`);
console.log(
  `Geometry : E=${s.entry}  SL=${s.stop}  TP=${s.target}  rrTarget=${s.rrTarget}  R=${s.entryRiskDistance}`,
);
console.log(
  `Outcome  : status=${s.status}  outcome=${fmt(s.outcome)}  realizedR=${fmt(s.realizedR)}  closeSrc=${fmt(s.closeSource)}`,
);
console.log(`Rationale: ${fmt(s.rationale)}`);
console.log(`Lineage  : ${lineageStr}`);
console.log(`Adjusts  : ${j(s.appliedAdjustments)}`);
console.log(`Triggered: ${fmt(s.triggerAt)} (candle ${fmt(s.triggerCandle)})`);
if (s.updatesCount > 0) {
  console.log(`Updates  : ${s.updatesCount}`);
  for (const u of s.updates)
    console.log(`   @${u.at.toString().slice(11, 19)} patch=${u.patch}`);
}
console.log(`Cancelled: ${fmt(s.cancelAt)}  reason=${fmt(s.cancelReason)}`);
console.log(`Expired  : ${fmt(s.expiredAt)}`);
console.log(`Closed   : ${fmt(s.closedAt)}  reason=${fmt(s.closedReason)}`);
if (s.earlyCancelExit) console.log(`EarlyExit: ${j(s.earlyCancelExit)}`);
if (s.organicClose) console.log(`Organic  : ${j(s.organicClose)}`);
console.log(
  `Price    : bars=${s.priceAction.bars}  windowH=${s.priceAction.windowHigh}@${s.priceAction.windowHighAt?.toString().slice(11, 19)}  windowL=${s.priceAction.windowLow}@${s.priceAction.windowLowAt?.toString().slice(11, 19)}`,
);
console.log(
  `         : nearestApproachR=${s.priceAction.nearestApproachFromEntryR}  endRFavor=${s.priceAction.endRFavor}`,
);
if (s.postmortem) {
  console.log(
    `PM       : outcome=${s.postmortem.outcome}  mfe=${s.postmortem.mfe}R  mae=${s.postmortem.mae}R  hold=${s.postmortem.holdMinutes}min  conf=${s.postmortem.confidence}`,
  );
  if (s.postmortem.mistakes?.length)
    console.log(`PM mist  : ${j(s.postmortem.mistakes)}`);
  if (s.postmortem.contextGaps?.length)
    console.log(`PM ctxG  : ${j(s.postmortem.contextGaps)}`);
  if (s.postmortem.promptIssues?.length)
    console.log(`PM prompt: ${j(s.postmortem.promptIssues)}`);
  if (s.postmortem.toolGaps?.length)
    console.log(`PM toolG : ${j(s.postmortem.toolGaps)}`);
  if (s.postmortem.schemaGaps?.length)
    console.log(`PM schG  : ${j(s.postmortem.schemaGaps)}`);
  if (s.postmortem.whatWentRight?.length)
    console.log(`PM right : ${j(s.postmortem.whatWentRight)}`);
  if (s.postmortem.counterfactual)
    console.log(`PM cf    : ${s.postmortem.counterfactual}`);
}
