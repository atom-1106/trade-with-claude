/**
 * K3. PreEntryChecklist — Binary pass/fail gate. ANY blocking failure = NO TRADE.
 */

export interface PreEntryChecklistInput {
  dataFresh: boolean;
  dataIntegral: boolean;
  accountHealthy: boolean;
  noAbnormalVol: boolean;
  noNews: boolean;
  inSession: boolean;
  drawdownOk: boolean;
  consecutiveLossesOk: boolean;
  trendClear: boolean;
  zoneValid: boolean;
  patternConfirmed: boolean;
  candleClosed: boolean;
  locationCorrect: boolean;
  volumeOk: boolean;
  rrValid: boolean;
  exposureOk: boolean;
  correlationOk: boolean;
  spreadOk: boolean;
  scoreAboveThreshold: boolean;
  noConflicts: boolean;
  rangeNotExhausted: boolean;
}

interface CheckFailure {
  check: string;
  reason: string;
  severity: "blocking" | "warning";
}

export interface PreEntryChecklistOutput {
  pass: boolean;
  failures: CheckFailure[];
  blockingCount: number;
  warningCount: number;
}

const BLOCKING_CHECKS: [keyof PreEntryChecklistInput, string][] = [
  ["dataFresh", "Data is stale"],
  ["dataIntegral", "Data integrity compromised"],
  ["accountHealthy", "Account health check failed"],
  ["noNews", "High-impact news nearby"],
  ["inSession", "Outside active session"],
  ["drawdownOk", "Drawdown limit exceeded"],
  ["consecutiveLossesOk", "Consecutive loss limit hit"],
  ["trendClear", "No clear trend direction"],
  ["zoneValid", "No valid zone for entry"],
  ["patternConfirmed", "No confirmed entry pattern"],
  ["candleClosed", "Signal candle not closed"],
  ["locationCorrect", "Wrong premium/discount location"],
  ["rrValid", "Risk:reward below minimum"],
  ["exposureOk", "Maximum exposure exceeded"],
  ["spreadOk", "Spread too wide"],
  ["scoreAboveThreshold", "Setup score below threshold"],
  ["noConflicts", "Unresolved signal conflicts"],
];

const WARNING_CHECKS: [keyof PreEntryChecklistInput, string][] = [
  ["noAbnormalVol", "Abnormal volatility detected"],
  ["volumeOk", "No volume confirmation"],
  ["correlationOk", "Correlated exposure risk"],
  ["rangeNotExhausted", "Daily range nearly exhausted"],
];

export function preEntryChecklist(input: PreEntryChecklistInput): PreEntryChecklistOutput {
  const failures: CheckFailure[] = [];

  for (const [key, reason] of BLOCKING_CHECKS) {
    if (!input[key]) failures.push({ check: key, reason, severity: "blocking" });
  }
  for (const [key, reason] of WARNING_CHECKS) {
    if (!input[key]) failures.push({ check: key, reason, severity: "warning" });
  }

  const blockingCount = failures.filter(f => f.severity === "blocking").length;
  const warningCount = failures.filter(f => f.severity === "warning").length;

  return { pass: blockingCount === 0, failures, blockingCount, warningCount };
}
