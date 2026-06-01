/**
 * Per-symbol tick:
 *  1. Fetch only bars after latest stored ts for each TF.
 *  2. Ingest to Timescale + Redis.
 *  3. If no new bars and last analysis is fresh → skip.
 *  4. Build HTF context (cached).
 *  5. Hydrate candles from Redis tail.
 *  6. Run orchestrator with htfContext.
 *  7. Persist analysis row + emit pubsub events for setups.
 */
import type { OHLC, Timeframe } from "../types.js";
import { TIMEFRAME_MINUTES } from "../types.js";
import { getProfile } from "../optimization/profiles.js";
import {
  resolveHtfPair,
  resolveTimeframesForProfile,
  resolveSyncTimeframes,
  buildHTFContext,
} from "../workflow/htfContext.js";
import { runPipeline, emitCriticPostPipeline } from "../workflow/orchestrator.js";
import type { PipelineConfig } from "../workflow/types.js";

import { fetchCandles } from "../ingest/twelvedataClient.js";
import { ingestCandles } from "../ingest/candleStore.js";
import {
  getCandleTail,
  acquireLock, releaseLock, k,
  setLastAnalysis, getLastAnalysis, publish, channels,
} from "../db/redis.js";
import { getLatestCandleTs } from "../db/timescale.js";
import { insertAnalysis, insertSetup, insertHtfBiasHistory, insertDecisionGraph, listActiveAtlasWatchlist, listRecurringMistakes, getSessionPnlForSymbol, listRecentSetupsForBundle } from "../db/queries.js";
import { loadConfig, resolveSetupInterface } from "../config/env.js";
import { log } from "../utils/log.js";
import { isCriticEnabled } from "../critic/enabled.js";
import { tapTickBoundary } from "../critic/tap.js";
import { buildDecisionGraph } from "../workflow/decisionGraph.js";
import { runLlmAgentTick, type AgentTickOutcome } from "./agentTick.js";
import { emitRevalidatedUnchanged } from "./revalidatedUnchanged.js";
import { detectOutcomes } from "../agent/postmortem/outcomeJob.js";
import { runPostmortemBatch } from "../agent/postmortem/postmortemJob.js";
import { persistArmedSetups } from "./agentSetupPersistence.js";
import { applySetupMutations } from "./agentSetupMutations.js";
import { reevaluateAtlasSetups } from "./agentSetupReevaluator.js";
import { writeToolGateShape } from "./gateShapeContext.js";
import { computeLiveSetupStatus } from "./liveSetupStatus.js";
import { snapshotAccount, snapshotBreakers, collectEvidence } from "./reasonerSnapshots.js";
import { classifySession } from "./sessionClassifier.js";
import { selectAtlasPrompt } from "../agent/prompts/atlas.system.js";
import { buildMarketContextBlock } from "../agent/context/marketContextBlock.js";
import {
  fetchRecentRejections,
  computeRrCeilingByZone,
  dynamicMinRr,
  adaptiveMinRr,
  bestStructuralCeiling,
  ABSOLUTE_RR_FLOOR,
} from "./rrSupport.js";

const HOT_CAP_N = 500;

export interface TickReport {
  symbol: string;
  fetched: number;
  ingested: number;
  skipped: boolean;
  verdict: string;
  grade?: string | null;
  score?: number | null;
  tradeClass?: string | null;
  htfBias?: string;
  durationMs: number;
  reason?: string;
  error?: string;
}

export async function runSymbolTick(symbol: string): Promise<TickReport> {
  const cfg = loadConfig();
  const start = Date.now();
  const lockKey = k.tickLock(symbol);
  const criticOn = isCriticEnabled();

  const got = await acquireLock(lockKey, 60);
  if (!got) {
    return { symbol, fetched: 0, ingested: 0, skipped: true, verdict: "skipped_locked", durationMs: 0, reason: "another tick in progress" };
  }

  if (criticOn) {
    tapTickBoundary({ runId: `tick-${symbol}-${start}`, symbol, phase: "start" });
  }

  try {
    const profile = getProfile(cfg.PROFILE);
    // Always keep the full standard timeframe set in sync, not just the
    // profile's entry+HTF set. Lets the operator flip profiles without
    // gaps in 1m/5m/15m/1h/4h/1d data.
    const tfs = resolveSyncTimeframes(cfg.PROFILE);

    // ── 1+2. Fetch + ingest gap for each TF ─────────────────────────────────
    let totalFetched = 0;
    let totalIngested = 0;
    const now = new Date();
    for (const tf of tfs) {
      const latest = await getLatestCandleTs(symbol, tf);
      const intervalMs = TIMEFRAME_MINUTES[tf] * 60_000;
      let from: Date;
      if (!latest) {
        // Cold start safety — small recent slice; full backfill is a separate concern.
        from = new Date(now.getTime() - 10 * intervalMs);
      } else if (now.getTime() - latest.getTime() < intervalMs) {
        continue; // already current
      } else {
        from = new Date(latest.getTime() + intervalMs);
      }
      // Don't request a window where the ONLY bar is still forming — 12data
      // returns "No data available" when every candle in the range is incomplete.
      if (now.getTime() - from.getTime() < intervalMs) continue;
      const candles = await fetchCandles(symbol, tf, { from, to: now });
      totalFetched += candles.length;
      const { added } = await ingestCandles(symbol, tf, candles, HOT_CAP_N);
      totalIngested += added;
    }

    // ── 3. Skip if no new entry-TF bars and last analysis fresh ─────────────
    const entryTf = profile.entryTimeframe as Timeframe;
    if (totalIngested === 0) {
      const last = await getLastAnalysis<{ ts: string }>(symbol, entryTf);
      if (last) {
        log.info("tick skip — no new bars + cached analysis", { symbol });
        return {
          symbol, fetched: totalFetched, ingested: 0, skipped: true,
          verdict: "skipped_no_new_data", durationMs: Date.now() - start,
        };
      }
    }

    // ── 4. Build HTF context (cached in Redis 15 min) ───────────────────────
    const { h4, h1 } = resolveHtfPair(cfg.PROFILE);
    const h4Tail = await getCandleTail(symbol, h4, profile.htfCandleCounts[h4] ?? 60);
    const h1Tail = await getCandleTail(symbol, h1, profile.htfCandleCounts[h1] ?? 100);
    const htfContext = (h4Tail.length && h1Tail.length)
      ? await buildHTFContext({ symbol, h4Candles: h4Tail, h1Candles: h1Tail })
      : undefined;
    if (!htfContext) {
      log.warn("htf context unavailable — h4/h1 Redis cache empty (cold start or missing backfill)", { symbol, h4Len: h4Tail.length, h1Len: h1Tail.length });
    }

    if (htfContext && !htfContext.cached) {
      try {
        await insertHtfBiasHistory({
          symbol,
          ts: new Date(htfContext.builtAt),
          bias_4h: htfContext.bias4h,
          bias_1h: htfContext.bias1h,
          combined: htfContext.bias,
          exhaustion: htfContext.exhaustion,
          payload: htfContext.rawBias,
        });
      } catch (err) {
        log.warn("htf_bias_history insert failed", { symbol, msg: (err as Error).message });
      }
    }

    // ── 5. Hydrate entry + HTF candles from Redis tail ─────────────────────
    const entryCandles = await getCandleTail(symbol, entryTf, profile.entryCandleCount);
    const htfCandleMap: Record<string, OHLC[]> = {};
    for (const tf of profile.htfTimeframes) {
      htfCandleMap[tf] = await getCandleTail(symbol, tf as Timeframe, profile.htfCandleCounts[tf] ?? 60);
    }

    if (!entryCandles.length) {
      const msg = "no entry candles available — run backfill";
      log.warn("tick abort", { symbol, msg });
      return { symbol, fetched: totalFetched, ingested: totalIngested, skipped: true, verdict: "no_data", durationMs: Date.now() - start, reason: msg };
    }

    // ── 5a. Re-evaluate armed atlas setups against the latest candle ──────
    // Runs every tick (regardless of AGENT_MODE) so triggered/expired flags
    // are reflected in `recentSetups` before any agent or pipeline reads
    // them. Errors are logged + swallowed; reevaluator never throws.
    //
    // BUGFIX 2026-05-21 — pass the FULL `entryCandles` sequence rather than
    // just the most recent candle. Previously a single-candle call would
    // advance per-setup `lastReevalTs` / `lastOutcomeCheckTs` checkpoints
    // to the latest ts, silently skipping intermediate breach candles
    // (e.g. setup #419 EUR/USD: trigger 07:00 UTC, SL hit 07:15 UTC, but
    // tick at 07:30+ only saw 07:25 candle and advanced past 07:15
    // unchecked). Passing the sequence forces every candle since the
    // floor to be evaluated.
    try {
      const reevalRes = await reevaluateAtlasSetups({
        symbol,
        candles: entryCandles,
        runId: `tick-${symbol}-${start}`,
      });
      if (reevalRes.triggered.length > 0 || reevalRes.expired.length > 0) {
        log.info("atlas reevaluator", {
          symbol,
          scanned: reevalRes.scanned,
          triggered: reevalRes.triggered.length,
          expired: reevalRes.expired.length,
          failed: reevalRes.failed.length,
        });
      }
    } catch (err) {
      log.warn("atlas reevaluator failed", { symbol, msg: (err as Error).message });
    }

    // ── 5b. Outcome detection (Phase 2.5b) ────────────────────────────
    // For each triggered_open atlas setup, evaluate latest candle vs.
    // TP/SL. On hit → records outcome metadata + writes `closed` lineage
    // (status flips to `closed` atomically). The post-mortem worker picks
    // these up out-of-band; tick.ts is fire-and-forget here.
    try {
      const outcomeRes = await detectOutcomes({
        symbol,
        candles: entryCandles,
        runId: `tick-${symbol}-${start}`,
      });
      if (outcomeRes.closed.length > 0) {
        log.info("atlas outcome", {
          symbol,
          scanned: outcomeRes.scanned,
          closed: outcomeRes.closed.length,
          failed: outcomeRes.failed.length,
        });
      }
    } catch (err) {
      log.warn("atlas outcome detector failed", { symbol, msg: (err as Error).message });
    }

    // ── 5c. Post-mortem batch (Phase 2.5b) ─────────────────────
    // Picks up status='closed' setups without a post_mortem row, calls
    // Gemini Flash, writes setup_postmortems + lineage 'post_mortem'.
    // Daily cap + per-row try/catch are inside the worker; tick is
    // strictly fire-and-forget here.
    try {
      const pmRes = await runPostmortemBatch({});
      if (pmRes.written > 0 || pmRes.failed.length > 0 || pmRes.skipped.length > 0) {
        log.info("atlas postmortem", {
          symbol,
          scanned: pmRes.scanned,
          written: pmRes.written,
          skipped: pmRes.skipped.length,
          failed: pmRes.failed.length,
          spentUsd: pmRes.spentUsd.toFixed(4),
        });
      }
    } catch (err) {
      log.warn("atlas postmortem batch failed", { symbol, msg: (err as Error).message });
    }

    // ── 6. Run pipeline ─────────────────────────────────────────────────────
    const config: PipelineConfig = buildPipelineConfig({ symbol, entryTf, entryCandles, htfCandleMap, htfContext, profile });
    const result = runPipeline(config);

    if (criticOn) {
      // Always-on snapshot + pipeline_end. Awaited so a snapshot failure
      // surfaces in tick logs but does not propagate (writeSnapshot swallows).
      await emitCriticPostPipeline({
        result,
        config,
        entryCandlesTail: entryCandles.slice(-100),
        htfCandlesTail: Object.fromEntries(
          Object.entries(htfCandleMap).map(([tf, c]) => [tf, c.slice(-60)])
        ),
        htfContext: htfContext as unknown as Record<string, unknown> | undefined,
      });
    }

    // ── 6a. Claude Code agent (atlas.v2) ───────────────────────────────────
    // When AGENT_MODE=claude_code, run the Claude Code CLI agent. The
    // deterministic pipeline result is preserved verbatim in
    // analyses.payload.deterministic; the agent's envelope (when ok) is
    // stored alongside in analyses.payload.agentEnvelope.
    let agentOutcome: AgentTickOutcome | null = null;
    // R7: hoisted so the persistArmedSetups call below (separate if-block)
    // can reuse the same adaptive floor + helper inputs the LLM saw.
    let _effectiveMinRr: number | undefined;
    let _configuredMinRr: number | undefined;
    let _htfHighs: number[] = [];
    let _htfLows: number[] = [];
    let _bundleEvidence: ReturnType<typeof collectEvidence> = [];
    // T17 (2026-05-21) — counters folded into the per-tick summary log.
    let _persistedCount = 0;
    let _persistedFailed = 0;
    let _mutationsApplied = 0;
    let _mutationsFailed = 0;
    // C5 (2026-05-17, Phase 5) — capture a compact snapshot of the
    // context the LLM actually saw, so postmortems can attribute every
    // decision to the state of the bundle at decision time without
    // re-deriving anything. Cheap to compute, persisted on every tick
    // where the agent ran. Null when agent skipped (envelope-only mode
    // off, panic floor, etc.).
    let _bundleSnapshot: {
      activeWatchlistIds: number[];
      recentSetupIds: number[];
      recurringMistakeClasses: string[];
      marketContextKeys: Record<string, unknown>;
    } | null = null;

    if (cfg.AGENT_MODE === "claude_code") {
      // Phase 2.5a item 11 — fetch active watchlist (status-filtered atlas
      // setups, post-mortem-excluded) so the agent always sees its own
      // open positions before deciding mutations vs. new arms. Failures
      // collapse to []; the agent can still operate without prior context.
      const watchlistRows = await listActiveAtlasWatchlist(symbol, 50);
      const activeWatchlist = watchlistRows.map((r) => {
        const p = r.payload ?? {};
        // T15 (2026-05-21) — enrich each active setup with a live status
        // projection so the LLM can manage it, not just see arming-time
        // geometry. Best-effort: null when entry/stop missing or `ts`
        // predates the candle tail. Failures swallowed at helper level.
        let liveStatus: ReturnType<typeof computeLiveSetupStatus> = null;
        try {
          liveStatus = computeLiveSetupStatus(
            {
              ts: r.ts,
              status: r.status,
              direction: r.direction,
              entry: r.entry,
              stop: r.stop,
              target: r.target,
              triggeredAt: typeof p.triggeredAt === "string" ? p.triggeredAt : null,
              // P0.2: pass the frozen create-time risk distance so MFE/MAE/
              // unrealizedR are not inflated by trail moves on the SL.
              entryRiskDistance: (r as { entryRiskDistance?: number | null }).entryRiskDistance ?? null,
            },
            entryCandles,
            profile.expectedHoldMinutes,
          );
        } catch (err) {
          log.warn("computeLiveSetupStatus failed", {
            symbol,
            setupId: r.id,
            msg: (err as Error).message,
          });
        }
        return {
          id: r.id,
          symbol: r.symbol,
          ts: r.ts,
          status: r.status,
          direction: r.direction,
          entry: r.entry,
          stop: r.stop,
          target: r.target,
          rr: r.rr,
          clientSetupId: typeof p.clientSetupId === "string" ? p.clientSetupId : null,
          trigger: p.trigger ?? null,
          expiresAt: typeof p.expiresAt === "string" ? p.expiresAt : null,
          rationale: typeof p.rationale === "string" ? p.rationale : null,
          liveStatus,
        };
      });
      // R1+R2+R6 (2026-05-14) — pre-compute the rejection-aware additions
      // to the bundle so the LLM stops repeating the same sub-RR geometry
      // (91.5% of yesterday's rejections were rr_below_threshold).
      const _sessionPhase = classifySession(new Date()).phase;
      _configuredMinRr = dynamicMinRr(cfg.MIN_RR, _sessionPhase);
      _bundleEvidence = collectEvidence(result);
      const _recentRejections = await fetchRecentRejections(symbol, 8);
      // Daily-review (2026-05-16) — inject self-history so the agent
      // sees its own recurring mistake patterns and self-filters
      // instead of being hard-blocked at the persistence layer.
      const _recurringMistakes = await listRecurringMistakes(symbol, { windowDays: 14, limit: 8 });
      // Pre-trade situational awareness (2026-05-16) — a pro-trader-style
      // checklist (session, daily fuel, key levels, liquidity, momentum,
      // today's P&L) so the LLM doesn't have to re-derive these every
      // tick or skip them entirely.
      const _sessionPnl = await getSessionPnlForSymbol(symbol);
      // Anti-hallucination guard (2026-05-16) — surface recent setups
      // WITH outcome/status so the LLM cannot fabricate a closed setup
      // (e.g. sl_hit hours ago) as still "active". Pair with the prompt
      // rule that says "only activeWatchlist[] entries are active".
      const _recentSetupRows = await listRecentSetupsForBundle(symbol, 10);
      const _recentSetups = _recentSetupRows
        .filter((r) => r.direction === "long" || r.direction === "short")
        .map((r) => ({
          id: r.id,
          symbol: r.symbol,
          ts: r.ts,
          direction: r.direction as "long" | "short",
          grade: r.grade,
          outcome:
            r.outcome === "tp_hit"
              ? ("won" as const)
              : r.outcome === "sl_hit"
              ? ("lost" as const)
              : r.outcome === "expired"
              ? ("expired" as const)
              : r.outcome === "cancelled"
              ? ("cancelled" as const)
              : r.status === "armed" || r.status === "triggered_open"
              ? ("pending" as const)
              : null,
          status: r.status,
          clientSetupId: r.clientSetupId,
        }));
      const _marketContext = buildMarketContextBlock({
        symbol,
        builtAt: new Date(),
        dailyCandles: htfCandleMap["1day"],
        weeklyCandles: undefined,
        htf4hCandles: htfCandleMap["4h"],
        htf1hCandles: htfCandleMap["1h"],
        ltfCandles: entryCandles,
        entryTimeframe: entryTf,
        sessionPnl: _sessionPnl,
      });
      _htfHighs = (htfContext as { keySwingHighs?: number[] } | undefined)?.keySwingHighs ?? [];
      _htfLows = (htfContext as { keySwingLows?: number[] } | undefined)?.keySwingLows ?? [];
      const _rrCeilingByZone = computeRrCeilingByZone(_bundleEvidence, _htfHighs, _htfLows, 8);
      // R7 (2026-05-14) — if the structural ceiling cannot reach the
      // configured floor, yield down to (ceiling - 0.05) but never below
      // ABSOLUTE_RR_FLOOR. Tight FX ranges genuinely max at ~1.5R; the
      // proportional sizing in persistArmedSetups compensates.
      const _structuralCeiling = bestStructuralCeiling(_rrCeilingByZone);
      _effectiveMinRr = adaptiveMinRr(_configuredMinRr, _structuralCeiling);
      // C5 — populate bundle snapshot once everything the LLM will see
      // is computed. Keys deliberately compact: ids + class strings only,
      // no full payload duplication (that's already in agentEnvelope).
      _bundleSnapshot = {
        activeWatchlistIds: activeWatchlist.map((w) => w.id),
        recentSetupIds: _recentSetupRows.map((r) => r.id),
        recurringMistakeClasses: _recurringMistakes.map((m) => m.class),
        marketContextKeys: {
          sessionPhase: _sessionPhase,
          adrUsedPct: (_marketContext as { dailyRange?: { usedPct?: number | null } } | undefined)?.dailyRange?.usedPct ?? null,
          sessionPnlR: _sessionPnl?.realizedR ?? null,
          configuredMinRr: _configuredMinRr ?? null,
          effectiveMinRr: _effectiveMinRr ?? null,
          structuralRrCeiling: _structuralCeiling ?? null,
          recentRejectionCount: _recentRejections.length,
          evidenceCount: _bundleEvidence.length,
        },
      };
      try {
        // T12 (2026-05-21) — publish a per-symbol gate-shape snapshot to
        // Redis so M8_ProposeSetup / M9_MutateSetup can rebuild the same
        // `stretchCandidates` / `findZoneBand` / `atr1m` / `spot`
        // GateContext fields the envelope path uses. Before this hook,
        // tools-mode hardcoded these to empty/null, silently disabling
        // R3/R4/R8 auto-shaping (0/105 setups had any appliedAdjustments
        // in the 3-day cohort review). Best-effort write — a Redis miss
        // falls back to the previous (broken) behaviour, which is no
        // worse than today.
        try {
          const _volBlock = deriveVolatilityBlock(result.state, symbol);
          const _lastEntryCandle = entryCandles[entryCandles.length - 1];
          const _spot = _lastEntryCandle && Number.isFinite(_lastEntryCandle.close)
            ? _lastEntryCandle.close
            : null;
          await writeToolGateShape(symbol, {
            spot: _spot,
            atr1m: _volBlock?.ltfAtr ?? null,
            // T12 (2026-06-01) — propagate minStopDistance so the M9
            // re-gate path can run P6 stop_too_tight on SL patches.
            minStopDistance: _volBlock?.minStopDistance ?? null,
            htfHighs: _htfHighs,
            htfLows: _htfLows,
            evidence: _bundleEvidence,
          });
        } catch (err) {
          log.warn("writeToolGateShape pre-agent failed", { symbol, msg: (err as Error).message });
        }
        agentOutcome = await runLlmAgentTick({
          symbol,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          bundleInput: {
            symbol,
            profile: {
              name: profile.name,
              riskPercent: 1.0,
              maxOpenPositions: 3,
              entryTimeframe: profile.entryTimeframe,
              htfTimeframes: profile.htfTimeframes,
              style: profile.style,
              expectedHoldMinutes: profile.expectedHoldMinutes,
              rrFloor: profile.rrFloor,
              expiryHoursDefault: profile.expiryHoursDefault,
            },
            htfContext,
            candlesByTf: {
              [entryTf]: entryCandles,
              ...Object.fromEntries(
                Object.entries(htfCandleMap).map(([tf, c]) => [tf, c]),
              ),
            } as Record<Timeframe, OHLC[]>,
            account: snapshotAccount(config),
            pipeline: {
              finalVerdict: result.finalVerdict as "TRADE" | "BLOCK" | "ABORTED",
              direction: result.state.proposedDirection,
              grade: deriveGrade(result.summary?.setupScore) as "A+" | "A" | "B" | "C" | null,
              score: result.summary?.setupScore ?? null,
            },
            risk: {
              entry: result.summary?.entry ?? null,
              stopLossStandard: result.summary?.stopLoss ?? null,
              takeProfit1: result.summary?.takeProfit1 ?? null,
              riskRewardTP1: result.summary?.riskRewardRatio ?? null,
            },
            breakers: snapshotBreakers(result.state),
            evidence: _bundleEvidence,
            activeWatchlist,
            volatility: deriveVolatilityBlock(result.state, symbol),
            recentRejections: _recentRejections,
            selfHistory: { windowDays: 14, recurringMistakes: _recurringMistakes },
            recentSetups: _recentSetups,
            marketContext: _marketContext,
            rrCeilingByZone: _rrCeilingByZone,
            effectiveMinRr: _effectiveMinRr,
            structuralRrCeiling: _structuralCeiling,
            absoluteRrFloor: ABSOLUTE_RR_FLOOR,
          },
          pipelineConfig: config,
        });
        log.info("claude_code outcome", {
          symbol,
          kind: agentOutcome.kind,
          ...(agentOutcome.kind === "ok" || agentOutcome.kind === "envelope_invalid" || agentOutcome.kind === "exhausted" || agentOutcome.kind === "error"
            ? { turns: agentOutcome.turns, usd: agentOutcome.usdCost }
            : {}),
        });

        // Phase 2.5a item 11 — emit `revalidated_unchanged` lineage rows for
        // any pre-tick watchlist setup the agent left alone. Best-effort:
        // failures log inside the helper and do not affect the tick.
        // 2026-05-15: pipe the agent's `analysis` paragraph through as the
        // `thinkingDelta` so each revalidation row records WHY the agent
        // chose not to act, not just THAT it didn't. Empty string when
        // the envelope is invalid / exhausted / errored — those modes have
        // no narrative to forward.
        if (activeWatchlist.length > 0) {
          try {
            const thinkingDelta = (agentOutcome && agentOutcome.kind === "ok"
              ? (agentOutcome.envelope.analysis ?? null)
              : null);
            await emitRevalidatedUnchanged({
              symbol,
              runId: result.runId ?? `tick-${symbol}-${start}`,
              watchlistIds: activeWatchlist.map((w) => w.id),
              thinkingDelta,
            });
          } catch (err) {
            log.warn("emitRevalidatedUnchanged threw (unexpected)", {
              symbol,
              msg: (err as Error).message,
            });
          }
        }
      } catch (err) {
        log.warn("claude_code threw — falling back to deterministic", {
          symbol,
          msg: (err as Error).message,
        });
        agentOutcome = null;
      }
    }

    // The agent envelope (when ok) is the sole source of LLM-side narrative
    // for the deterministic-TRADE event. Keeping a single binding here makes
    // the persistence + publish blocks below symmetric.
    const agentEnvelope =
      agentOutcome && agentOutcome.kind === "ok" ? agentOutcome.envelope : null;

    // ── 7. Persist + emit ───────────────────────────────────────────────────
    const grade = deriveGrade(result.summary?.setupScore);
    const verdict = result.finalVerdict;
    const analysisId = await insertAnalysis({
      symbol,
      profile: profile.name,
      verdict,
      grade,
      score: result.summary?.setupScore ?? null,
      trade_class: deriveTradeClass(
        (result.state.tradeClass as string | undefined) ?? null,
        result.state.proposedDirection,
        htfContext?.bias ?? null,
      ),
      htf_bias: htfContext?.bias ?? null,
      payload: {
        summary: result.summary,
        abortedAt: result.abortedAt,
        abortReason: result.abortReason,
        htfReason: result.state.htfAlignment?.reason,
        deterministic: {
          finalVerdict: result.finalVerdict,
          direction: result.state.proposedDirection,
          score: result.summary?.setupScore ?? null,
          // 2026-05-14 forensics: surface volatility/microstructure/session
          // as TYPED fields so the LLM and the postmortem auditor consume
          // the same numbers the persistence layer enforces. Previously
          // these existed only as ephemeral inputs to deriveVolatilityBlock,
          // so the LLM would hallucinate ATR multiples in rationales while
          // postmortems flagged `atr_missing`/`spread_state_missing`/
          // `session_open_not_in_bundle` (12 of 16 SLs that day).
          volatility: deriveVolatilityBlock(result.state, symbol),
          microstructure: deriveMicrostructureBlock(result.state, entryCandles),
          session: classifySession(new Date()),
        },
        agentEnvelope,
        agentOutcomeKind: agentOutcome?.kind ?? null,
        // Stage 0.2 (2026-05-17): persist agent telemetry inline so we can
        // `SELECT AVG((payload->'agentMeta'->>'turns')::int) FROM analyses`
        // instead of grepping worker logs. Includes cache-token breakout
        // (motivated by the 118-sample 0 % cache-hit observation that
        // prompted the Stage 0.2 caching investigation).
        agentMeta: agentOutcome && agentOutcome.kind !== "disabled" && agentOutcome.kind !== "skipped"
          ? {
              kind: agentOutcome.kind,
              turns: agentOutcome.turns,
              tools: agentOutcome.tools,
              usdCost: agentOutcome.usdCost,
              promptTokens: agentOutcome.promptTokens,
              completionTokens: agentOutcome.completionTokens,
              cacheReadTokens: agentOutcome.cacheReadTokens,
              cacheCreationTokens: agentOutcome.cacheCreationTokens,
              durationMs: agentOutcome.durationMs,
              promptVersion: selectAtlasPrompt(resolveSetupInterface(cfg, symbol)).version,
              model: cfg.CLAUDE_CODE_MODEL,
              // Stage 0.4b: attribute the outcome to the interface used so
              // post-hoc analysis can compare envelope vs tools runs.
              // Stage 0.4e: per-symbol override may flip this off the global flag.
              setupInterface: resolveSetupInterface(cfg, symbol),
            }
          : null,
        // C5 (2026-05-17) — see hoisted _bundleSnapshot above.
        bundleSnapshot: _bundleSnapshot,
      },
    });
    await setLastAnalysis(symbol, entryTf, { ts: result.endTime, verdict, grade });

    let setupId: number | null = null;
    if (verdict === "TRADE" && result.state.proposedDirection) {
      // RR floor — even though step11 already gates on >= 2.0 internally,
      // honour the operator-tunable MIN_RR here so changing the env var
      // is enough to tighten/loosen without a code edit. A null/0 rr
      // means the deterministic pipeline didn't compute one — let it pass
      // (existing behaviour) so we don't silently drop edge cases.
      const detRr = result.summary?.riskRewardRatio;
      if (
        typeof detRr === "number" &&
        Number.isFinite(detRr) &&
        cfg.MIN_RR > 0 &&
        detRr < cfg.MIN_RR
      ) {
        log.warn("deterministic TRADE skipped: RR below MIN_RR", {
          symbol,
          rr: detRr,
          minRr: cfg.MIN_RR,
        });
      } else {
      // Prefer the agent's analysis as the operator narrative when the agent
      // armed at least one setup (i.e. it concurs with the deterministic
      // TRADE). When the agent armed nothing, fall back to the deterministic
      // narrative — the Δ is still recorded in analyses.payload.agentEnvelope.
      const narrative =
        agentEnvelope && agentEnvelope.armedSetups.length > 0
          ? agentEnvelope.analysis
          : result.summary?.narrative;
      // Skip inserting a setup row when the deterministic summary has no
      // concrete entry/stop/target. Today's session showed 31 such rows
      // ("monitoring ticks") polluting the setups table — verdict was
      // TRADE on direction alone but no actionable price plan. The
      // analysis row already records the full envelope; nothing is lost
      // by dropping the empty setup. Any non-null entry passes through.
      const detEntry = result.summary?.entry ?? null;
      const detStop = result.summary?.stopLoss ?? null;
      const detTarget = result.summary?.takeProfit1 ?? null;
      if (detEntry == null || detStop == null || detTarget == null) {
        log.info("deterministic TRADE skipped: empty entry/stop/target", {
          symbol,
          entry: detEntry,
          stop: detStop,
          target: detTarget,
          grade,
        });
      } else {
      setupId = await insertSetup({
        symbol,
        grade: grade ?? "C",
        direction: result.state.proposedDirection,
        entry: detEntry,
        stop: detStop,
        target: detTarget,
        rr: result.summary?.riskRewardRatio ?? null,
        trade_class: deriveTradeClass(
          (result.state.tradeClass as string | undefined) ?? null,
          result.state.proposedDirection,
          htfContext?.bias ?? null,
        ),
        payload: { ...result.summary, agentEnvelope },
      });
      await publish(channels.setups, {
        id: setupId,
        symbol,
        grade,
        direction: result.state.proposedDirection,
        score: result.summary?.setupScore,
        tradeClass: result.state.tradeClass,
        entry: detEntry,
        stop: detStop,
        target: detTarget,
        rr: result.summary?.riskRewardRatio,
        narrative,
        agentEnvelope,
      });
      }
      }
    }

    // ── 7a. Persist + publish atlas.v2 armedSetups ─────────────────────────
    // When the LLM agent returned a valid envelope, each armedSetup gets its
    // own row in `setups` (tagged atlas:true) and a `kind:"armed"` event on
    // channels.setups. Independent of the deterministic TRADE block above —
    // both can fire on the same tick (the dashboard groups by source).
    //
    // Stage 0.4b: skipped entirely when AGENT_SETUP_INTERFACE="tools".
    // In tools-mode the LLM calls M8_ProposeSetup / M9_MutateSetup directly
    // mid-turn; the handlers already inserted + published + appended
    // lineage, so re-applying the envelope would double-write.
    // Stage 0.4e: per-symbol override allows shadow-running tools-mode on a
    // subset of symbols while the rest stay on the envelope default.
    const _effectiveSetupInterface = resolveSetupInterface(cfg, symbol);
    if (_effectiveSetupInterface === "tools") {
      if (
        agentOutcome &&
        agentOutcome.kind === "ok" &&
        (agentOutcome.envelope.armedSetups.length > 0 ||
          agentOutcome.envelope.setupMutations.length > 0)
      ) {
        log.info("setup_interface=tools: envelope armedSetups/setupMutations ignored", {
          symbol,
          armedSetups: agentOutcome.envelope.armedSetups.length,
          setupMutations: agentOutcome.envelope.setupMutations.length,
        });
      }
    } else if (
      cfg.AGENT_MODE === "claude_code" &&
      agentOutcome &&
      agentOutcome.kind === "ok" &&
      agentOutcome.envelope.armedSetups.length > 0
    ) {
      try {
        const volBlock = deriveVolatilityBlock(result.state, symbol);
        const lastEntryCandle = entryCandles[entryCandles.length - 1];
        const spot = lastEntryCandle && Number.isFinite(lastEntryCandle.close)
          ? lastEntryCandle.close
          : null;
        const armedRes = await persistArmedSetups({
          symbol,
          analysisId,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          envelope: agentOutcome.envelope,
          minStopDistance: volBlock?.minStopDistance ?? null,
          // R6+R7: session-adjusted MIN_RR with adaptive yield when the
          // structural ceiling proves no zone can clear it (down to
          // ABSOLUTE_RR_FLOOR). Same value the LLM saw in the bundle.
          minRr: _effectiveMinRr,
          configuredMinRr: _configuredMinRr,
          spot,
          atr1m: volBlock?.ltfAtr ?? null,
          // R2/R3/R4: HTF + zone candidates so the persistence layer can
          // try to auto-stretch TP / auto-deepen entry before rejecting.
          htfHighs: _htfHighs,
          htfLows: _htfLows,
          evidenceForRrSupport: _bundleEvidence,
          // Daily-review fixes (2026-05-15) — env-toggleable. When the
          // agent self-flags ambiguous HTF bias or late-trend exhaustion,
          // persistence-layer enforces the consequence.
          blockHtfAmbiguous: cfg.BLOCK_HTF_AMBIGUOUS,
          blockTrendMatureLateLongs: cfg.BLOCK_TREND_MATURITY_LATE_LONGS,
          // E2 symbol circuit breaker (Phase 6, 2026-05-17). Pause arming
          // after N stop-outs in the trailing window. 0 disables.
          circuitBreakerLossThreshold: cfg.CIRCUIT_BREAKER_LOSSES,
          circuitBreakerWindowHours: cfg.CIRCUIT_BREAKER_WINDOW_HOURS,
        });
        log.info("agent_armed persisted", {
          symbol,
          persisted: armedRes.persisted.length,
          failed: armedRes.failed.length,
        });
        _persistedCount = armedRes.persisted.length;
        _persistedFailed = armedRes.failed.length;
      } catch (err) {
        log.warn("persistArmedSetups threw", { symbol, msg: (err as Error).message });
      }
    }

    // Apply setupMutations — update / cancel previously-armed atlas setups.
    // Stage 0.4b: also skipped in tools-mode (covered by the tools-mode
    // log line above; M9_MutateSetup applied them mid-turn).
    // Stage 0.4e: uses the same per-symbol _effectiveSetupInterface.
    if (
      _effectiveSetupInterface === "envelope" &&
      cfg.AGENT_MODE === "claude_code" &&
      agentOutcome &&
      agentOutcome.kind === "ok" &&
      agentOutcome.envelope.setupMutations.length > 0
    ) {
      try {
        const mutRes = await applySetupMutations({
          symbol,
          analysisId,
          runId: result.runId ?? `tick-${symbol}-${start}`,
          envelope: agentOutcome.envelope,
          // Used by the early-cancel path to detect SL/TP already breached
          // and to take latest close as the manual-exit fill.
          entryCandles,
        });
        log.info("agent_mutations applied", {
          symbol,
          applied: mutRes.applied.length,
          notFound: mutRes.notFound.length,
          failed: mutRes.failed.length,
        });
        _mutationsApplied = mutRes.applied.length;
        _mutationsFailed = mutRes.failed.length + mutRes.notFound.length;
      } catch (err) {
        log.warn("applySetupMutations threw", { symbol, msg: (err as Error).message });
      }
    }

    // ── 7b. Persist decision graph (full per-trade reasoning lineage) ──────
    // Built from the in-memory PipelineResult; failure is logged but never
    // propagated so a graph-write hiccup cannot block trade emission.
    try {
      const graph = buildDecisionGraph(result);
      await insertDecisionGraph({
        analysis_id: analysisId,
        setup_id: setupId,
        symbol,
        run_id: result.runId,
        profile: profile.name,
        entry_tf: entryTf,
        graph,
      });
    } catch (err) {
      log.warn("decision_graph insert failed", { symbol, msg: (err as Error).message });
    }

    // T17 (2026-05-21) — single structured per-tick summary line.
    // Goal: instant grep/jq over `.worker.log` for cohort comparisons
    // ("how is tools-mode trending today?") without ad-hoc DB queries.
    // All numeric fields default to null/0 so a downstream `jq` selector
    // never has to handle missing keys.
    {
      const _agentMeta = agentOutcome && agentOutcome.kind !== "disabled" && agentOutcome.kind !== "skipped"
        ? agentOutcome
        : null;
      const _cacheRead = _agentMeta?.cacheReadTokens ?? 0;
      const _promptTok = _agentMeta?.promptTokens ?? 0;
      const _cacheHitPct = _promptTok > 0
        ? Math.round((_cacheRead / _promptTok) * 1000) / 10
        : null;
      log.info("tick_summary", {
        symbol,
        runId: result.runId ?? `tick-${symbol}-${start}`,
        analysisId,
        durationMs: Date.now() - start,
        verdict,
        grade,
        score: result.summary?.setupScore ?? null,
        htfBias: htfContext?.bias ?? null,
        setupInterface: _effectiveSetupInterface ?? null,
        agentKind: agentOutcome?.kind ?? "none",
        turns: _agentMeta?.turns ?? null,
        tools: _agentMeta?.tools ?? null,
        usdCost: _agentMeta?.usdCost ?? null,
        promptTokens: _promptTok || null,
        completionTokens: _agentMeta?.completionTokens ?? null,
        cacheReadTokens: _cacheRead || null,
        cacheHitPct: _cacheHitPct,
        armedProposed: agentOutcome?.kind === "ok" ? agentOutcome.envelope.armedSetups.length : 0,
        mutationsProposed: agentOutcome?.kind === "ok" ? agentOutcome.envelope.setupMutations.length : 0,
        persistedCount: _persistedCount,
        persistedFailed: _persistedFailed,
        mutationsApplied: _mutationsApplied,
        mutationsFailed: _mutationsFailed,
        configuredMinRr: _configuredMinRr ?? null,
        effectiveMinRr: _effectiveMinRr ?? null,
        evidenceCount: _bundleEvidence.length,
      });
    }

    return {
      symbol,
      fetched: totalFetched,
      ingested: totalIngested,
      skipped: false,
      verdict,
      grade,
      score: result.summary?.setupScore ?? null,
      tradeClass: (result.state.tradeClass as string | undefined) ?? null,
      htfBias: htfContext?.bias,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = (err as Error).message;
    log.error("tick failed", { symbol, msg });
    try {
      await insertAnalysis({
        symbol, profile: loadConfig().PROFILE,
        verdict: "error",
        payload: { stack: (err as Error).stack },
        error: msg,
      });
    } catch { /* swallow */ }
    return { symbol, fetched: 0, ingested: 0, skipped: false, verdict: "error", durationMs: Date.now() - start, error: msg };
  } finally {
    if (criticOn) {
      tapTickBoundary({
        runId: `tick-${symbol}-${start}`,
        symbol,
        phase: "end",
        durationMs: Date.now() - start,
      });
    }
    await releaseLock(lockKey);
  }
}

function deriveGrade(score?: number | null): string | null {
  if (score == null) return null;
  if (score >= 9) return "A+";
  if (score >= 8) return "A";
  if (score >= 7) return "B";
  if (score >= 5) return "C";
  return null;
}

/**
 * C4 (2026-05-17, Phase 5) — derive trade_class with a tiered fallback
 * so the analyses table doesn't end up with 100% NULL trade_class on
 * TRADE verdicts (today's audit: 4803/4803 NULL). Priority:
 *   1. Explicit value from the deterministic pipeline (step10).
 *   2. Direction-vs-HTF-bias heuristic: aligned → "continuation",
 *      opposed → "reversal", neutral/unknown → "continuation"
 *      (matches the htfContext.classifyAlignment defaults).
 *   3. Null only when direction itself is null (no TRADE verdict).
 */
function deriveTradeClass(
  explicit: string | null,
  direction: "long" | "short" | null | undefined,
  htfBias: "bullish" | "bearish" | "neutral" | "long" | "short" | null | undefined,
): string | null {
  if (explicit) return explicit;
  if (!direction) return null;
  if (htfBias === "bullish" || htfBias === "long") {
    return direction === "long" ? "continuation" : "reversal";
  }
  if (htfBias === "bearish" || htfBias === "short") {
    return direction === "short" ? "continuation" : "reversal";
  }
  return "continuation";
}

/**
 * Per-symbol absolute floor on `minStopDistance` in **price units**.
 * Defends against ATR-collapse-to-sub-pip in dead hours (forensic
 * trigger: 2026-05-14 — 9 USD/JPY SLs at 1.0–1.7 pip stops while 1m
 * ATR ≈ 0.95 pip). Sized at ≈3× the typical 1m range observed in the
 * data so spread spikes alone can't fire the stop. Anything else not
 * listed here gets only the ATR/spread floor.
 */
// L2 (audit-fix-plan-may26): floors bumped ~20% to push noise stops
// past typical wick noise on the 5-pip-ATR pairs that bled in the
// #469/#471/#476/#478/#485 cohort. Pair with the 1.5→1.8×ATR multiplier
// below; combined effect is the L2 "noise-distance stop floor".
const SYMBOL_ABSOLUTE_FLOOR: Record<string, number> = {
  "USD/JPY": 0.06,    // 6 pips (was 5)
  "EUR/USD": 0.0006,  // 6 pips (was 5)
  "GBP/USD": 0.0007,  // 7 pips (was 6)
  "AUD/USD": 0.0007,  // 7 pips (was 6)
  "USD/CAD": 0.0007,  // 7 pips (was 6)
  "NZD/USD": 0.0007,  // 7 pips (was 6)
  "BTC/USD": 120,     // $120  (was $100)
  "ETH/USD": 5,       // $5    (was $4)
};

/**
 * Build the top-level `volatility` block embedded in the Atlas bundle.
 * Drives the noise-stop guardrail —
 *   `minStopDistance = max(spread×3, 1.5×ATR, SYMBOL_ABSOLUTE_FLOOR)`.
 *
 * Multiplier history:
 *   - 0.5× initial (mid-2025)
 *   - 1.0× after Phase-2.5 forensics (2026-04)
 *   - 1.5× after 2026-05-14 forensics — the system prompt promised 1.5×
 *     all along but the floor only enforced 1.0×, so 9 of 13 SLs that day
 *     were sized below the noise floor. Lifted to match the prompt and
 *     added the per-symbol absolute floor (above) for dead-hour ATR
 *     collapse on FX majors. Resolves: `stop_too_tight`, `atr_missing`,
 *     `spread_state_missing`. Returns `undefined` only when ATR is missing
 *     (legacy fallback — guardrail then bypasses, which is itself logged
 *     by persistArmedSetups).
 */
function deriveVolatilityBlock(
  state: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  symbol: string,
): import("../agent/context/initialBundle.js").VolatilityBlock | undefined {
  const atrRaw = state?.atrResult ?? state?.bulk?.foundation?.atr;
  const atr = typeof state?.atr === "number" ? state.atr : (typeof atrRaw?.atr === "number" ? atrRaw.atr : null);
  if (atr == null || !Number.isFinite(atr) || atr <= 0) return undefined;
  const atrPips = typeof atrRaw?.atrPips === "number" ? atrRaw.atrPips : atr;
  const percentile = typeof atrRaw?.percentile === "number" ? atrRaw.percentile : 50;
  const regime: "squeeze" | "normal" | "expansion" =
    percentile <= 25 ? "squeeze" : percentile >= 75 ? "expansion" : "normal";

  const sp = state?.spreadResult as { currentSpread?: number; averageSpread?: number } | undefined;
  const currentSpread = typeof sp?.currentSpread === "number" ? sp.currentSpread : null;
  const averageSpread = typeof sp?.averageSpread === "number" ? sp.averageSpread : null;
  const spreadWidening = currentSpread != null && averageSpread != null && averageSpread > 0
    ? currentSpread > averageSpread * 1.5
    : false;

  const spreadFloor = (currentSpread ?? averageSpread ?? 0) * 3;
  // L2 (audit-fix-plan-may26): bumped 1.5 → 1.8 to push noise stop-outs
  // beyond the typical wick. Behavior reverts by setting env L2_STOP_FLOOR
  // to a different multiplier (e.g. "1.5" to restore old behavior).
  const stopFloorMultEnv = Number(process.env.L2_STOP_FLOOR);
  const stopFloorMult = Number.isFinite(stopFloorMultEnv) && stopFloorMultEnv > 0
    ? stopFloorMultEnv
    : 1.8;
  const atrFloor = atr * stopFloorMult;
  const symbolFloor = SYMBOL_ABSOLUTE_FLOOR[symbol] ?? 0;
  const minStopDistance = Math.max(spreadFloor, atrFloor, symbolFloor);
  const minStopPips = atrPips > 0 && atr > 0 ? (minStopDistance / atr) * atrPips : minStopDistance;

  return {
    ltfAtr: atr,
    ltfAtrPips: atrPips,
    ltfAtrPercentile: percentile,
    regime,
    currentSpread,
    averageSpread,
    spreadWidening,
    minStopDistance,
    minStopPips,
  };
}

/**
 * Microstructure snapshot for the deterministic-context block. Surfaces
 * the same spread the noise-stop floor uses so the LLM and the postmortem
 * auditor see identical numbers.
 *
 * P2-1 (2026-05-14): now also includes a tick-volume z-score on the entry
 * timeframe so the LLM can gate "wait for absorption" decisions instead of
 * blindly fading. Resolves `tick_volume_missing` postmortem gaps.
 */
function deriveMicrostructureBlock(
  state: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  entryCandles?: OHLC[],
): { spread: number | null; spreadAvg: number | null; spreadWidening: boolean; tickVolumeZ: number | null; tickVolumeRecent: number | null; tickVolumeBaseline: number | null } | undefined {
  const sp = state?.spreadResult as { currentSpread?: number; averageSpread?: number } | undefined;
  const spread = sp && typeof sp.currentSpread === "number" ? sp.currentSpread : null;
  const spreadAvg = sp && typeof sp.averageSpread === "number" ? sp.averageSpread : null;
  const spreadWidening = spread != null && spreadAvg != null && spreadAvg > 0
    ? spread > spreadAvg * 1.5
    : false;
  // Tick-volume z-score: mean of last 5 candles vs mean+stdev of trailing
  // 30. Pure z-score over a small window — robust enough to spot absorption
  // (z > +1.5) and dryups (z < -1) without depth-of-book data.
  let tickVolumeZ: number | null = null;
  let tickVolumeRecent: number | null = null;
  let tickVolumeBaseline: number | null = null;
  if (Array.isArray(entryCandles) && entryCandles.length >= 35) {
    const recent = entryCandles.slice(-5);
    const baseline = entryCandles.slice(-35, -5);
    const recentVols = recent.map((c) => Number(c.volume)).filter((v) => Number.isFinite(v) && v > 0);
    const baselineVols = baseline.map((c) => Number(c.volume)).filter((v) => Number.isFinite(v) && v > 0);
    if (recentVols.length >= 3 && baselineVols.length >= 10) {
      const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
      const recentMean = mean(recentVols);
      const baseMean = mean(baselineVols);
      const baseVar = mean(baselineVols.map((x) => (x - baseMean) ** 2));
      const baseStd = Math.sqrt(baseVar);
      tickVolumeRecent = +recentMean.toFixed(2);
      tickVolumeBaseline = +baseMean.toFixed(2);
      if (baseStd > 0) {
        tickVolumeZ = +((recentMean - baseMean) / baseStd).toFixed(2);
      }
    }
  }
  if (!sp && tickVolumeZ == null) return { spread: null, spreadAvg: null, spreadWidening: false, tickVolumeZ: null, tickVolumeRecent: null, tickVolumeBaseline: null };
  return { spread, spreadAvg, spreadWidening, tickVolumeZ, tickVolumeRecent, tickVolumeBaseline };
}

function buildPipelineConfig(args: {
  symbol: string;
  entryTf: Timeframe;
  entryCandles: OHLC[];
  htfCandleMap: Record<string, OHLC[]>;
  htfContext: import("../workflow/htfContext.js").HTFContext | undefined;
  profile: ReturnType<typeof getProfile>;
}): PipelineConfig {
  // Sensible defaults — production worker reads risk profile from env in future.
  return {
    symbol: args.symbol,
    entryTimeframe: args.entryTf,
    htfTimeframes: args.profile.htfTimeframes as Timeframe[],
    candleCount: args.profile.entryCandleCount,

    accountBalance: 10_000,
    riskPercent: 1.0,
    maxDailyLossPercent: 2,
    maxWeeklyLossPercent: 5,
    maxConsecutiveLosses: 3,
    maxOpenPositions: 3,
    pipValue: 10,

    currentSpread: 1,
    averageSpread: 1,
    dailyPnL: 0,
    dailyPnLPercent: 0,
    weeklyPnLPercent: 0,
    existingExposurePercent: 0,
    openPositions: [],
    recentTrades: [],

    entryCandles: args.entryCandles,
    htfCandleMap: args.htfCandleMap,

    htfContext: args.htfContext,
  } as unknown as PipelineConfig;
}
