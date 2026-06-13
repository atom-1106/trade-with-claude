# Last-30 Atlas Setups Forensic Walkthrough — 2026-06-03

**Scope**: setups #595 → #624 (30 most recent atlas-tracked) across GBP/USD, EUR/USD, USD/JPY.
**Window**: 2026-06-02 09:08 UTC → 2026-06-03 14:08 UTC (≈29 hours).
**Source-of-truth**: Postgres `setups` + `setup_lineage` + `setup_postmortems` + `candles` (no scratch-folder data; per-tick scratch dirs only contain `.mcp.json` + `system-prompt.txt`).
**Method**: per-setup `setup-deep.cjs` JSON dumps with verbatim LLM `thinkingDelta` + cancel reasons + postmortem reports + 1m price-action proofs.
**Caveat**: graphiti REST endpoint at `:8765` was **down** during this analysis — agent's historical-pattern lookups during ticks would have been silently degraded. (FalkorDB on 6380 is up; only the projector is offline. Per session-memory `graphiti_enable_status.md` the critic at PID 90500 may need a restart to pick up `GRAPHITI_ENABLED=true`.)

---

## 1. Headline numbers

| Bucket                            |                                                                                    Count | Realized R |
| --------------------------------- | ---------------------------------------------------------------------------------------: | ---------: |
| Closed wins (3)                   |                                                                         #608, #599, #595 | **+1.59R** |
| Closed losses (11)                |                         #621, #620, #615, #613, #612, #611, #610, #607, #604, #602, #596 | **−6.61R** |
| Cancelled pre-fill (15)           | #623, #622, #619, #618, #617, #616, #614, #609, #606, #605, #603, #601, #600, #598, #597 |          — |
| Live armed                        |                                                 #624 (cancelled 14:07 mid-investigation) |          — |
| **Net realised across 14 closed** |                                                                                          | **−5.02R** |

But that is **not the biggest number in the dataset**. Cancelled setups whose direction was correct but limit was too deep:

|                   Setup |    endRFavor | Status                                                |
| ----------------------: | -----------: | ----------------------------------------------------- |
|          #616 USD/JPY S |   **+5.16R** | TP was hit before fill; cancelled on target-front-run |
|          #609 GBP/USD L |   **+1.93R** | price went 1R+ in favor without filling               |
|          #606 GBP/USD L |   **+1.91R** | self-cancelled on entry_too_far                       |
|          #603 EUR/USD S |   **+1.93R** | cancel reason verbatim "target front-run"             |
|          #598 GBP/USD L |   **+1.68R** | T6 target_runaway gate fired                          |
| **Total left on table** | **≈ +12.6R** | (vs −5.02R realized)                                  |

**The missed-fill problem is materially larger than the realized-loss problem.** The agent's directional theses were largely correct; entry geometry left ~2.5× the realized loss on the table.

---

## 2. Failure-mode catalogue (22 distinct, F1–F22)

Tags shown as `Fn(setup_ids)`. Each row cites at least one verbatim proof block.

### Entry-side gate failures (propose-time)

| #   | Mode                                                            | Setups                                                                                                                                            | Verbatim proof                                                                                                                                                                           |
| --- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | falling-knife arming (price already past SL when armed)         | #624, #600                                                                                                                                        | #624: 13:23:20 armed, 13:20 5m bar low 1.34252 was already 0.8p below SL 1.3426                                                                                                          |
| F4  | gate-gaming auto-stretch_tp / auto-deepen_entry to clear MIN_RR | #624 (+0.9p), #623 (+0.1p), #621 (+0.3p), #619 (+1.2p), #614 (+0.5p), #615 (+0.6p), #618 (+0.33pt), #600 (**+43pt**), #601 (+0.4p), #596 (+22.6p) | #622 rationale literally: _"Target positioned just below z_6 resistance to satisfy RR floor (2.0)"_                                                                                      |
| F5  | NULL evidence stack at A-grade                                  | #624, #623, #619, #618, #617, #615, #614, #613, #612, #611, #610, #609, #606, #605, #604, #602, #599, #598, #597 (most of dataset)                | nearly every payload has `evidenceIds:[]`, `confluenceCount:null`, `premiseVerb:null`                                                                                                    |
| F8  | stop_too_tight at LOD/HOD with explicit sweep expectation       | #621 (postmortem class), #620 (pm class), #612 (pm class), #610 (pm class), #595 (related: BE-stop noise-out before TP)                           | #621 pm: _"SL placed at 1.1605, just 1 pip below the LOD (1.1606). The agent explicitly anticipated a liquidity sweep at the NY open"_                                                   |
| F10 | auto-deepened entry compounds tight-stop risk                   | #621, #618, #614, #615, #600, #601                                                                                                                | #621: deepened entry 0.3p closer to LOD trap, postmortem class stop_too_tight                                                                                                            |
| F15 | pullback entry too deep, missed move                            | #616 (+5.16R), #609 (+1.93R), #606 (+1.91R), #603 (+1.93R), #598 (+1.68R)                                                                         | #616 cancel reason: _"target 159.86 was already reached before entry filled (current spot 159.70)"_                                                                                      |
| F17 | premature_entry against unswept liquidity pool (magnet ignored) | #611 (pm class), #613 (pm class), #596 (pm class)                                                                                                 | #611 pm: _"Entered long at z_6 while noting the range was in premium and an unswept sellside liquidity pool (lp_2) acted as a magnet below"_                                             |
| F19 | P6 stop_too_tight gate leaked on M8 propose                     | #605 (0.6-pip stop accepted)                                                                                                                      | #605 cancel reason at +26s: _"recurring mistake 'stop_too_tight' (selfHistory). 0.6 pip stop is too vulnerable to noise"_ — the gate that should have rejected at propose let it through |
| F21 | tool confusion — submitted M8 with placeholder rationale "test" | #597                                                                                                                                              | rationale is literally `"test"`; cancel reason `"mistake"` 3 seconds later                                                                                                               |

### Per-tick reasoning failures (mid-life)

| #   | Mode                                                                                   | Setups                                                                                    | Verbatim proof                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F2  | stale-bar misread (claim "stop unbreached" when prior bar broke it)                    | #624 v5, #623 v3, #614 v17                                                                | #624 v5 (13:53:12): _"stop at 1.3426 remains unbreached"_ — prior 13:50 5m bar had low 1.34225                                                           |
| F3  | breach-detection lag (multiple revalidations after SL hit)                             | #624 (~17 min), #614 (~23 min)                                                            | #624: 13:50 SL breach → 14:07:57 cancel = 17 min lag with 3 holds in between                                                                             |
| F7  | consecutive same-class repetition (5+ same-direction same-symbol entries within hours) | GBP/USD L cluster #622-#624 (3 in 5h); USD/JPY S chain #613→#616→#617→#618→#620 (5 in 6h) | #613-#620 chain seeded by premature_entry, kept iterating without circuit-break                                                                          |
| F12 | MFE/MAE measured from `arm_at` not `triggered_at`                                      | #620 (pm reports +1.80R but pre-fill), #612 (+1.49R pre-fill), #595                       | #620 pm mfe=1.80R but limit didn't fill until trigger; pre-trigger excursion is unrealizable                                                             |
| F13 | liveStatus.mfeR drift from postmortem mfe                                              | #620 v26: liveStatus.mfeR=0.38; pm reports 1.80                                           | per-tick value used for management ≠ post-fact metric                                                                                                    |
| F18 | hold-time math uses arm_at instead of triggered_at                                     | #607 (pm class `prompt_issues / ambiguous_rule`)                                          | #607 pm: _"Agent calculated trade staleness using time since creation (255m) rather than time since trigger (141m), leading to a premature manual exit"_ |

### Mutation / management failures

| #   | Mode                                                                       | Setups                                                                                                              | Verbatim proof                                                                                                                                                                                    |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F9  | M9 patch rejected with terminal `entry_wrong_side` for non-entry mutations | #621 v20 (TP-only patch), #620 v30 (expiry-only patch)                                                              | #621 v20: _"Attempted to tighten TP ahead of buyside pool lp_1 but the update was rejected"_; pm `tool_signature_unclear`                                                                         |
| F11 | trigger→stopout in single 1m bar (zero mgmt opportunity)                   | #621, #612                                                                                                          | #621: triggered 12:31:59, sl_hit 12:32:00; #612: triggered 06:01:59, sl_hit 06:12:00                                                                                                              |
| F14 | bailing live trade because RR-recovery is impossible (wrong frame)         | #620 v32 manual cancel at −0.80R                                                                                    | v32 cancel reason: _"widening drops RR < 1.30 floor. Canceling to avoid stop_too_tight recurring mistake"_ — but RR floor doesn't apply once triggered                                            |
| F16 | target_too_ambitious in 0.7R–1.0R MFE band (no protection rule)            | #615 (pm class, MFE 0.85R→−0.15R), #611 (pm class, MFE 0.86R→−0.56R), #595 (pm class, MFE 7.42R→+0.30R via BE-stop) | #615 pm: _"If the agent had trailed the stop or taken partial profits at 0.85R MFE … the trade could have been a scratch or slight winner instead of a small loss"_                               |
| F20 | agent perceives unrealizedR ≠ engine's realized R at close                 | #602 (pm tool_gap)                                                                                                  | #602 pm: _"Agent stated it was cutting the trade at −0.51R, but the actual realized R was −0.8267, indicating a discrepancy"_                                                                     |
| F22 | hallucinated tool-call response success                                    | #595 v49                                                                                                            | #595 pm prompt_issue: _"Agent hallucinated successfully cancelling the trade to lock in +1.68R in v49, despite correctly noting in v47 that the setup was immutable pending outcome_job closure"_ |

### Infra / observability gaps

| #   | Mode                                         | Evidence                                                                                                                                                  |
| --- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F6  | graphiti :8765 unreachable for entire window | every dump shows `"graphiti": {"error":""}`; FalkorDB at 6380 was up but the projector was not; agent ran without historical-pattern context for 30 ticks |

---

## 3. What worked — the positive controls

Two clean wins (#608 +1.02R, #599 +0.27R) plus #604 (managed structural-invalidation exit at −0.66R from −1R risk) define the model behavior to preserve:

- **#608 v10 verbatim**: _"sellside pool lp_1 swept at 159.88; closing short to book 1.3R before potential reversal"_ — confluence-3 entry + sweep-aware exit at MFE ≥1.0R.
- **#599 pm verbatim** what_went_right: _"Agent correctly executed the MFE lock rule to protect capital after price retraced from a peak MFE of 1.27R"_ — the existing MFE-decay-lock rule (≥1.0R MFE threshold) DID fire correctly and protected +0.27R.
- **#604 pm verbatim**: _"Agent actively monitored the structural premise (z_5 support) and manually closed the trade early when the zone flipped to resistance, saving approximately 0.34R"_ — structural-invalidation exit prevented a full −1R loss.
- **#601** correctly cancelled a long because _"Cancelling long setup in premium range; marketContext.range dictates sell_only, breaking structural premise"_ — range-position rule applied correctly.
- **#605** self-cancelled in 26s on `selfHistory` recall of stop_too_tight — recurringMistakes feedback loop works.

**Common factor**: all five preserved-positives involve the agent ACTING on a single, named, structural rule (sweep, range-position, MFE-decay, stop_too_tight memory). When the rule fires, behavior is good. The dataset's losses are mostly cases where the corresponding rule didn't exist, didn't fire, or fired late.

---

## 4. Improvement plan — proof-ranked promotion candidates

Promotion bar: **≥2 direct postmortem-class confirmations OR ≥1 critical (>1R) impact in this 30-setup sample.**

### Tier 1 (PROMOTE NOW — multi-hit + costly)

#### **I-A. Pullback-side `limit_too_deep` propose-time gate** (addresses F15)

Direct evidence: #616 (+5.16R), #609 (+1.93R), #606 (+1.91R), #603 (+1.93R), #598 (+1.68R) = **≈ +12.6R left on table** in 30 setups. Plan-T1 already extended P7 to pullback side at `2.0×max(atr1m, stopDistance)` — but #616's missed move proves the threshold is still too generous. **Tighten to `1.0× (entry-target-distance)` symmetric with the chase-side T6 fix.** A pullback long whose entry is more than 1.0× of the planned reward distance from spot is structurally more risk-of-runaway than reward.

Implementation site: [trading-agent/src/worker/gateChain.ts](trading-agent/src/worker/gateChain.ts) P7 — add new check `if (isPullback && entryDistance > tpDistance) reject('entry_too_far_pullback')`. New gateChain test cases.

#### **I-B. Liquidity-pool magnet propose-time gate** (addresses F17)

3 direct postmortem `premature_entry` classes (#611, #613, #596) all citing the same root: _"unswept liquidity pool acted as a magnet"_ against entry direction. Counterfactual on each: wait for sweep first.

Implementation: in M8 propose, when `marketContext.liquidity.below[0]` (for longs) or `.above[0]` (for shorts) sits within `0.5R × entry_risk_distance` opposite the direction of trade AND between spot and entry, reject with reason `unswept_pool_magnet` (NON-TERMINAL — agent re-arms past the pool).

#### **I-C. F18+F12 fix: liveStatus must expose `triggeredAt`-anchored age + MFE** (addresses F18, F12, F13)

Three distinct postmortem-confirmed bugs with same root: agent's mental model anchors to `armed_at` instead of `triggered_at`. #607 pm `prompt_issues:ambiguous_rule`; #620 pm shows mfe=1.80R that was unrealizable pre-fill; #620 v26 liveStatus.mfeR=0.38 vs postmortem 1.80 mismatch.

Implementation:

- `agent/postmortem/computeMfeMae.ts` — change candle window to `[max(setup.ts, triggered_at), exit_ts]`. Add a `tradeOpenAt` field on the postmortem row.
- `liveStatus.tradeAgeMs` and `liveStatus.unrealizedR` must source from `triggered_at`. If status='armed' both are null.
- Prompt addendum (atlas.v3.x): "When citing trade age or MFE on a TRIGGERED setup, use `liveStatus.tradeAgeMs` / `liveStatus.mfeR` only. Pre-trigger excursions are unrealizable and must be ignored."

#### **I-D. P6 propose-time `stop_too_tight` gate hardening** (addresses F19, F8)

F19 direct: #605 with 0.6-pip stop accepted by M8. F8 direct: 4 postmortem `stop_too_tight` classes (#621, #620, #612, #610) on triggered trades that filled with sub-minStopDistance buffer to LOD/HOD/zone-edge.

Implementation:

- Hard guard in P6: when `minStopDistance` is null/undefined in `ToolGateShapeSnapshot`, reject (do not pass). Symmetric with the T12 update-path fix from session memory.
- New sub-rule in P6: when entry is within 1×ATR of LOD/HOD/swept-pool, require SL gap ≥ `minStopDistance + 0.5×ATR` (additional buffer). Reason code `stop_inside_liquidity_layer`.

### Tier 2 (PROMOTE — single-occurrence but structural)

#### **II-E. T15 partial-at-1R promotion** (addresses F16)

3 direct postmortem `target_too_ambitious` classes (#615, #611, #595) all in the 0.7R-2R MFE band where the existing MFE-decay-lock rule (≥1.0R) doesn't engage early enough. T15 was deferred 2026-06-01 awaiting 5 more samples; we now have 3 in 30 setups.

Implementation:

- Prompt v3.x rule: "When `liveStatus.mfeR ≥ 0.7` AND the structural premise begins showing exhaustion (15m trend.exhausting OR liquidity-pool tagged that was the original target proxy), the agent SHOULD call M9 with action='update' and patch SL to entry±0.3R (BE+ scratch). When `liveStatus.mfeR ≥ 1.0` the existing MFE-decay-lock rule continues to apply."
- No code change — pure prompt addition, behavioural.

#### **II-F. M9 patch re-gating must respect patch scope** (addresses F9)

Direct: #621 v20 (TP-only patch rejected as `entry_wrong_side`), #620 v30 (expiry-only patch rejected as `entry_wrong_side`). The merged-armed-setup re-gate is firing rules on fields not in the patch.

Implementation: in [tools/setup/proposeMutate.ts](trading-agent/src/tools/setup/proposeMutate.ts) `mutateSetup`, before re-running `runGateChain`, build a `patchedFieldsSet` and skip any gate whose only affected field isn't in the set. Specifically: P7 `entry_*` only fires when patch contains `entry`. P5 `rr_below_threshold` always fires.

#### **II-G. F14 fix: armed-vs-triggered decision split in prompt** (addresses F14)

Direct: #620 v32 cancel of triggered live trade at −0.80R citing `widening drops RR < 1.30 floor` — but RR floor irrelevant once triggered; risk is realized.

Implementation: prompt v3.x addendum: "MIN_RR considerations apply only to ARMED (pre-trigger) setups. For TRIGGERED setups, decisions must be based on (a) structural invalidation, (b) MFE-decay rules, or (c) explicit sweep/exhaustion exits. Do NOT cancel a triggered position because its remaining-RR drops below MIN_RR."

#### **II-H. F22 fix: tool-call response parsing audit** (addresses F22)

Direct: #595 v49 hallucinated successful M9 cancel.

Implementation: in [claudeCodeRunner.ts](trading-agent/src/agent/claudeCodeRunner.ts) or wherever the tool response is surfaced to the model, add a post-tool-call invariant log: every M9 call must be followed by either `setupNotMutable_observed` or `mutationApplied_observed`. If the agent's next thinkingDelta cites a `lock-in` figure that doesn't appear in the most recent tool response, flag it as `tool_response_hallucination` in lineage and surface in critic snapshots. Open question: does the runner echo `{ok:false, reason:'setup_not_mutable'}` back into the agent's context window robustly? Worth verifying with a unit test against `setup_not_mutable` paths.

### Tier 3 (defer with watch-condition)

| Item                                                                                       | Status                                                    | Watch trigger                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | --- | --------------- |
| F7 consecutive same-class circuit breaker (E2 from session-memory plan, now per-direction) | already shipped per-symbol; needs per-direction extension | promote when ≥3 same-direction consecutive losses on a single symbol within 6h occur in 2 of next 5 trading days                                                                   |
| F20 perceived-vs-realized R drift (#602)                                                   | unclear root cause (slippage? snapshot lag?)              | first add diagnostic logging in close path: `closeSpotPrice`, `agentPerceivedSpot`, `slippagePips` on lineage `closed` event; promote a hard gate after 3 instances of >0.2R drift |
| F21 tool-confusion "test" rationale (#597)                                                 | n=1                                                       | add an M8 zod-validator rejecting rationale length <30 chars OR rationale matching `/^(test                                                                                        | todo | tbd | placeholder)/i` |
| F2/F3 stale-bar / breach-lag (#624, #623, #614)                                            | likely upstream candle-bundle freshness                   | add per-tick `bundleEdgeMs = now - latestCandleTs`; if >120000ms, log warn and disable revalidation-claims about "stop unbreached"                                                 |
| F6 graphiti restart                                                                        | infra                                                     | restart critic worker (PID 90500) with `GRAPHITI_ENABLED=true`; verify `recentRejections[]` and historical-fact lookups appear in next 5 ticks                                     |

---

## 5. Per-symbol stratification

| Symbol            | Setups | Closed wins | Closed losses | Cancelled |      Net R |
| ----------------- | -----: | ----------: | ------------: | --------: | ---------: |
| **GBP/USD long**  |     13 |   1 (+0.27) |     4 (−2.55) |         8 | **−2.28R** |
| **USD/JPY short** |      9 |   1 (+1.02) |     4 (−1.97) |         4 | **−0.95R** |
| **EUR/USD**       |      8 |   1 (+0.30) |     3 (−1.83) |         4 | **−1.53R** |

GBP/USD long is the worst symbol with 8 cancelled (mostly F1, F4, F7 GBP cluster) and only one small win. **#622–#624 cluster (3 GBP/USD longs, all targeting 1.34337 swing-low reclaim, all failed)** is the canonical F7 evidence.

---

## 6. Suggested next-action sequence (operator)

1. **Restart critic worker with `GRAPHITI_ENABLED=true`** (F6) — verifies historical-pattern context plumbing in next 5 ticks.
2. **Tier-1 fixes I-A through I-D in one PR** — symmetric scope; small code; ≈12 new gate-chain tests.
3. **Tier-2 prompt additions (II-E + II-G)** — single prompt-version bump; document rationale citing specific setup IDs.
4. **F9 patch-scope re-gating fix (II-F)** — separate PR; isolated to `proposeMutate.ts`.
5. **Tooling audit for F22** — add tool-response invariants in critic; ship as observability-only first.

---

## 7. Methodology notes

- All proofs cited verbatim from `setup_lineage.payload_json.thinkingDelta` / `.reason` and `setup_postmortems.*_json` columns.
- Price proofs cross-referenced against `public.candles` table at 1min/5min granularity, all timestamps explicitly UTC.
- Per-tick scratch dirs under [agent-scripts/](agent-scripts/) confirmed empty of analytic data (only `.mcp.json` + `system-prompt.txt`); not used as input.
- Graphiti facts unavailable due to projector being down — flagged inline; not used as input. Any improvement-area conclusions are based purely on Postgres-resident evidence.
- Setup #624 was cancelled mid-investigation at 14:07:57 UTC — its post-cancel state is captured.
- Per-setup deep dumps preserved at `%TEMP%\setups\s{id}.json` for re-derivation. Helper at [trading-agent/scripts/setup-render.cjs](trading-agent/scripts/setup-render.cjs).
