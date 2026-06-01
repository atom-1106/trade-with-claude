/**
 * MT5 broker module — public surface.
 *
 * Standalone integration; NOT yet wired into the propose/outcome flow. See
 * `docs/mt5-integration-design.md` for the future-integration plan.
 */
export { Mt5Client } from "./client.js";
export type { Mt5ClientConfig } from "./client.js";
export type {
  AccountInfo,
  ClosePositionRequest,
  HealthResponse,
  ModifyOrderRequest,
  ModifyPositionRequest,
  OrderInfo,
  OrderSide,
  OrderState,
  PlaceOrderRequest,
  PositionInfo,
  PositionSide,
  PositionState,
  SendResult,
  SymbolSpec,
  SymbolTick,
  Timeframe,
  Candle,
  CandlesResponse,
} from "./types.js";
export type { BrokerError, BrokerErrorCode, BrokerResult } from "./errors.js";
export { isNoOp, isRetryable } from "./errors.js";
export { sizeOrder } from "./sizeOrder.js";
export type { SizeOrderInput, SizeOrderResult } from "./sizeOrder.js";
