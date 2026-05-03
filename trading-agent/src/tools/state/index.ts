/**
 * M1-M7. State & Lifecycle Management — In-memory store with hash chain.
 *
 * M1: StoreStructure, M2: GetActiveStructures, M3: UpdateZoneStatus,
 * M4: CreateSetup, M5: InvalidateSetup, M6: GetActiveSetups, M7: LogTradeEvent
 */

import { generateId, sha256 } from "../../utils.js";
import { isCriticEnabled } from "../../critic/enabled.js";
import { tapTradeEvent, newRunId } from "../../critic/tap.js";

// In-memory stores (would be Redis in production)
const structures: Map<string, StructureRecord> = new Map();
const setups: Map<string, SetupRecord> = new Map();
const eventLog: EventRecord[] = [];
let lastEventHash = "genesis";

interface StructureRecord {
  id: string;
  type: string;
  data: Record<string, unknown>;
  timeframe: string;
  symbol: string;
  status: "active" | "weakened" | "broken" | "archived";
  strength: number;
  createdAt: string;
  hash: string;
}

interface SetupRecord {
  id: string;
  data: Record<string, unknown>;
  status: "created" | "active" | "invalidated" | "executed" | "expired";
  createdAt: string;
  hash: string;
}

interface EventRecord {
  eventId: string;
  event: string;
  setupId?: string;
  data: Record<string, unknown>;
  timestamp: string;
  hash: string;
  prevHash: string;
}

// M1: StoreStructure
export function storeStructure(input: {
  type: string;
  data: Record<string, unknown>;
  timeframe: string;
  symbol: string;
}): { id: string; stored: boolean; hash: string } {
  const id = generateId();
  const hash = sha256(JSON.stringify({ id, ...input }));
  structures.set(id, {
    id,
    type: input.type,
    data: input.data,
    timeframe: input.timeframe,
    symbol: input.symbol,
    status: "active",
    strength: 10,
    createdAt: new Date().toISOString(),
    hash,
  });
  return { id, stored: true, hash };
}

// M2: GetActiveStructures
export function getActiveStructures(input: {
  symbol: string;
  type?: string;
}): StructureRecord[] {
  const results: StructureRecord[] = [];
  for (const s of structures.values()) {
    if (s.symbol === input.symbol && s.status === "active") {
      if (!input.type || s.type === input.type) results.push(s);
    }
  }
  return results;
}

// M3: UpdateZoneStatus
export function updateZoneStatus(input: {
  zoneId: string;
  newStatus: "active" | "weakened" | "broken" | "archived";
  reason: string;
}): { updated: boolean; oldStatus?: string; newStatus: string } {
  const zone = structures.get(input.zoneId);
  if (!zone) return { updated: false, newStatus: input.newStatus };
  const oldStatus = zone.status;
  zone.status = input.newStatus;
  return { updated: true, oldStatus, newStatus: input.newStatus };
}

// M4: CreateSetup
export function createSetup(input: {
  setupData: Record<string, unknown>;
}): { setupId: string; hash: string; status: "created" } {
  const setupId = generateId();
  const hash = sha256(JSON.stringify({ setupId, ...input.setupData }));
  setups.set(setupId, {
    id: setupId,
    data: input.setupData,
    status: "created",
    createdAt: new Date().toISOString(),
    hash,
  });
  return { setupId, hash, status: "created" };
}

// M5: InvalidateSetup
export function invalidateSetup(input: {
  setupId: string;
  reason: string;
}): { invalidated: boolean; reason: string } {
  const setup = setups.get(input.setupId);
  if (!setup) return { invalidated: false, reason: "Setup not found" };
  setup.status = "invalidated";
  return { invalidated: true, reason: input.reason };
}

// M6: GetActiveSetups
export function getActiveSetups(input: {
  symbol?: string;
}): Array<{ setupId: string; status: string; age: number }> {
  const now = Date.now();
  const results: Array<{ setupId: string; status: string; age: number }> = [];
  for (const s of setups.values()) {
    if (s.status === "created" || s.status === "active") {
      const age = (now - new Date(s.createdAt).getTime()) / 1000;
      results.push({ setupId: s.id, status: s.status, age });
    }
  }
  return results;
}

// M7: LogTradeEvent — Append-only, hash-chained
export function logTradeEvent(input: {
  event: string;
  setupId?: string;
  data: Record<string, unknown>;
}): { logged: boolean; eventId: string; timestamp: string } {
  const eventId = generateId();
  const timestamp = new Date().toISOString();
  const prevHash = lastEventHash;
  const hash = sha256(JSON.stringify({ eventId, ...input, timestamp, prevHash }));
  lastEventHash = hash;

  eventLog.push({
    eventId,
    event: input.event,
    setupId: input.setupId,
    data: input.data,
    timestamp,
    hash,
    prevHash,
  });

  if (isCriticEnabled()) {
    // Mirror to critic WAL. Best-effort, never throws.
    try {
      tapTradeEvent({
        runId: (input.data as { runId?: string }).runId ?? newRunId(),
        symbol: (input.data as { symbol?: string }).symbol ?? "",
        setupId: input.setupId,
        event: input.event,
        data: input.data,
      });
    } catch { /* swallow */ }
  }

  return { logged: true, eventId, timestamp };
}
