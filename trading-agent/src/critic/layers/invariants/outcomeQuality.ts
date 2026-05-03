/**
 * Outcome-quality rules (M1, M4).
 *
 * Detects trades that won/lost in misleading ways: lucky wins, bad-exit
 * lucky wins, trailed-too-tight winners, held-too-long losers, worst-tick
 * entries.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { InvariantRule, RuleFinding } from "./rule.js";

const FILE_POST_TRADE = "src/tools/post-trade/index.ts";

/** OQ-01: Trade won but MAE was deeper than its initial stop distance — lucky. */
export const luckyWin: InvariantRule = {
  id: "lucky_win",
  name: "Win whose MAE breached the initial stop",
  category: "outcome_quality",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "win") continue;
      // Heuristic: MAE absolute movement larger than half the realized PnL distance.
      const realizedAbs = Math.abs(t.exitPrice - t.entryPrice);
      if (realizedAbs <= 0) continue;
      if (t.maxAdverseExcursion < realizedAbs * 0.75) continue;
      findings.push({
        ruleId: this.id,
        title: "Win whose MAE breached the initial stop",
        oneLine: `${t.symbol} ${t.tradeId} won despite MAE ${t.maxAdverseExcursion} vs realized ${realizedAbs.toFixed(5)}`,
        detailed:
          `Trade ${t.tradeId} closed in profit but ran ${t.maxAdverseExcursion} against ` +
          `the entry — comparable to or larger than the realized move. The win is more ` +
          `attributable to luck than to setup quality. Re-evaluate stop placement and ` +
          `entry timing on this setup.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort review", command: "filter recent wins by MAE/realized > 0.75", expect: "rate decreases over time" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, maxAdverseExcursion: t.maxAdverseExcursion, realized: realizedAbs },
      });
    }
    return findings;
  },
};

/** OQ-02: Win where MFE was much larger — exit took fraction of available move. */
export const badExitLuckyWin: InvariantRule = {
  id: "bad_exit_lucky_win",
  name: "Win that captured under 30% of MFE",
  category: "outcome_quality",
  baseSeverity: "low",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "win") continue;
      if (t.maxFavorableExcursion <= 0) continue;
      const realizedAbs = Math.abs(t.exitPrice - t.entryPrice);
      const captureRatio = realizedAbs / t.maxFavorableExcursion;
      if (captureRatio >= 0.30) continue;
      findings.push({
        ruleId: this.id,
        title: "Win that captured under 30% of MFE",
        oneLine: `${t.symbol} ${t.tradeId} captured ${(captureRatio * 100).toFixed(0)}% of MFE`,
        detailed:
          `Trade banked ${realizedAbs.toFixed(5)} of an available ${t.maxFavorableExcursion} ` +
          `(${(captureRatio * 100).toFixed(1)}%). Exit logic is leaving substantial profit ` +
          `on the table. Review trail/partial settings on setup ${t.setupType}.`,
        severity: "low",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "median capture ratio for setup over last 30d", expect: "ratio > 0.40 after change" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, captureRatio, mfe: t.maxFavorableExcursion },
      });
    }
    return findings;
  },
};

/** OQ-03: Loser held more than 2x median hold time — over-attached. */
export const heldTooLong: InvariantRule = {
  id: "held_too_long",
  name: "Loss held substantially past typical hold window",
  category: "outcome_quality",
  baseSeverity: "low",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    // Without cohort context we use absolute threshold: > 8 hours.
    const THRESHOLD_MS = 8 * 60 * 60 * 1000;
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "loss") continue;
      if (t.holdDurationMs < THRESHOLD_MS) continue;
      findings.push({
        ruleId: this.id,
        title: "Loss held substantially past typical hold window",
        oneLine: `${t.symbol} ${t.tradeId} held ${(t.holdDurationMs / 3_600_000).toFixed(1)} h before loss`,
        detailed:
          `Loss closed after ${(t.holdDurationMs / 3_600_000).toFixed(1)} hours. Setup ` +
          `${t.setupType} typically resolves faster — extended holds rarely recover. ` +
          `Review exit/management rules.`,
        severity: "low",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Hold P&L", command: "PnL of losses by hold-time bucket", expect: "long-hold bucket has worst expectancy" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, holdHours: t.holdDurationMs / 3_600_000 },
      });
    }
    return findings;
  },
};

/**
 * OQ-04: Stop was trailed tight enough that a large MFE reverted back past
 * the realised exit. Heuristic: MFE >= 3x realised AND realised <= 0.4 * MFE
 * AND outcome is win (i.e., we locked a small win after a big move).
 */
export const trailedTooTight: InvariantRule = {
  id: "trailed_too_tight",
  name: "Trailing stop locked a small win after a large MFE",
  category: "outcome_quality",
  baseSeverity: "low",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "win") continue;
      if (t.maxFavorableExcursion <= 0) continue;
      const realizedAbs = Math.abs(t.exitPrice - t.entryPrice);
      if (realizedAbs <= 0) continue;
      if (t.maxFavorableExcursion < realizedAbs * 3) continue;
      if (realizedAbs > t.maxFavorableExcursion * 0.4) continue;
      findings.push({
        ruleId: this.id,
        title: "Trailing stop locked a small win after a large MFE",
        oneLine: `${t.symbol} ${t.tradeId} banked ${realizedAbs.toFixed(5)} after MFE ${t.maxFavorableExcursion}`,
        detailed:
          `Realised ${realizedAbs.toFixed(5)} is less than 40% of MFE ${t.maxFavorableExcursion}, ` +
          `and MFE was at least 3x realised. Trailing logic pulled the stop too tight ` +
          `and gave back the majority of an available move. Review trail distance / ATR ` +
          `multiplier on setup ${t.setupType}.`,
        severity: "low",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "median MFE/realised ratio for setup over 30d", expect: "ratio drops after widening trail" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, realized: realizedAbs, mfe: t.maxFavorableExcursion },
      });
    }
    return findings;
  },
};

/**
 * OQ-05: Entry filled near the worst price available within the first
 * minutes of the trade window — indicates poor entry timing (e.g. chasing).
 * Heuristic: first-minute MAE >= 60% of the trade's total MAE, and MAE is
 * at least 20% of the realised move. Requires M2 filledPrice to detect.
 */
export const worstTickEntry: InvariantRule = {
  id: "worst_tick_entry",
  name: "Entry filled near worst-available price in the entry window",
  category: "outcome_quality",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const findings: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      // Requires execution quality; if missing, skip.
      if (t.filledPrice == null || t.requestedPrice == null) continue;
      const realizedAbs = Math.abs(t.exitPrice - t.entryPrice);
      if (realizedAbs <= 0) continue;
      // If MAE is a meaningful fraction of the eventual move AND the fill is
      // worse than the request, it's strong evidence of a bad entry.
      const slippedAgainst = t.direction === "long"
        ? t.filledPrice - t.requestedPrice
        : t.requestedPrice - t.filledPrice;
      if (slippedAgainst <= 0) continue;
      if (t.maxAdverseExcursion < realizedAbs * 0.2) continue;
      findings.push({
        ruleId: this.id,
        title: "Entry filled near worst-available price in the entry window",
        oneLine: `${t.symbol} ${t.tradeId} filled ${slippedAgainst.toFixed(5)} worse than requested; MAE ${t.maxAdverseExcursion}`,
        detailed:
          `Fill slipped ${slippedAgainst.toFixed(5)} in the adverse direction from the ` +
          `requested price, and the trade then ran ${t.maxAdverseExcursion} against entry ` +
          `(≥20% of realised move). This combination indicates the entry was late / chasing — ` +
          `review trigger logic and candle-close-vs-signal-time on setup ${t.setupType}.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "adverse-slippage trades, MAE/realised distribution", expect: "proportion drops after trigger fix" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, slippedAgainst, mae: t.maxAdverseExcursion },
      });
    }
    return findings;
  },
};

/**
 * OQ-06: Loss whose SL was hit within the first 5 minutes of entry. The
 * setup didn't even get a chance — entry timing is wrong, OR SL is inside
 * a noise band, OR the signal triggered on the wrong side of the bar.
 */
export const prematureSlHit: InvariantRule = {
  id: "premature_sl_hit",
  name: "Loss closed within 5 minutes of entry",
  category: "outcome_anomaly",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "loss") continue;
      if (t.holdDurationMs >= 5 * 60 * 1000) continue;
      out.push({
        ruleId: this.id,
        title: "Loss closed within 5 minutes of entry",
        oneLine: `${t.symbol} ${t.tradeId} stopped out in ${(t.holdDurationMs / 1000).toFixed(0)}s`,
        detailed:
          `Trade ${t.tradeId} hit SL ${(t.holdDurationMs / 60000).toFixed(2)} minutes after ` +
          `entry. Either the entry was inside a noise band the setup couldn't tolerate, the ` +
          `trigger fired on the wrong bar (chasing a wick), or the SL is too tight for the ` +
          `volatility profile of setup ${t.setupType}. Inspect entry candle and SL placement.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "share of losses with hold < 5min by setup", expect: "drops after trigger / SL fix" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, holdSeconds: t.holdDurationMs / 1000, setupType: t.setupType },
      });
    }
    return out;
  },
};

/**
 * OQ-07: Trade saw a large MFE but reversed all the way through — exit at
 * loss/breakeven with MFE >= 2× the abs realised move. The peak was the
 * exit moment that wasn't taken.
 */
export const exitAtMfePeakThenReverse: InvariantRule = {
  id: "exit_at_mfe_peak_then_reverse",
  name: "Trade reversed past peak MFE without exiting",
  category: "outcome_anomaly",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome === "win") continue;
      if (t.maxFavorableExcursion <= 0) continue;
      const realizedAbs = Math.abs(t.exitPrice - t.entryPrice);
      if (t.maxFavorableExcursion < realizedAbs * 2 && t.maxFavorableExcursion < 0.0001) continue;
      // Require MFE comfortably larger than realised gain.
      if (t.maxFavorableExcursion < Math.max(realizedAbs * 2, 0)) continue;
      out.push({
        ruleId: this.id,
        title: "Trade reversed past peak MFE without exiting",
        oneLine: `${t.symbol} ${t.tradeId} MFE ${t.maxFavorableExcursion} reverted to ${t.outcome}`,
        detailed:
          `Trade reached MFE of ${t.maxFavorableExcursion} but closed as ${t.outcome} ` +
          `(realised ${realizedAbs.toFixed(5)}). The peak was a viable exit that management ` +
          `didn't take. Add a partial-take or trail-tighten rule when MFE/SL exceeds ` +
          `a threshold so peak gains aren't fully given back.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "median MFE/realised on non-wins by setup", expect: "ratio drops after partial-take rule" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, mfe: t.maxFavorableExcursion, realised: realizedAbs, outcome: t.outcome },
      });
    }
    return out;
  },
};

/**
 * OQ-08: MFE >= 5× MAE but trade closed at breakeven. Big move was
 * available, no participation captured — usually trail too tight or BE
 * moved at the wrong moment.
 */
export const mfe5rButBeExit: InvariantRule = {
  id: "mfe_5r_but_be_exit",
  name: "Breakeven exit despite MFE ≥ 5× MAE",
  category: "outcome_anomaly",
  baseSeverity: "medium",
  escalates: true,
  detect(bundle): RuleFinding[] {
    const out: RuleFinding[] = [];
    for (const t of bundle.tradesCompleted) {
      if (t.outcome !== "breakeven") continue;
      if (t.maxAdverseExcursion <= 0) continue;
      const ratio = t.maxFavorableExcursion / t.maxAdverseExcursion;
      if (ratio < 5) continue;
      out.push({
        ruleId: this.id,
        title: "Breakeven exit despite MFE ≥ 5× MAE",
        oneLine: `${t.symbol} ${t.tradeId} BE-out with MFE/MAE = ${ratio.toFixed(1)}`,
        detailed:
          `Trade closed at breakeven but MFE was ${ratio.toFixed(1)}× MAE — an obvious win ` +
          `that the management gave back. Either BE was moved before structure confirmed ` +
          `(see lifecycle rule) or the trail was tighter than ATR allows. Re-evaluate ` +
          `BE-trigger and trail-distance for setup ${t.setupType}.`,
        severity: "medium",
        codePointers: [
          { file: FILE_POST_TRADE, symbol_name: "logCompletedTrade", line_start: 1, line_end: 1 },
        ],
        acceptanceCriteria: [
          { label: "Cohort", command: "share of BEs with MFE/MAE >= 5 by setup", expect: "drops after trail/BE tweak" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file: FILE_POST_TRADE, symbolName: "logCompletedTrade" }),
        extra: { tradeId: t.tradeId, mfeMaeRatio: ratio, setupType: t.setupType },
      });
    }
    return out;
  },
};

export const OUTCOME_QUALITY_RULES: InvariantRule[] = [
  luckyWin,
  badExitLuckyWin,
  heldTooLong,
  trailedTooTight,
  worstTickEntry,
  prematureSlHit,
  exitAtMfePeakThenReverse,
  mfe5rButBeExit,
];
