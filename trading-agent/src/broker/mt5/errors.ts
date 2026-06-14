/** Canonical broker error envelope. Mirrors `mt5_broker/models.py::BrokerError`. */

export type BrokerErrorCode =
  | "MT5_NOT_CONNECTED"
  | "SYMBOL_NOT_FOUND"
  | "SYMBOL_NOT_VISIBLE"
  | "INSUFFICIENT_MARGIN"
  | "INVALID_STOPS"
  | "INVALID_VOLUME"
  | "MARKET_CLOSED"
  | "REQUOTE"
  | "TIMEOUT"
  | "IDEMPOTENT_HIT"
  | "ORDER_NOT_FOUND"
  | "POSITION_NOT_FOUND"
  | "POSITION_STILL_OPEN"
  | "CLOSE_DEAL_NOT_FOUND"
  | "REJECTED"
  | "INTERNAL"
  /** Client-side: HTTP transport failed. */
  | "TRANSPORT";

export interface BrokerError {
  code: BrokerErrorCode;
  message: string;
  /** Original MT5 retcode (10004…10034 for trade) when the sidecar surfaced one. */
  mt5Retcode?: number;
  mt5Comment?: string;
  /** For IDEMPOTENT_HIT: the matched ticket and whether it was an order or position. */
  existingTicket?: number;
  existingKind?: "order" | "position";
}

/**
 * Discriminated-union result. `placeOrder` etc. never throw on broker-side
 * failure — they always resolve to one of these. Throws *only* on bugs.
 */
export type BrokerResult<T> = { ok: true; data: T } | { ok: false; error: BrokerError };

/**
 * Whether retrying the same request is safe. REQUOTE / TIMEOUT can retry;
 * INVALID_STOPS / INSUFFICIENT_MARGIN / IDEMPOTENT_HIT must not (would mask a bug).
 */
export function isRetryable(err: BrokerError): boolean {
  return err.code === "REQUOTE" || err.code === "TIMEOUT" || err.code === "TRANSPORT";
}

/** True for errors the caller should treat as "the request didn't change broker state". */
export function isNoOp(err: BrokerError): boolean {
  return (
    err.code === "IDEMPOTENT_HIT" ||
    err.code === "ORDER_NOT_FOUND" ||
    err.code === "POSITION_NOT_FOUND"
  );
}
