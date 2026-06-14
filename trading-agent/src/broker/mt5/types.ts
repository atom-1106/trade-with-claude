/**
 * MT5 broker client — typed, transport-agnostic-ish thin wrapper.
 *
 * Mirrors `mt5-broker/mt5_broker/models.py`. Keep both in sync; the integration
 * test exercises both ends.
 */

/** Place / pending order side. Market sides resolve `entry_price` from current tick. */
export type OrderSide =
  | "buy_limit"
  | "sell_limit"
  | "buy_stop"
  | "sell_stop"
  | "buy_market"
  | "sell_market";

export type PositionSide = "buy" | "sell";

export type OrderState = "pending" | "filled" | "cancelled" | "expired" | "rejected";
export type PositionState = "open" | "closed";

export interface SymbolSpec {
  symbol: string;
  digits: number;
  point: number;
  /** Smallest price increment in quote-currency units. */
  tickSize: number;
  /** Profit (in account currency) per 1.0 lot per 1 tick. */
  tickValue: number;
  /** Units per 1.0 lot (e.g. 100_000 for FX majors). */
  contractSize: number;
  minLot: number;
  maxLot: number;
  lotStep: number;
  /** Minimum allowed distance entry↔SL/TP, in points. */
  stopsLevelPoints: number;
  freezeLevelPoints: number;
  /** MT5 enum: 0=disabled, 4=full trading. */
  tradeMode: number;
  volumeMin: number;
  volumeMax: number;
}

export interface SymbolTick {
  symbol: string;
  /** Best bid (sell side). */
  bid: number;
  /** Best ask (buy side). */
  ask: number;
  /** Last traded price (often null on FX). */
  last: number | null;
  /** Tick volume — count of price updates, not lots. */
  volume: number | null;
  /** ask − bid expressed in points (1 point = tickSize). */
  spreadPoints: number;
  /** ISO-8601 UTC timestamp of the last quote. */
  time: string;
  /** Quote timestamp in epoch milliseconds. */
  timeMsc: number;
}

export type Timeframe =
  | "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M10" | "M12" | "M15" | "M20" | "M30"
  | "H1" | "H2" | "H3" | "H4" | "H6" | "H8" | "H12"
  | "D1" | "W1" | "MN1";

export interface Candle {
  /** ISO-8601 UTC bar-open time. */
  time: string;
  /** Bar-open epoch milliseconds. */
  timeMsc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Number of ticks recorded during the bar. */
  tickVolume: number;
  /** Spread in points at the bar close. */
  spread: number;
  /** Real traded volume; typically 0 on FX. */
  realVolume: number;
}

export interface CandlesResponse {
  symbol: string;
  timeframe: Timeframe;
  /** Bars sorted by time ascending. */
  candles: Candle[];
}

export interface AccountInfo {
  login: number;
  server: string;
  name: string | null;
  currency: string;
  balance: number;
  equity: number;
  margin: number;
  marginFree: number;
  leverage: number;
}

export interface HealthResponse {
  ok: boolean;
  mt5Connected: boolean;
  account: AccountInfo | null;
  terminalVersion: string | null;
}

export interface PlaceOrderRequest {
  symbol: string;
  side: OrderSide;
  lots: number;
  /** Required for *_limit / *_stop; ignored for market orders. */
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  /** Magic number — caller usually passes `config.MT5_BROKER_MAGIC`. */
  magic: number;
  /** Idempotency token. Stored as `atlas:<id>` in MT5 comment. */
  clientOrderId: string;
  /** Max slippage in points (market orders only). */
  deviationPoints?: number;
  /** ISO-8601. None = good-till-cancelled. */
  expiresAt?: string;
}

export interface ModifyOrderRequest {
  ticket: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  expiresAt?: string;
}

export interface ModifyPositionRequest {
  ticket: number;
  stopLoss?: number;
  takeProfit?: number;
}

export interface ClosePositionRequest {
  ticket: number;
  /** None = full volume. */
  volume?: number;
  deviationPoints?: number;
}

export interface OrderInfo {
  ticket: number;
  symbol: string;
  side: OrderSide;
  state: OrderState;
  lots: number;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  magic: number;
  comment: string;
  clientOrderId: string | null;
  setupTime: string | null;
  expiresAt: string | null;
  fillPrice: number | null;
  fillTime: string | null;
  /** Linked position ticket when state=filled. */
  positionId: number | null;
}

export interface PositionInfo {
  ticket: number;
  symbol: string;
  side: PositionSide;
  state: PositionState;
  lots: number;
  entryPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  currentPrice: number | null;
  profit: number | null;
  swap: number | null;
  magic: number;
  comment: string;
  clientOrderId: string | null;
  openTime: string | null;
}

export interface PnlPeriodBucket {
  realized: number;
  unrealized: number;
  total: number;
}

export interface PnlSummaryResponse {
  account: AccountInfo;
  byPeriod: {
    session: PnlPeriodBucket;
    today: PnlPeriodBucket;
    week: PnlPeriodBucket;
  };
  bySymbol: Array<{
    symbol: string;
    realized: number;
    unrealized: number;
    trades: number;
  }>;
}

export interface DealInfo {
  ticket: number;
  order: number;
  positionId: number;
  symbol: string;
  profit: number;
  commission: number;
  swap: number;
  time: string;
  magic: number;
  comment: string;
}

/** Closing deal for a fully-closed MT5 position (reconciler exit price). */
export interface PositionCloseDeal {
  ticket: number;
  positionId: number;
  symbol: string;
  price: number;
  profit: number;
  commission: number;
  swap: number;
  /** profit + commission + swap in account currency. */
  realizedUsd: number;
  time: string | null;
  magic: number;
}

/** Successful `order_send` result returned by Phase 1 sidecar. */
export interface SendResult {
  retcode: number;
  deal: number;
  order: number;
  position: number;
  volume: number;
  price: number;
  comment: string;
}
