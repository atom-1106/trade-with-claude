/**
 * K2-R. ScoreReversalSetup — score reversal trades against a stricter rubric.
 *
 * Reversal class is allowed only when HTF is exhausting AND LTF CHoCH printed
 * (see classifyEntryAgainstHTF). Because the trade fights HTF bias, we
 * enforce stricter must-haves: LTF CHoCH, liquidity sweep at HTF extreme,
 * and premium/discount inversion (sell from premium / buy from discount).
 */

export interface ScoreReversalSetupInput {
  // Required reversal evidence
  ltfChoch: boolean;                  // CHoCH printed on entry TF
  htfExhaustion: boolean;             // 4H maturity = exhausting
  liquiditySweep: boolean;            // sweep of HTF extreme right before entry
  premiumDiscountInverted: boolean;   // sell from premium / buy from discount

  // Quality
  patternGrade: string;               // best entry signal grade
  zoneStrength: number;               // 0..10
  rrRatio: number;
  volumeConfirmed: boolean;
  sessionQuality: string;
  divergencePresent: boolean;         // RSI div in reversal direction
  confluenceCount: number;

  // Negatives
  noVolume: boolean;
  newsNear: boolean;
  wideSLRatio: boolean;
  pathBlocked: boolean;
  zoneMitigated: boolean;
}

export interface ScoreReversalSetupOutput {
  score: number;
  breakdown: {
    reversalCore: number;
    quality: number;
    deductions: number;
    deductionDetails: { factor: string; penalty: number }[];
    autoBlocks: string[];
  };
  verdict: "TAKE" | "SKIP" | "BLOCKED";
}

export function scoreReversalSetup(input: ScoreReversalSetupInput): ScoreReversalSetupOutput {
  // ── Auto-blocks: every required factor MUST be present ──
  const autoBlocks: string[] = [];
  if (!input.ltfChoch) autoBlocks.push("REVERSAL_NO_CHOCH");
  if (!input.htfExhaustion) autoBlocks.push("REVERSAL_NO_HTF_EXHAUSTION");
  if (!input.liquiditySweep) autoBlocks.push("REVERSAL_NO_SWEEP");
  if (!input.premiumDiscountInverted) autoBlocks.push("REVERSAL_NO_PD_INVERSION");

  // ── Reversal core (max 6) ──
  const reversalCore =
    (input.ltfChoch ? 2 : 0) +
    (input.htfExhaustion ? 1.5 : 0) +
    (input.liquiditySweep ? 1.5 : 0) +
    (input.premiumDiscountInverted ? 1 : 0);

  // ── Quality (max 4) ──
  const patternPts =
    input.patternGrade === "A+" ? 1.5
    : input.patternGrade === "A" ? 1
    : input.patternGrade === "B" ? 0.5
    : 0;
  const zonePts = Math.min(1, input.zoneStrength / 10);
  const rrPts = input.rrRatio >= 3 ? 1 : input.rrRatio >= 2 ? 0.6 : 0;
  const volPts = input.volumeConfirmed ? 0.5 : 0;
  const divPts = input.divergencePresent ? 0.5 : 0;
  const sessPts = input.sessionQuality === "prime" ? 0.3 : input.sessionQuality === "acceptable" ? 0.15 : 0;
  const confluencePts = Math.min(0.5, input.confluenceCount * 0.15);
  const quality = patternPts + zonePts + rrPts + volPts + divPts + sessPts + confluencePts;

  // ── Deductions ──
  const deductionDetails: { factor: string; penalty: number }[] = [];
  if (input.noVolume) deductionDetails.push({ factor: "No volume confirmation", penalty: -1 });
  if (input.newsNear) deductionDetails.push({ factor: "News within 30 min", penalty: -5 });
  if (input.wideSLRatio) deductionDetails.push({ factor: "Spread:SL ratio > 12%", penalty: -1 });
  if (input.pathBlocked) deductionDetails.push({ factor: "Path blocked before 1:1 RR", penalty: -3 });
  if (input.zoneMitigated) deductionDetails.push({ factor: "Zone mitigated 2+ times", penalty: -1 });

  const deductions = deductionDetails.reduce((s, d) => s + d.penalty, 0);
  const hardDeduction = deductionDetails.some((d) => d.penalty <= -3);

  const raw = reversalCore + quality + deductions;
  const score = Math.max(0, Math.min(10, raw));

  let verdict: ScoreReversalSetupOutput["verdict"];
  if (autoBlocks.length || hardDeduction) verdict = "BLOCKED";
  else if (score >= 8) verdict = "TAKE";
  else if (score >= 5) verdict = "SKIP";
  else verdict = "BLOCKED";

  return {
    score: Math.round(score * 10) / 10,
    breakdown: { reversalCore, quality, deductions, deductionDetails, autoBlocks },
    verdict,
  };
}
