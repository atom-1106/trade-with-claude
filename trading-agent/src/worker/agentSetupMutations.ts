/**
 * Apply atlas.v2 envelope.setupMutations[] to existing rows in `setups`
 * (Phase 1.5 item 14).
 *
 * Each mutation targets a setup by `clientSetupId` (preferred) or by raw
 * numeric `id`. Targeting strategy:
 *   1. If `targetId` parses as a positive integer → match `setups.id`.
 *   2. Otherwise → match `payload->>'clientSetupId' = $1`, newest first.
 *      Only atlas-tagged setups (`payload->>'atlas' = 'true'`) are eligible
 *      so the LLM cannot mutate deterministic-pipeline rows.
 *
 * Two actions:
 *   - "cancel": payload merged with {cancelled:true, cancelReason, cancelledAt,
 *     lastMutation}; columns are not touched. Tag is preserved so analytics
 *     can compute survival rates.
 *   - "update": optional patch fields (stopLoss / takeProfit / expiresAt /
 *     trigger) overlaid; columns `stop` / `target` updated when the patch
 *     supplies them. payload tracks the patch under `lastMutation`.
 *
 * Per-mutation try/catch: a bad row never blocks the rest of the batch.
 * Each successful mutation is published to `channels.setups` as
 * `{kind:"mutated", action, ...}` for the dashboard.
 */

import type { AgentEnvelope, SetupMutation } from "../agent/contracts/agentEnvelope.js";
import { getPool } from "../db/timescale.js";
import { publish, channels } from "../db/redis.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { evaluateOutcome } from "../agent/postmortem/outcomeJob.js";
import type { OHLC } from "../types.js";
import { log } from "../utils/log.js";

export interface ApplySetupMutationsInput {
  symbol: string;
  analysisId: number;
  runId: string;
  envelope: AgentEnvelope;
  /**
   * Entry-TF candles in ascending order, used by the early-cancel path to
   *   (a) detect that SL/TP was already breached during a `triggered_open`
   *       setup's life — in which case the cancel is rejected and the
   *       outcome_job is left to book the proper closed/sl_hit row, and
   *   (b) take the latest close as the manual-exit fill price when the LLM
   *       legitimately bails out before SL is hit.
   * Optional: when omitted (e.g. unit tests), the early-cancel path falls
   * back to a no-op realised-R record.
   */
  entryCandles?: OHLC[];
}

export interface AppliedMutation {
  targetId: string;
  setupId: number;
  action: "update" | "cancel";
}

export interface ApplySetupMutationsResult {
  applied: AppliedMutation[];
  notFound: Array<{ targetId: string; reason: string }>;
  failed: Array<{ targetId: string; error: string }>;
}

// ── DB primitives (test seam) ─────────────────────────────────────────

interface RawSetupRow {
  id: number;
  symbol: string;
  status: string | null;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  ts: string | Date | null;
  payload: Record<string, unknown> | null;
  /** P0.2 (audit-fix-plan-may26): frozen |entry-stop| at create time. */
  entryRiskDistance?: number | null;
}

export interface MutationDeps {
  /** Look up a setup by numeric id; null if not found. */
  findById: (id: number) => Promise<RawSetupRow | null>;
  /** Find the newest atlas-tagged setup matching a clientSetupId; null if none. */
  findByClientSetupId: (clientSetupId: string) => Promise<RawSetupRow | null>;
  /** Apply column + payload patch atomically. Returns the new id (== input). */
  updateSetup: (
    id: number,
    cols: { stop?: number; target?: number; rr?: number; status?: string },
    payloadPatch: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Stamp manual-close outcome columns on a setup. Used by the early-cancel
   * path when an LLM cancels a `triggered_open` setup before SL was hit so
   * the loss/breakeven/partial-win is visible in P&L while status remains
   * `cancelled` (per operator policy).
   */
  recordEarlyCancelOutcome: (
    id: number,
    cols: { outcome: "manual_close"; exitPrice: number; exitTs: Date; realizedR: number | null },
  ) => Promise<void>;
  publish: typeof publish;
}

let depsOverride: MutationDeps | null = null;
export function _setMutationDeps(d: MutationDeps | null): void {
  depsOverride = d;
}

function realDeps(): MutationDeps {
  return {
    findById: async (id) => {
      const { rows } = await getPool().query(
        "SELECT id, symbol, status, direction, entry, stop, target, ts, payload, entry_risk_distance FROM setups WHERE id=$1 LIMIT 1",
        [id],
      );
      if (!rows.length) return null;
      const r = rows[0] as Record<string, unknown>;
      return {
        id: r.id as number,
        symbol: r.symbol as string,
        status: (r.status as string | null) ?? null,
        direction: (r.direction as string | null) ?? null,
        entry: (r.entry as number | null) ?? null,
        stop: (r.stop as number | null) ?? null,
        target: (r.target as number | null) ?? null,
        ts: (r.ts as string | Date | null) ?? null,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
        entryRiskDistance: r.entry_risk_distance == null ? null : Number(r.entry_risk_distance),
      };
    },
    findByClientSetupId: async (clientSetupId) => {
      const { rows } = await getPool().query(
        `SELECT id, symbol, status, direction, entry, stop, target, ts, payload
           FROM setups
          WHERE payload->>'clientSetupId' = $1
            AND payload->>'atlas' = 'true'
          ORDER BY ts DESC
          LIMIT 1`,
        [clientSetupId],
      );
      if (!rows.length) return null;
      const r = rows[0] as Record<string, unknown>;
      return {
        id: r.id as number,
        symbol: r.symbol as string,
        status: (r.status as string | null) ?? null,
        direction: (r.direction as string | null) ?? null,
        entry: (r.entry as number | null) ?? null,
        stop: (r.stop as number | null) ?? null,
        target: (r.target as number | null) ?? null,
        ts: (r.ts as string | Date | null) ?? null,
        payload: (r.payload as Record<string, unknown> | null) ?? null,
      };
    },
    updateSetup: async (id, cols, payloadPatch) => {
      // Use COALESCE to preserve unspecified columns; payload is merged
      // server-side via jsonb concat operator (`||`).
      // P1-3 (2026-05-14): mirror cols.rr into the new rr_current column so
      // dashboards can render "planned X / current Y" (rr_planned is
      // immutable post-arm; rr_current tracks live trail/widen recomputes).
      await getPool().query(
        `UPDATE setups
            SET stop       = COALESCE($2::double precision, stop),
                target     = COALESCE($3::double precision, target),
                rr         = COALESCE($4::double precision, rr),
                rr_current = COALESCE($4::double precision, rr_current),
                status     = COALESCE($6::text, status),
                payload    = COALESCE(payload, '{}'::jsonb) || $5::jsonb
          WHERE id = $1`,
        [
          id,
          cols.stop ?? null,
          cols.target ?? null,
          cols.rr ?? null,
          JSON.stringify(payloadPatch),
          cols.status ?? null,
        ],
      );
    },
    recordEarlyCancelOutcome: async (id, cols) => {
      await getPool().query(
        `UPDATE setups
            SET outcome      = $2,
                exit_price   = $3,
                exit_ts      = $4,
                realized_r   = $5,
                close_source = 'manual'
          WHERE id = $1`,
        [id, cols.outcome, cols.exitPrice, cols.exitTs, cols.realizedR],
      );
    },
    publish,
  };
}

function getDeps(): MutationDeps {
  return depsOverride ?? realDeps();
}

// ── Public entry ──────────────────────────────────────────────────────

export async function applySetupMutations(
  input: ApplySetupMutationsInput,
): Promise<ApplySetupMutationsResult> {
  const { symbol, analysisId, runId, envelope } = input;
  const applied: AppliedMutation[] = [];
  const notFound: Array<{ targetId: string; reason: string }> = [];
  const failed: Array<{ targetId: string; error: string }> = [];
  const deps = getDeps();
  const now = new Date().toISOString();

  for (const m of envelope.setupMutations) {
    try {
      const row = await resolveTarget(m.targetId, deps);
      if (!row) {
        notFound.push({ targetId: m.targetId, reason: "no matching setup" });
        continue;
      }
      // Belt-and-braces: don't let the LLM mutate a setup belonging to a
      // different symbol than the tick it's running for.
      if (row.symbol !== symbol) {
        notFound.push({
          targetId: m.targetId,
          reason: `symbol mismatch: row=${row.symbol} tick=${symbol}`,
        });
        continue;
      }

      const cols: { stop?: number; target?: number; rr?: number; status?: string } = {};
      const payloadPatch: Record<string, unknown> = {
        lastMutation: {
          action: m.action,
          reason: m.reason,
          appliedAt: now,
          analysisId,
          runId,
          patch: m.patch ?? null,
        },
      };

      if (m.action === "cancel") {
        // Early-cancel reconciliation. Only triggered_open setups need this:
        // armed setups have no live exposure so cancellation is a pure no-op
        // on P&L. For triggered_open, we have to determine whether SL/TP was
        // already breached *between* the trigger and the cancel arriving:
        //   - if YES → REJECT the cancel (let outcome_job book the proper
        //     closed/sl_hit or closed/tp_hit row); otherwise we'd silently
        //     mask a real loss/win behind a "cancelled" status.
        //   - if NO  → record a manual_close outcome at the latest candle's
        //     close (the price the operator-approved LLM saw when it bailed)
        //     and *then* proceed with the cancel so status remains
        //     `cancelled` per operator policy ("show cancelled along with
        //     the loss"). Outcome columns hold the realised P&L.
        if (row.status === "triggered_open") {
          const candles = input.entryCandles ?? [];
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          const triggeredAtRaw =
            (payload.triggeredAt as string | undefined) ??
            (typeof row.ts === "string" ? row.ts : row.ts?.toISOString?.() ?? null);
          const triggeredAtMs = triggeredAtRaw ? Date.parse(triggeredAtRaw) : NaN;
          // P0.2 (audit-fix-plan-may26): denominator priority
          //   1. row.entryRiskDistance column (frozen at create time)
          //   2. payload.originalRisk (legacy persistence path)
          //   3. abs(entry - row.stop)   — BROKEN when stop has been trailed
          //      (this is the bug that booked #454 as +10.42R instead of +0.526R)
          const originalRisk =
            typeof row.entryRiskDistance === "number" && row.entryRiskDistance > 0
              ? row.entryRiskDistance
              : typeof payload.originalRisk === "number" && (payload.originalRisk as number) > 0
                ? (payload.originalRisk as number)
                : row.entry != null && row.stop != null
                  ? Math.abs(row.entry - row.stop)
                  : null;

          // Sweep candles strictly *after* the trigger candle. evaluateOutcome
          // returns the first SL/TP breach for this row+candle, or null.
          let alreadyHit: { outcome: string; exitPrice: number; at: string } | null = null;
          if (
            row.direction != null &&
            row.entry != null &&
            row.stop != null &&
            row.target != null &&
            Number.isFinite(triggeredAtMs)
          ) {
            const dirNorm = String(row.direction).toLowerCase();
            const evalRow = {
              direction: (dirNorm === "long" || dirNorm === "short" ? dirNorm : null) as
                | "long"
                | "short"
                | null,
              entry: row.entry,
              stop: row.stop,
              target: row.target,
              payload,
            };
            for (const c of candles) {
              const ts = Date.parse(String(c.timestamp));
              if (!Number.isFinite(ts) || ts <= triggeredAtMs) continue;
              const ev = evaluateOutcome(evalRow, c, originalRisk ?? undefined);
              if (ev) {
                alreadyHit = {
                  outcome: ev.outcome,
                  exitPrice: ev.exitPrice,
                  at: String(c.timestamp),
                };
                break;
              }
            }
          }

          if (alreadyHit) {
            failed.push({
              targetId: m.targetId,
              error:
                `outcome_already_realized: ${alreadyHit.outcome} ` +
                `at ${alreadyHit.at} (price ${alreadyHit.exitPrice}); ` +
                `outcome_job will close it`,
            });
            log.warn("agent.cancel.rejected_outcome_realized", {
              setupId: row.id,
              symbol: row.symbol,
              targetId: m.targetId,
              direction: row.direction,
              entry: row.entry,
              stop: row.stop,
              target: row.target,
              breach: alreadyHit,
            });
            continue;
          }

          // Compute manual_close fill at latest candle's close. Direction-aware
          // realised R: long → (exit-entry)/risk; short → (entry-exit)/risk.
          const latest = candles.length ? candles[candles.length - 1] : null;
          if (latest && row.entry != null && originalRisk && originalRisk > 0) {
            const exitPrice = latest.close;
            const isLong = String(row.direction).toLowerCase() === "long";
            const realizedR = isLong
              ? (exitPrice - row.entry) / originalRisk
              : (row.entry - exitPrice) / originalRisk;
            try {
              await deps.recordEarlyCancelOutcome(row.id, {
                outcome: "manual_close",
                exitPrice,
                exitTs: new Date(),
                realizedR: +realizedR.toFixed(4),
              });
              payloadPatch.earlyCancelOutcome = {
                exitPrice,
                realizedR: +realizedR.toFixed(4),
                exitCandleTs: latest.timestamp,
                originalRisk,
              };
              log.info("agent.cancel.early_close_recorded", {
                setupId: row.id,
                symbol: row.symbol,
                exitPrice,
                realizedR: +realizedR.toFixed(4),
              });
            } catch (e) {
              // Non-fatal: still proceed with the cancel so status flips.
              log.warn("agent.cancel.early_close_record_failed", {
                setupId: row.id,
                error: (e as Error).message,
              });
            }
          } else {
            log.warn("agent.cancel.early_close_skipped", {
              setupId: row.id,
              reason: !latest
                ? "no_entry_candles_supplied"
                : !originalRisk
                  ? "no_original_risk"
                  : "missing_entry",
            });
          }
        }

        payloadPatch.cancelled = true;
        payloadPatch.cancelReason = m.reason;
        payloadPatch.cancelledAt = now;
        cols.status = "cancelled";
      } else {
        // action === "update"
        if (m.patch?.stopLoss !== undefined) {
          // P0-4 (2026-05-14 forensics) — guard against SL-widening mutations.
          // The LLM occasionally proposes moving SL *away* from price (long:
          // lower stopLoss, short: higher stopLoss), which silently increases
          // risk and breaks the realised-R math. Reject those outright.
          // Also stamp `beTrailedAt` when the new SL lands at/within 1bp of
          // entry, so the outcome evaluator can classify exits as `be_stop`.
          const proposedStop = m.patch.stopLoss;
          const dirNorm = row.direction ? row.direction.toLowerCase() : null;
          const baselineStopRaw =
            row.payload && typeof (row.payload as { stopLoss?: unknown }).stopLoss === "number"
              ? (row.payload as { stopLoss: number }).stopLoss
              : row.stop;
          if (
            dirNorm &&
            row.entry != null &&
            baselineStopRaw != null &&
            Number.isFinite(proposedStop) &&
            Number.isFinite(baselineStopRaw)
          ) {
            const widens =
              dirNorm === "long"
                ? proposedStop < baselineStopRaw - Math.abs(row.entry) * 1e-6
                : proposedStop > baselineStopRaw + Math.abs(row.entry) * 1e-6;
            if (widens) {
              failed.push({
                targetId: m.targetId,
                error:
                  `sl_widen_forbidden: proposed stop ${proposedStop} widens risk vs ` +
                  `baseline ${baselineStopRaw} (direction=${dirNorm}, entry=${row.entry})`,
              });
              log.warn("agent.update.rejected_sl_widen", {
                setupId: row.id,
                symbol: row.symbol,
                targetId: m.targetId,
                direction: dirNorm,
                entry: row.entry,
                baselineStop: baselineStopRaw,
                proposedStop,
              });
              continue;
            }
            // BE-stamp: SL trailed to within 1bp of entry → mark BE so the
            // outcome evaluator books it as `be_stop` not `sl_hit`.
            const beEpsilon = Math.max(Math.abs(row.entry) * 1e-4, 1e-9);
            if (Math.abs(proposedStop - row.entry) <= beEpsilon) {
              payloadPatch.beTrailedAt = now;
              payloadPatch.slLocked = true;
            }
          }
          cols.stop = m.patch.stopLoss;
          payloadPatch.stopLoss = m.patch.stopLoss;
        }
        if (m.patch?.takeProfit !== undefined) {
          cols.target = m.patch.takeProfit;
          payloadPatch.takeProfit = m.patch.takeProfit;
        }
        if (m.patch?.expiresAt !== undefined) {
          payloadPatch.expiresAt = m.patch.expiresAt;
        }

        // Recompute rr from the resulting (post-patch) stop/target against
        // the original entry, so the dashboard "R x.xx" reflects current
        // remaining reward, not the stale planned R from arming time.
        // Sign-aware: rr = |entry - target| / |entry - stop|. When the new
        // SL has crossed entry (i.e. trade is risk-free / locked profit),
        // raw risk goes to 0 or negative — surface that as a sentinel "0"
        // and stamp `slLocked: true` in payload so the UI can label it.
        const newStop = cols.stop ?? row.stop;
        const newTarget = cols.target ?? row.target;
        if (
          row.entry != null &&
          newStop != null &&
          newTarget != null &&
          row.direction
        ) {
          const isLong = row.direction.toLowerCase() === "long";
          const reward = Math.abs(newTarget - row.entry);
          const rawRisk = isLong
            ? row.entry - newStop
            : newStop - row.entry;
          if (rawRisk > 0) {
            cols.rr = +(reward / rawRisk).toFixed(2);
            payloadPatch.riskRewardR = cols.rr;
            payloadPatch.slLocked = false;
          } else {
            // SL has crossed entry → trade is in locked-profit / break-even.
            // Compute "locked R" relative to original planned risk.
            const origPlannedRisk =
              row.payload && typeof (row.payload as { stopLoss?: unknown }).stopLoss === "number"
                ? Math.abs(row.entry - ((row.payload as { stopLoss: number }).stopLoss))
                : null;
            const lockedDist = isLong ? newStop - row.entry : row.entry - newStop;
            cols.rr = 0;
            payloadPatch.riskRewardR = 0;
            payloadPatch.slLocked = true;
            payloadPatch.lockedR =
              origPlannedRisk && origPlannedRisk > 0
                ? +((lockedDist / origPlannedRisk).toFixed(2))
                : null;
          }
        }
      }

      await deps.updateSetup(row.id, cols, payloadPatch);
      applied.push({ targetId: m.targetId, setupId: row.id, action: m.action });

      // Phase 2.5a — lineage row for this mutation. Await so status + lineage
      // stay aligned; updateSetup already flips status on cancel as belt-and-
      // braces when appendSetupLineage fails silently.
      await appendSetupLineage({
        setupId: row.id,
        eventKind: m.action === "cancel" ? "cancelled" : "updated",
        runId,
        source: "llm_agent",
        payload: {
          symbol: row.symbol,
          targetId: m.targetId,
          action: m.action,
          reason: m.reason,
          patch: m.patch ?? null,
          analysisId,
          appliedAt: now,
        },
      });

      if (m.action === "cancel") {
        void import("../broker/brokerService.js").then(({ brokerService }) => {
          if (row.status === "triggered_open") {
            void brokerService.closeForSetup(row.id, m.reason ?? "agent_cancel");
          } else {
            void brokerService.cancelForSetup(row.id, m.reason ?? "agent_cancel");
          }
        });
      } else if (m.action === "update") {
        void import("../broker/brokerService.js").then(({ brokerService }) => {
          void brokerService.modifyForSetup(row.id);
        });
      }

      // Snapshot pre-mutation values so the notifier can render a
      // before → after diff without an extra DB hit. Computes pre-rr from
      // the row's entry/stop/target when the column is absent in RawSetupRow.
      let preRr: number | null = null;
      if (
        row.entry != null &&
        row.stop != null &&
        row.target != null &&
        row.direction
      ) {
        const isLong = row.direction.toLowerCase() === "long";
        const reward = Math.abs(row.target - row.entry);
        const risk = isLong ? row.entry - row.stop : row.stop - row.entry;
        preRr = risk > 0 ? +(reward / risk).toFixed(2) : 0;
      }
      const prePatch = {
        entry: row.entry,
        stop: row.stop,
        target: row.target,
        rr: preRr,
      };

      try {
        await deps.publish(channels.setups, {
          kind: "mutated",
          source: "llm_agent",
          action: m.action,
          id: row.id,
          symbol: row.symbol,
          direction: row.direction,
          targetId: m.targetId,
          reason: m.reason,
          patch: m.patch ?? null,
          prePatch,
          analysisId,
          runId,
        });
      } catch (pubErr) {
        log.warn("applySetupMutations: publish failed", {
          symbol,
          targetId: m.targetId,
          error: (pubErr as Error).message,
        });
      }
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      failed.push({ targetId: m.targetId, error: msg });
      log.warn("applySetupMutations: update failed", {
        symbol,
        targetId: m.targetId,
        error: msg,
      });
    }
  }

  return { applied, notFound, failed };
}

async function resolveTarget(
  targetId: string,
  deps: MutationDeps,
): Promise<RawSetupRow | null> {
  // Numeric id path — only when the whole string parses as a positive int.
  if (/^\d+$/.test(targetId)) {
    const n = Number(targetId);
    if (Number.isSafeInteger(n) && n > 0) {
      const byId = await deps.findById(n);
      if (byId) return byId;
      // Fall through to clientSetupId in case the LLM stringified an id
      // that happens to look numeric but is actually a client tag.
    }
  }
  return deps.findByClientSetupId(targetId);
}

/** Re-export for callers needing the raw row type (e.g. dashboards). */
export type { RawSetupRow };

/** Re-export so call sites can typecheck mutation shapes. */
export type { SetupMutation };
