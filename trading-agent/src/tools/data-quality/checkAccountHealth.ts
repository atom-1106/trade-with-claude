/**
 * A3. CheckAccountHealth
 *
 * Verifies account status before any analysis. If the account is distressed,
 * no analysis should run — entering trades under distress compounds losses.
 *
 * Hard rules:
 *   - marginLevel < 300% → BLOCK
 *   - openPositionCount >= maxAllowed → BLOCK
 *   - dailyPnLPercent < -2% → triggers drawdown check
 */

export interface CheckAccountHealthInput {
  brokerId: string; // "oanda" | "paper"
  // Paper trading defaults (Phase 1)
  balance?: number;
  equity?: number;
  marginUsed?: number;
  marginAvailable?: number;
  openPositionCount?: number;
  dailyPnL?: number;
  maxOpenPositions?: number;
}

export interface CheckAccountHealthOutput {
  healthy: boolean;
  balance: number;
  equity: number;
  marginUsed: number;
  marginAvailable: number;
  marginLevel: number;
  openPositionCount: number;
  dailyPnL: number;
  dailyPnLPercent: number;
  issues: string[];
}

export function checkAccountHealth(input: CheckAccountHealthInput): CheckAccountHealthOutput {
  const {
    balance = 10000,
    equity = 10000,
    marginUsed = 0,
    marginAvailable = 10000,
    openPositionCount = 0,
    dailyPnL = 0,
    maxOpenPositions = 3,
  } = input;

  const issues: string[] = [];

  // Margin level = equity / marginUsed * 100
  const marginLevel = marginUsed > 0 ? (equity / marginUsed) * 100 : 9999;

  // Daily P&L as percent
  const dailyPnLPercent = balance > 0 ? (dailyPnL / balance) * 100 : 0;

  // Check 1: Margin level
  if (marginLevel < 300) {
    issues.push(`Margin level ${marginLevel.toFixed(0)}% is below 300% safety threshold`);
  } else if (marginLevel < 500) {
    issues.push(`Margin level ${marginLevel.toFixed(0)}% is low — approaching caution zone`);
  }

  // Check 2: Open positions
  if (openPositionCount >= maxOpenPositions) {
    issues.push(`${openPositionCount} open positions — at or exceeding max (${maxOpenPositions})`);
  }

  // Check 3: Daily P&L
  if (dailyPnLPercent < -2) {
    issues.push(`Daily P&L at ${dailyPnLPercent.toFixed(1)}% — below -2% daily loss limit`);
  } else if (dailyPnLPercent < -1) {
    issues.push(`Daily P&L at ${dailyPnLPercent.toFixed(1)}% — approaching daily loss limit`);
  }

  // Check 4: Equity vs Balance (unrealized loss)
  if (balance > 0 && equity < balance * 0.95) {
    issues.push(`Equity ${equity.toFixed(2)} is ${((1 - equity / balance) * 100).toFixed(1)}% below balance — large unrealized loss`);
  }

  // Healthy = no blocking issues
  const healthy =
    marginLevel >= 300 &&
    openPositionCount < maxOpenPositions &&
    dailyPnLPercent >= -2;

  return {
    healthy,
    balance,
    equity,
    marginUsed,
    marginAvailable,
    marginLevel: Math.round(marginLevel),
    openPositionCount,
    dailyPnL,
    dailyPnLPercent: Math.round(dailyPnLPercent * 100) / 100,
    issues,
  };
}
