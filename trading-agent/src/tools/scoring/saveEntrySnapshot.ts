/**
 * K5. SaveEntrySnapshot — Immutable capture of all tool outputs at entry time.
 */

import { sha256, generateId } from "../../utils.js";

export interface SaveEntrySnapshotInput {
  setupId: string;
  allToolResults: Record<string, unknown>;
}

export interface SaveEntrySnapshotOutput {
  snapshotId: string;
  setupId: string;
  timestamp: string;
  snapshot: Record<string, unknown>;
  hash: string;
}

export function saveEntrySnapshot(input: SaveEntrySnapshotInput): SaveEntrySnapshotOutput {
  const { setupId, allToolResults } = input;
  const timestamp = new Date().toISOString();
  const snapshotId = generateId();

  const snapshot = { ...allToolResults };
  const content = JSON.stringify({ setupId, timestamp, snapshot });
  const hash = sha256(content);

  return { snapshotId, setupId, timestamp, snapshot, hash };
}
