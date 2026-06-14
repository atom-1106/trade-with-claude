export type SetupBrokerState = {
  magic?: number;
  ticket?: number | null;
  kind?: "order" | "position" | null;
  comment?: string;
  lots?: number;
  atlasEntry?: number;
  brokerEntry?: number;
  brokerStop?: number;
  brokerTarget?: number;
  driftPips?: number;
  atlasRefMid?: number;
  mt5MidAtAction?: number;
  lastSyncTs?: string;
  lastError?: { code: string; message: string; ts: string };
  realisedUSD?: number;
};
