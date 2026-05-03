/**
 * N1. ScanSymbols — Quick multi-symbol scan for setup proximity.
 * N2. RankSetupsByQuality — Compare setups across symbols.
 * N3. GetCorrelatedAssetBias — Check master correlated asset.
 */

// N1: ScanSymbols
export interface ScanSymbolsInput {
  watchlist: string[];
  trendData: Record<string, { direction: string; nearZone: boolean }>;
}

export interface SymbolScan {
  symbol: string;
  trend: string;
  nearZone: boolean;
  setupPotential: "high" | "medium" | "low";
}

export function scanSymbols(input: ScanSymbolsInput): SymbolScan[] {
  return input.watchlist.map(symbol => {
    const data = input.trendData[symbol];
    if (!data) return { symbol, trend: "unknown", nearZone: false, setupPotential: "low" as const };
    const potential: "high" | "medium" | "low" =
      data.direction !== "neutral" && data.nearZone ? "high" :
      data.direction !== "neutral" || data.nearZone ? "medium" : "low";
    return { symbol, trend: data.direction, nearZone: data.nearZone, setupPotential: potential };
  });
}

// N2: RankSetupsByQuality
export interface SetupForRanking {
  setupId: string;
  symbol: string;
  score: number;
  rrRatio: number;
  confluenceCount: number;
}

export interface RankedSetup {
  setupId: string;
  symbol: string;
  score: number;
  rank: number;
  recommendation: "trade" | "standby" | "skip";
}

export function rankSetupsByQuality(setups: SetupForRanking[]): RankedSetup[] {
  const sorted = [...setups].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.rrRatio !== a.rrRatio) return b.rrRatio - a.rrRatio;
    return b.confluenceCount - a.confluenceCount;
  });

  return sorted.map((s, i) => ({
    setupId: s.setupId,
    symbol: s.symbol,
    score: s.score,
    rank: i + 1,
    recommendation: i === 0 && s.score >= 7.5 ? "trade" : s.score >= 6.5 ? "standby" : "skip",
  }));
}

// N3: GetCorrelatedAssetBias
const ASSET_CORRELATIONS: Record<string, { asset: string; correlation: number; implication: string }> = {
  "EURUSD": { asset: "DXY", correlation: -0.95, implication: "DXY bullish → EURUSD bearish" },
  "GBPUSD": { asset: "DXY", correlation: -0.90, implication: "DXY bullish → GBPUSD bearish" },
  "USDJPY": { asset: "DXY", correlation: 0.85, implication: "DXY bullish → USDJPY bullish" },
  "USDCHF": { asset: "DXY", correlation: 0.90, implication: "DXY bullish → USDCHF bullish" },
  "XAUUSD": { asset: "DXY", correlation: -0.80, implication: "DXY bullish → Gold bearish" },
  "BTCUSD": { asset: "SPX", correlation: 0.60, implication: "SPX bullish → BTC bullish" },
};

export interface GetCorrelatedAssetBiasInput {
  symbol: string;
  correlatedAssetBias: "bullish" | "bearish" | "neutral";
  tradeDirection: "long" | "short";
}

export interface GetCorrelatedAssetBiasOutput {
  correlatedAsset: string;
  assetBias: "bullish" | "bearish" | "neutral";
  correlation: number;
  implication: string;
  alignsWithTrade: boolean;
}

export function getCorrelatedAssetBias(input: GetCorrelatedAssetBiasInput): GetCorrelatedAssetBiasOutput {
  const info = ASSET_CORRELATIONS[input.symbol];
  if (!info) {
    return {
      correlatedAsset: "N/A",
      assetBias: "neutral",
      correlation: 0,
      implication: "No known correlation data",
      alignsWithTrade: true,
    };
  }

  // If correlation is negative and correlated asset is bullish, symbol should be bearish
  const impliedDirection = info.correlation > 0
    ? input.correlatedAssetBias
    : (input.correlatedAssetBias === "bullish" ? "bearish" : input.correlatedAssetBias === "bearish" ? "bullish" : "neutral");

  const alignsWithTrade =
    (input.tradeDirection === "long" && impliedDirection === "bullish") ||
    (input.tradeDirection === "short" && impliedDirection === "bearish") ||
    impliedDirection === "neutral";

  return {
    correlatedAsset: info.asset,
    assetBias: input.correlatedAssetBias,
    correlation: info.correlation,
    implication: info.implication,
    alignsWithTrade,
  };
}
