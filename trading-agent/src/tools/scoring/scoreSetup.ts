/**
 * K2. ScoreSetup — Score 0-10 with negative factor deductions.
 * ANY single deduction >= 3 → BLOCKED regardless of total score.
 */

export interface ScoreSetupInput {
  trendAlignment: boolean;
  trendMaturity: string;
  zoneStrength: number;
  patternGrade: string;
  confluenceCount: number;
  volumeConfirmed: boolean;
  rrRatio: number;
  sessionQuality: string;
  inDiscountOrPremium: boolean;
  // Negatives
  noVolume: boolean;
  wrongLocation: boolean;
  newsNear: boolean;
  zoneMitigated: boolean;
  divergenceAgainst: boolean;
  trendExhausting: boolean;
  overextended: boolean;
  wideSLRatio: boolean;
  pathBlocked: boolean;
}

export interface ScoreSetupOutput {
  score: number;
  breakdown: {
    trend: number;
    zone: number;
    pattern: number;
    confluence: number;
    volume: number;
    RR: number;
    session: number;
    deductions: number;
    deductionDetails: { factor: string; penalty: number }[];
  };
  verdict: "TAKE" | "SKIP" | "BLOCKED";
}

export function scoreSetup(input: ScoreSetupInput): ScoreSetupOutput {
  // Positives
  const trend = input.trendAlignment ? 2 : 0.5;
  const zone = Math.min(2, input.zoneStrength / 5);
  const pattern = input.patternGrade === "A+" ? 2 : input.patternGrade === "A" ? 1.5 : input.patternGrade === "B" ? 1 : 0.3;
  const confluence = Math.min(1.5, input.confluenceCount * 0.4);
  const volume = input.volumeConfirmed ? 1 : 0;
  const RR = input.rrRatio >= 3 ? 1 : input.rrRatio >= 2 ? 0.7 : input.rrRatio >= 1.5 ? 0.3 : 0;
  const session = input.sessionQuality === "prime" ? 0.5 : input.sessionQuality === "acceptable" ? 0.3 : 0;

  // Deductions
  const deductionDetails: { factor: string; penalty: number }[] = [];
  if (input.noVolume) deductionDetails.push({ factor: "No volume confirmation", penalty: -1.5 });
  if (input.wrongLocation) deductionDetails.push({ factor: "Wrong location (premium/discount)", penalty: -3 });
  if (input.newsNear) deductionDetails.push({ factor: "News within 30 min", penalty: -5 });
  if (input.zoneMitigated) deductionDetails.push({ factor: "Zone mitigated 2+ times", penalty: -1.5 });
  if (input.divergenceAgainst) deductionDetails.push({ factor: "Divergence against direction", penalty: -2 });
  if (input.trendExhausting) deductionDetails.push({ factor: "Trend exhausting", penalty: -2 });
  if (input.overextended) deductionDetails.push({ factor: "Overextended", penalty: -2 });
  if (input.wideSLRatio) deductionDetails.push({ factor: "Spread:SL ratio > 12%", penalty: -1 });
  if (input.pathBlocked) deductionDetails.push({ factor: "Path blocked before 1:1 RR", penalty: -3 });

  const deductions = deductionDetails.reduce((s, d) => s + d.penalty, 0);
  const hasAutoBlock = deductionDetails.some(d => d.penalty <= -3);

  const raw = trend + zone + pattern + confluence + volume + RR + session + deductions;
  const score = Math.max(0, Math.min(10, raw));

  let verdict: "TAKE" | "SKIP" | "BLOCKED";
  if (hasAutoBlock || score < 5) verdict = "BLOCKED";
  else if (score >= 7.5) verdict = "TAKE";
  else verdict = "SKIP";

  return {
    score: Math.round(score * 10) / 10,
    breakdown: { trend, zone, pattern, confluence, volume, RR, session, deductions, deductionDetails },
    verdict,
  };
}
