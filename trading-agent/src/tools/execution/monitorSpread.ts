/**
 * J1. MonitorSpread — Hard rule: spreadToSLRatio > 15% → BLOCK.
 */

export interface MonitorSpreadInput {
  symbol: string;
  currentSpread: number;
  averageSpread: number;
  slDistance: number; // pips
}

export interface MonitorSpreadOutput {
  acceptable: boolean;
  spreadPips: number;
  spreadToSLRatio: number;
  spreadVsAverage: number;
  reason?: string;
}

export function monitorSpread(input: MonitorSpreadInput): MonitorSpreadOutput {
  const { currentSpread, averageSpread, slDistance } = input;
  const spreadToSLRatio = slDistance > 0 ? (currentSpread / slDistance) * 100 : 100;
  const spreadVsAverage = averageSpread > 0 ? currentSpread / averageSpread : 1;

  const reasons: string[] = [];
  if (spreadToSLRatio > 15) reasons.push(`Spread:SL ratio ${spreadToSLRatio.toFixed(1)}% exceeds 15%`);
  if (spreadVsAverage > 3) reasons.push(`Spread ${spreadVsAverage.toFixed(1)}x above average`);

  return {
    acceptable: reasons.length === 0,
    spreadPips: currentSpread,
    spreadToSLRatio: Math.round(spreadToSLRatio * 10) / 10,
    spreadVsAverage: Math.round(spreadVsAverage * 100) / 100,
    reason: reasons.length > 0 ? reasons.join("; ") : undefined,
  };
}
