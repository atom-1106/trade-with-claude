# Fix Effectiveness Review — 2026-06-03 plan vs 2026-06-05 evidence

**Prior report:** [last-30-setups-walkthrough-2026-06-03.md](last-30-setups-walkthrough-2026-06-03.md) — setups #595..#624 (30 setups, ~29h).
**Current report:** [last-25-walkthrough-2026-06-05.md](last-25-walkthrough-2026-06-05.md) — setups #638..#662 (25 setups).
**Window between:** ~50 hours; setups #625..#637 (13 setups) shipped fixes during the gap.

---

## 1. Headline metrics — before vs after

| Metric                      | Prev (2026-06-03) | Now (2026-06-05) |                    Δ |
| --------------------------- | ----------------: | ---------------: | -------------------: |
| Setups walked               |                30 |               25 |                    - |
| Closed                      |                14 |               12 |                    - |
| Wins                        |                 3 |                5 | **+2 (67% wr lift)** |
| Losses                      |                11 |                7 |               **-4** |
| **Win rate**                |           **21%** |          **42%** |          **+21 pts** |
| Realized R                  |            -5.02R |           -3.49R |               +1.53R |
| R per closed setup          |            -0.36R |           -0.29R |        +0.07R (+19%) |
| Cancellations               |                15 |                9 |                   -6 |
| "R left on table" (cancels) |           ~+12.6R |          ~+24R\* |                worse |

\*The +24R figure on the new report is what 5 USD/JPY drift-cancels + #655 (+7.4R) + #660 (+7.34R) would have produced if held. Slightly higher per-setup miss rate, mostly because a single big GBP/USD trend (#655 +7.4R) lit up in the new window.

**Bottom line:** realized PnL improved by +1.53R and win-rate doubled. The "money-on-table" problem migrated from a _limit-too-deep_ failure mode (prev report's F15) to a _correct-cancel-then-no-re-arm_ failure mode (new F-1).

---

## 2. Prior plan status: what shipped, what didn't, what landed elsewhere

| Prev item | Description                                                                            | Status as of 2026-06-05                                    | Landing point                                                                            |
| --------: | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
|   **I-A** | Pullback `limit_too_deep` propose-time gate                                            | **SHIPPED**                                                | T1 + T6 (2026-05-19 / 2026-06-01) — P7 pullback cap + target_runaway 1.5×→1.0×           |
|   **I-B** | Liquidity-pool magnet propose-time gate                                                | **NOT SHIPPED**                                            | -                                                                                        |
|   **I-C** | liveStatus + postmortem MFE/MAE anchored to `triggeredAt`                              | **PARTIAL**                                                | C3 (2026-05-17) shipped postmortem path; liveStatus.mfeR scope still arm-anchored        |
|   **I-D** | P6 `stop_too_tight` gate hardening + sweep-buffer                                      | **PARTIAL**                                                | T12 (2026-06-01) added M9 SL-tighten gate; sweep-buffer rule for original SL not shipped |
|  **II-E** | T15 partial-at-1R promotion                                                            | **DEFERRED**                                               | flagged 2026-06-01 "defer until 5 more samples confirm"                                  |
|  **II-F** | M9 patch re-gating must respect patch scope                                            | **NOT SHIPPED**                                            | -                                                                                        |
|  **II-G** | armed-vs-triggered decision split (RR floor not for triggered)                         | TRIAGED — already handled                                  | -                                                                                        |
|  **II-H** | tool-call response parsing audit (placeholder rationale + hallucinated tool successes) | **PARTIAL**                                                | rationale-validator portion shipped; hallucination detector not shipped                  |
|    Tier 3 | F2/F3 stale-bar / breach-lag                                                           | NOT SHIPPED                                                | -                                                                                        |
|    Tier 3 | F7 same-class circuit breaker per-direction                                            | per-symbol shipped (E2 phase-6); per-direction not shipped | -                                                                                        |
|    Tier 3 | F20 perceived-vs-realized R drift                                                      | NOT SHIPPED                                                | -                                                                                        |
|    Tier 3 | F21 placeholder rationale                                                              | partially via II-H rationale validator                     | -                                                                                        |
|    Tier 3 | F6 graphiti restart                                                                    | **DONE**                                                   | FalkorDB stack live; projector PID 11480/45192; 323 Episodic + 264 Entity nodes          |

---

## 3. Per-fix effectiveness grading

### I-A pullback drift gate — **WORKING AS INTENDED, NEW FOLLOW-ON ISSUE**

**Prev claim:** "Tighten threshold to `1.0× (entry-target-distance)` to catch limit_too_deep ≈ +12.6R left on table."

**New evidence:**

- `entry_drift_invalidated` rule fired 6× (#644 #646 #648 #651 #655 #658) — every fire was _structurally correct_ (price had drifted past entry by the threshold).
- The prior report's F15 footprint _did shrink_: prev had 5 limit-too-deep cancels netting ~+12.6R missed; in the new window the equivalent geometry (limit-too-deep without drift cancel) doesn't appear at all — those would-be setups are now caught earlier by the gate.
- **However**, the gate itself surfaces a NEW failure mode: 5/6 drift-cancels would have been TP winners if held. Total simulated miss ≈ +15R for this 25-setup window.
- This is not a regression in the gate — it's a missing companion (re-arm at new spot when premise intact, surfaced as new F-1 in the synthesis).

**Grade: B+** — fix solved the original problem; uncovered a higher-order one.

---

### I-C trigger-anchored MFE/MAE — **PARTIAL, BUG IN SISTER PATH**

**Prev claim:** Postmortem MFE/MAE windowed from `[max(setup.ts, triggered_at), exit_ts]`; `liveStatus.tradeAgeMs` and `liveStatus.unrealizedR` source from `triggered_at`.

**New evidence:**

- **Postmortem path: WORKING.** New report's m1 reconstructions match the postmortem MFE/MAE values at trigger-anchored windows (#641 mfe 0.24R = lineage trigger 09:13 to exit 11:14; #650 mfe 1.29R = trigger 18:43 to exit 21:13).
- **liveStatus path: BROKEN.** #656 v6 cancel cited `liveStatus.mfeR=1.04` 21 seconds after trigger. The +1.04R MFE was _pre-trigger_ limit-order journey price action; the `mfeR` was sourcing from `armTs`, not `triggeredAt`. The MFE-giveback rule fired immediately on a phantom giveback. Post-exit MFE = +7.62R; the trade would have hit TP.
- C3 (postmortem) was shipped, but the `liveStatus.mfeR` populator was missed.

**Grade: C** — half the fix shipped; the half that drives live behavior didn't. Cost ≈ -2.5R missed winner on #656 alone.

---

### I-D P6 stop_too_tight hardening — **PARTIAL, ORIGINAL-SL PATH STILL UNGUARDED**

**Prev claim:** "When entry is within 1×ATR of LOD/HOD/swept-pool, require SL gap ≥ `minStopDistance + 0.5×ATR`."

**New evidence:**

- **M9 SL-tighten path: GUARDED** (T12 2026-06-01 added minStopDistance enforcement on update). Visible in #639 and #647 where M9 rejected SL-tighten attempts.
- **Original-SL placement path: UNGUARDED.** Three sweep-stop-outs in the new window:
  - #654 GBP/USD short, SL 6 pips above resistance — postmortem `stop_too_tight`, full -1R
  - #657 EUR/USD short, SL 5 pips above 4h swing high — postmortem `stop_too_tight`, -0.42R + missed +7.3R reversion
  - #661 USD/JPY long, SL 6 pips below z_6 support, sweep low 0.8 pips beyond it — postmortem `stop_too_tight`, full -1R + missed +5.78R reversion
- The "+0.5×ATR sweep buffer" suggestion from the prev report was never coded. It's exactly the gap that produced the new report's #3 failure mode (sweep-too-tight on swing-anchor fades).

**Grade: C+** — the M9 path closure is real progress; the original-arm path is the bigger surface area and remains exposed.

---

### II-H rationale validator (placeholder text + hallucinations) — **PARTIAL**

**Prev claim:** Block placeholder rationales; flag tool-response hallucinations.

**New evidence:**

- **Placeholder strings:** none found in the new window (no `"test"`, no `"todo"`, no length-<30 rationales). Rationale field appears to have a minimum-content gate now.
- **Hallucinated tool successes:** none observed in the new window. (Cannot rule out; just no "agent claimed lock-in that didn't happen" surfaced in lineage.)
- **NEW gap surfaced:** #642's rationale literally said _"TP targeting 1.35 round number magnet"_ — passed validation. The validator catches placeholder strings but not structurally-weak TP justifications. Direct sibling of the prev report's F21.

**Grade: B-** — what shipped held; the related "structurally-weak TP rationale" gap is the natural extension.

---

### I-D evidenceIds required gate — **WORKING (BIG WIN)**

The prev report's F5 ("NULL evidence stack at A-grade") affected **19 of 30 setups** with `evidenceIds:[]`, `confluenceCount:null`, `premiseVerb:null`.

**New evidence:** All 25 new setups have populated `evidenceIds[]` arrays with structural references like `zone.z_*`, `htf.bias`, `pool.lp_*`, `momentum.atr/rsi/vwap`, `volatility.minStopDistance`, `htf.keySwingHigh/Low`. F5 is dead.

**Grade: A** — clean kill; biggest single quality lift in the comparison.

---

### II-G armed-vs-triggered RR-floor split — **HOLDING (NO REGRESSION)**

**Prev claim:** "RR floor considerations apply only to ARMED setups, not TRIGGERED."

**New evidence:**

- No instances in the new window of an agent cancelling a TRIGGERED position citing RR-floor.
- #649 was cancelled with "RR ceiling 0.64 < 1.30" but it was ARMED (never triggered) — correct application of the rule.
- `closeIntent` field on triggered closures consistently cites structural reasons (premise broken, MFE giveback, swing-high swept, B3 dead session) — not RR-floor.

**Grade: A** — already-handled triage was correct.

---

## 4. NOT-SHIPPED items: how badly each one cost us

### I-B liquidity-pool magnet gate — **DIRECTLY RESPONSIBLE FOR 4 SETUPS, ~-4R**

Prev claim: "When unswept liquidity pool sits within 0.5R opposite the entry direction, reject as `unswept_pool_magnet`."

New report's failure mode #6 (Wait-for-sweep gate) is a direct rebrand of I-B. Setups affected:

- #654 -1R (London-open sweep took out tight stop)
- #657 -0.42R (4h swing high swept; agent panicked exit; missed +7.3R reversion)
- #661 -1R (z_6 support swept; agent stopped out; missed +5.78R reversion)
- #662 -1R (entered before sellside pool sweep; SL hit on the sweep wick)

If I-B had shipped, three of these (-1R, -1R, -1R = -3R) would have been blocked at proposal; #657 would still have the same SL but the `sweep_tolerance_hold` companion (new F-A657-2) would have prevented the panic-close.

### II-F M9 patch re-gating — **3 SETUPS HIT, -1R + LUCKY +0.3R**

Prev claim: "Skip gates whose only affected field isn't in the patch."

In the new window the M9-rejection-escalates-to-close pattern reappeared:

- #639 EUR/USD short, -0.24R — agent tried SL-tighten, got `min_stop_distance_floor` rejection, treated as "must close"
- #647 GBP/USD long, +0.54R (LUCKY) — same mechanism, opposite outcome (post-exit price went lower, so booking was correct by accident)
- #649 GBP/USD long, cancelled — minStopDistance widening flipped RR ceiling below floor; would have been a +5.93R winner

Net direct impact: -0.24R + 0.54R(lucky) - 5.93R(missed) ≈ **-5.6R expected R-leak**.

### II-E T15 partial-at-1R — **2 SETUPS HIT, OFFSET BY AUTO-TRAIL OVER-CORRECTION**

The new report shows two setups where the auto-trail rule fired (good) but at the wrong threshold:

- #650 USD/JPY short — MFE +1.29R, auto-trail booked +0.21R after 0.5R giveback. Reasonable.
- #659 EUR/USD short — MFE +2.27R, auto-trail-to-BE+ booked +0.30R. **Post-exit price ran another +24.5R.** Disastrous on a swing-sweep entry.

II-E's "partial-at-1R" suggestion would have been the _replacement_ for binary "all-or-nothing" trailing. Without it, the auto-trail-to-BE+ daemon (shipped via I2 / 2026-05-30) is the only actor and it over-prunes. The new report's F-2 ("disable auto-trail for swing-sweep setups until mfe>1.5R") is a direct refinement.

---

## 5. Brand-new failure modes that didn't exist in the prev report

|   # | Pattern                                          | Cause                                                                   | First seen here          |
| --: | ------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------ |
|   1 | **Drift-cancel without re-arm**                  | I-A shipped with no companion re-arm rule                               | NEW (5 USD/JPY misses)   |
|   2 | **Auto-trail-to-BE+ on swing-sweep entries**     | I2 (auto_trail_be_plus) shipped 2026-05-30; over-prunes on sweep theses | NEW (#659 spectacular)   |
|   3 | **liveStatus.mfeR uses arm-anchored window**     | I-C postmortem path fixed; live path missed                             | NEW (#656)               |
|   4 | **outcome_job processing lag (40min)**           | infrastructure regression; outcome_job runs on 15-min cadence           | NEW (#659, race in #661) |
|   5 | **paired-fade leg cancelled by drift**           | drift gate doesn't recognize paired range-fade pairs                    | NEW (#651)               |
|   6 | **minStopDistance widening cancels valid setup** | recompute fires unconditionally                                         | NEW (#649)               |

Items 1, 2, 3 are direct downstream consequences of fixes that DID ship — i.e. the fixes worked but exposed new edges. Items 4, 5, 6 are independent surface area.

---

## 6. Recurring patterns that survived BOTH reports

Patterns observed in BOTH walkthroughs — these have proven resistant to one round of remediation and deserve highest priority next sprint:

| Pattern                                        | Prev evidence                             | Now evidence                                           |
| ---------------------------------------------- | ----------------------------------------- | ------------------------------------------------------ |
| **Stop-too-tight on swing/zone fades**         | F8 (#621 #620 #612 #610 -4R)              | F-3 (#654 #657 #661 -2.42R + missed reversions)        |
| **Wait-for-sweep before fading**               | F17 (#611 #613 #596 premature_entry)      | F-6 (#654 #657 #661 #662 same root)                    |
| **Manual-close in 0.5-1.5R MFE band**          | F16 (#615 #611 #595 target_too_ambitious) | #650 #653 partial improvements; #659 still over-prunes |
| **Round-number / non-structural TP rationale** | F4 gate-gaming                            | F-A642-1 ("1.35 round number magnet")                  |
| **Same-class consecutive cluster**             | F7 GBP cluster #622-#624                  | GBP/USD cluster #654/#655/#656 (75min)                 |

The first two are the **same root cause** wearing different costumes — agent enters before the sweep extends. I-B never shipped; both reports flag it as the highest-R-leak unfixed issue.

---

## 7. Next-sprint recommendations (ranked by combined-window R-leak)

| Rank | Item                                                     | Combined R-leak             | Effort  | Source                |
| ---: | -------------------------------------------------------- | --------------------------- | ------- | --------------------- |
|    1 | Wait-for-sweep gate (I-B + F-6)                          | ≈ -8R                       | small   | unfinished prior plan |
|    2 | Drift-cancel re-arm companion (F-1)                      | ≈ -10R/wk                   | medium  | NEW                   |
|    3 | Auto-trail-disable on swing-sweep entries (F-2)          | ≈ -25R worst-case (#659)    | small   | NEW                   |
|    4 | liveStatus.mfeR trigger-anchored fix (F-4)               | ≈ -2.5R/occurrence          | trivial | I-C completion        |
|    5 | M9 patch-scope re-gating (II-F + F-5)                    | ≈ -5.6R expected            | small   | unfinished prior plan |
|    6 | Sweep-buffer rule on original SL (F-3)                   | ≈ -3R/wk                    | small   | I-D completion        |
|    7 | outcome_job cadence m1 instead of 15min (F-A659-2)       | breaks postmortem causality | medium  | NEW                   |
|    8 | minStopDistance hysteresis on existing setups (F-A649-1) | ≈ -5R single occurrence     | small   | NEW                   |

**Combined estimated R-recovery if all 8 ship: ≈ +25-40R per 50-hour window.** The I-A and I-C fixes have demonstrated the system _can_ recover a few R per week with single-line gate additions; the unfinished prior-plan items (I-B, II-F, II-E) are higher-leverage than the new findings.

---

## 8. Verdict

The 2026-06-03 plan was substantially correct in its diagnosis. Where it shipped fully (evidenceIds, postmortem MFE/MAE, T6 target-runaway, T1 pullback drift), measurable improvement followed (+21pt win-rate, +1.53R realized, F5 eliminated, no rationale-placeholder regressions). Where it shipped partially (liveStatus.mfeR, sweep-buffer SL placement) the partial fix didn't capture the full surface area and bugs migrated to the unfixed half. Where items were deferred (I-B, II-E, II-F) the same failure modes recurred with comparable severity.

The next iteration should _complete_ the partial fixes (I-C live-path, I-D original-SL path) and _finish_ the unshipped I-B + II-F before adding anything new — both reports independently surface them, and the cost of leaving them in place compounds.

---

_Generated 2026-06-05 by cross-referencing both forensic walkthroughs against [/memories/session/plan.md](../../.) implementation log._
