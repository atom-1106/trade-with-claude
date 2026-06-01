/**
 * T12 (2026-05-21) — Shared gate-chain shaping context.
 *
 * Background: in envelope mode `persistArmedSetups` builds the
 * `stretchCandidates`, `findZoneBand`, `atr1m`, `spot` GateContext
 * fields directly from the live tick bundle (HTF swings + evidence +
 * volatility block). The pure `runGateChain()` then uses those to fire
 * R3 (auto-stretch TP), R4 (deepen entry to zone edge), R8
 * (proportional sizing) before rejecting borderline RR setups.
 *
 * In tools mode (M8_ProposeSetup / M9_MutateSetup), `proposeMutate.ts`
 * was hardcoding `stretchCandidates: []`, `findZoneBand: () => null`,
 * `atr1m: null`, `spot: null` — so R3/R4/R8 could NEVER fire, and 100%
 * of `rr_below_threshold` borderline rejections went terminal.
 *
 * The 2026-05-21 3-day review found 0/105 tools-mode setups had any
 * `appliedAdjustments`, while the rejection ring buffer was dominated
 * by `rr_below_threshold` (119/200 entries). This module fixes that by
 *
 *  1. Letting tick.ts publish a per-symbol shape snapshot to Redis
 *     before invoking the agent (`writeToolGateShape`).
 *  2. Letting proposeMutate.ts read it back when the agent calls M8/M9
 *     (`readToolGateShape`) and build the same GateContext fields the
 *     envelope path enjoys.
 *
 * Snapshot is per-symbol (one tick per symbol at a time) with a 600s
 * TTL — far more than a tick budget. A miss falls back to the legacy
 * empty/null behaviour so this is forward-compatible.
 */

import { getRedis } from "../db/redis.js";
import type { EvidenceRef } from "../prompts/tradingAgent.user.js";
import { log } from "../utils/log.js";

/** Wire format persisted to Redis. JSON-serialised. */
export interface ToolGateShapeSnapshot {
  /** Wall-clock ms when the snapshot was written. Diagnostic only. */
  writtenAtMs: number;
  /** Last close on the entry timeframe. Used by P7 entry_too_far gate. */
  spot: number | null;
  /** 1m ATR (volatility.ltfAtr). Pairs with `spot` for P7. */
  atr1m: number | null;
  /** Noise-stop floor (`volatility.minStopDistance`,
   *  `max(spread×3, L2_STOP_FLOOR×ATR, SYMBOL_ABSOLUTE_FLOOR)`).
   *  T12 (2026-06-01) — propagated to M9 mutate path so existing P6
   *  `stop_too_tight` gate fires when the LLM tightens SL below the
   *  noise floor (S563-class failure). Null ⇒ snapshot pre-T12 or
   *  ATR missing; gate then no-ops, matching previous behaviour. */
  minStopDistance: number | null;
  /** HTF swing high price levels — TP magnets for longs (R3). */
  htfHighs: number[];
  /** HTF swing low price levels — TP magnets for shorts (R3). */
  htfLows: number[];
  /** Evidence array; `findZoneBand` + structural TP candidates derive
   *  from this same way the envelope path does. Kept as the same
   *  `EvidenceRef` shape so we can call `buildStretchAndZoneBand`
   *  identically in both code paths. */
  evidence: EvidenceRef[];
}

const KEY_TTL_SEC = 600;

function key(symbol: string): string {
  return `tool_gate_shape:${symbol}`;
}

export async function writeToolGateShape(
  symbol: string,
  snap: Omit<ToolGateShapeSnapshot, "writtenAtMs">,
): Promise<void> {
  try {
    const payload: ToolGateShapeSnapshot = { ...snap, writtenAtMs: Date.now() };
    await getRedis().set(key(symbol), JSON.stringify(payload), "EX", KEY_TTL_SEC);
  } catch (err) {
    // Best-effort: a Redis hiccup must not block the tick. The fallback
    // is exactly the previous (broken) behaviour.
    log.warn("writeToolGateShape failed", { symbol, msg: (err as Error).message });
  }
}

export async function readToolGateShape(
  symbol: string,
): Promise<ToolGateShapeSnapshot | null> {
  try {
    const raw = await getRedis().get(key(symbol));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ToolGateShapeSnapshot;
    // Defensive: an old / malformed snapshot should not crash M8/M9.
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed;
  } catch (err) {
    log.warn("readToolGateShape failed", { symbol, msg: (err as Error).message });
    return null;
  }
}

/** Build the R3 stretch-candidate price pool + the R4 zone-band lookup
 *  from HTF swings + evidence. Extracted from `agentSetupPersistence.ts`
 *  so envelope and tools paths produce identical shaping inputs. */
export function buildStretchAndZoneBand(
  evidence: EvidenceRef[] | undefined | null,
  htfHighs: number[] | undefined | null,
  htfLows: number[] | undefined | null,
): {
  stretchCandidates: number[];
  findZoneBand: (entry: number) => { high: number; low: number } | null;
  /** I4/I9 (2026-05-30) — id-keyed lookup of any evidence ref by its
   *  `id` (e.g. "z_5", "lp_1"). Returns the kind, role (when present),
   *  representative price, and zone bounds. Powers
   *  `sweep_before_entry` (I4) and `zone_role_consistency` (I9). */
  lookupRef: (id: string) => {
    kind: string;
    role: string | null;
    price: number | null;
    high: number | null;
    low: number | null;
  } | null;
} {
  const stretchCandidates: number[] = [];
  if (Array.isArray(htfHighs)) {
    for (const p of htfHighs) if (Number.isFinite(p)) stretchCandidates.push(p);
  }
  if (Array.isArray(htfLows)) {
    for (const p of htfLows) if (Number.isFinite(p)) stretchCandidates.push(p);
  }

  const zoneBands: Array<{ high: number; low: number }> = [];

  if (Array.isArray(evidence)) {
    for (const e of evidence) {
      const data = (e.data as Record<string, unknown> | undefined) ?? {};
      const price =
        typeof data.price === "number"
          ? data.price
          : typeof data.level === "number"
            ? data.level
            : null;
      if (price != null && Number.isFinite(price)) stretchCandidates.push(price);
      const zh = typeof data.high === "number" ? data.high : null;
      const zl = typeof data.low === "number" ? data.low : null;
      if (zh != null && Number.isFinite(zh)) stretchCandidates.push(zh);
      if (zl != null && Number.isFinite(zl)) stretchCandidates.push(zl);
      if (
        e.kind === "zone" &&
        zh != null &&
        zl != null &&
        Number.isFinite(zh) &&
        Number.isFinite(zl) &&
        zh > zl
      ) {
        zoneBands.push({ high: zh, low: zl });
      }
    }
  }

  function findZoneBand(entry: number): { high: number; low: number } | null {
    for (const b of zoneBands) {
      if (entry >= b.low && entry <= b.high) return b;
    }
    return null;
  }

  // I4/I9 — id-keyed evidence lookup. Pre-build a map for O(1) access.
  const refMap = new Map<string, {
    kind: string;
    role: string | null;
    price: number | null;
    high: number | null;
    low: number | null;
  }>();
  if (Array.isArray(evidence)) {
    for (const e of evidence) {
      if (typeof e?.id !== "string" || e.id.length === 0) continue;
      const data = (e.data as Record<string, unknown> | undefined) ?? {};
      const rawRole = typeof data.role === "string" ? data.role.toLowerCase() : null;
      const role = rawRole === "support" || rawRole === "resistance"
        || rawRole === "buyside" || rawRole === "sellside"
        ? rawRole
        : null;
      const price =
        typeof data.price === "number" && Number.isFinite(data.price)
          ? data.price
          : typeof data.level === "number" && Number.isFinite(data.level)
            ? data.level
            : null;
      const high = typeof data.high === "number" && Number.isFinite(data.high) ? data.high : null;
      const low = typeof data.low === "number" && Number.isFinite(data.low) ? data.low : null;
      // De-dup: keep the FIRST entry for an id (evidence shouldn't
      // duplicate, but if it does the first wins to preserve stable
      // gate behaviour across ticks).
      if (!refMap.has(e.id)) {
        refMap.set(e.id, { kind: e.kind, role, price, high, low });
      }
    }
  }

  function lookupRef(id: string) {
    return refMap.get(id) ?? null;
  }

  return { stretchCandidates, findZoneBand, lookupRef };
}
