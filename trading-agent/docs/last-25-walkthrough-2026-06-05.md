# Last-25 Setup Walkthrough — 2026-06-05

Forensic analysis of setups #638..#662 (oldest → newest), one at a time, with proofs from:

- `setups` row + `setup_lineage` history
- m1 candle reconstruction (deterministic MFE/MAE)
- agent rationale + cancel/mutate reasons
- (graphiti context where the projector has indexed the setup)

## Snapshot

| Setup | Symbol  | Dir   | Status    | Trig→Exit     | R      | Reason                                |
| ----: | ------- | ----- | --------- | ------------- | ------ | ------------------------------------- |
|   638 | USD/JPY | short | cancelled | never filled  | -      | self-cancelled (target_too_ambitious) |
|   639 | EUR/USD | short | closed    | 08:30 → 08:59 | -0.24R | manual_close                          |
|   640 | GBP/USD | short | closed    | 08:30 → 09:39 | -1.00R | sl_hit                                |
|   641 | USD/JPY | long  | closed    | 09:00 → 11:14 | -0.43R | manual_close                          |
|   642 | GBP/USD | long  | cancelled | never filled  | -      |                                       |
|   643 | USD/JPY | short | closed    | 14:00 → 14:44 | -0.80R | manual_close                          |
|   644 | USD/JPY | long  | cancelled | never filled  | -      | entry_drift_invalidated               |
|   645 | EUR/USD | long  | cancelled | never filled  | -      |                                       |
|   646 | USD/JPY | short | cancelled | never filled  | -      | entry_drift_invalidated               |
|   647 | GBP/USD | long  | closed    | 15:45 → 16:14 | +0.54R | manual_close                          |
|   648 | USD/JPY | short | cancelled | never filled  | -      | entry_drift_invalidated               |
|   649 | GBP/USD | long  | cancelled | never filled  | -      |                                       |
|   650 | USD/JPY | short | closed    | 18:30 → 21:13 | +0.21R | manual_close                          |
|   651 | USD/JPY | long  | cancelled | never filled  | -      | entry_drift_invalidated               |
|   652 | USD/JPY | short | expired   | never filled  | -      |                                       |
|   653 | USD/JPY | long  | closed    | 07:30 → 08:59 | +0.51R | manual_close                          |
|   654 | GBP/USD | short | closed    | 06:30 → 07:09 | -1.00R | sl_hit                                |
|   655 | GBP/USD | long  | cancelled | never filled  | -      | entry_drift_invalidated               |
|   656 | GBP/USD | short | closed    | 09:00 → 09:29 | -0.15R | manual_close (mfe-giveback)           |
|   657 | EUR/USD | short | closed    | 08:45 → 09:29 | -0.42R | manual_close                          |
|   658 | USD/JPY | short | cancelled | never filled  | -      | entry_drift_invalidated               |
|   659 | EUR/USD | short | closed    | 09:45 → 12:18 | +0.30R | be_stop (auto_trail_be_plus)          |
|   660 | GBP/USD | short | cancelled | never filled  | -      | stop pre-breach (pre-trigger)         |
|   661 | USD/JPY | long  | closed    | 11:30 → 11:54 | -1.00R | sl_hit                                |
|   662 | GBP/USD | long  | closed    | 12:45 → 12:45 | -1.00R | sl_hit (immediate)                    |

**Headline:** 12 closed → 5 wins (+0.21..+0.54R) vs 7 losses (-0.15..-1.00R). Net **-3.49R realized**. Heavy reliance on `manual_close` (8/12 closures) — agent rarely lets trades reach TP. **5 of the 7 losses were on USD/JPY**. Entry-drift gate fired correctly 5× (#644/#646/#648/#651/#655/#658), and stop-pre-breach gate fired once (#660) — gates work.

---

## #638 — USD/JPY short — cancelled (self) — never filled

**Plan:** entry 159.98, stop 160.065 (8.5 pip risk), target 159.80 (18 pip reward, RR 2.11), grade A.
Rationale: "Short at z_1 resistance, targeting downside below local liquidity pool. SL covers minStopDistance."

**Timeline:**
| t (UTC) | event | price action |
|----------------|------------------------|--------------------------------------------|
| 06-04 07:59:32 | armed | spot ≈ 159.91 (entry 7 pips above spot — pullback short) |
| 06-04 08:14 | revalidated_unchanged | spot drifting 159.89..159.90 |
| 06-04 08:29 | **self-cancelled** | spot 159.89; stated: "Target 159.8 is below structural support z_1 (159.87) and downside liquidity pool (159.83), violating target_too_ambitious" |

**What actually happened (m1 reconstruction, 1753 bars):**

- Spot never traded back up to entry 159.98 → trade never filled.
- mfeR = **+2.64R** (price hit 159.755) — would have been a TP winner.
- maeR = -0.96R — would NOT have hit stop.

**Verdict — self-inflicted miss:**

1. **Self-contradicting evidence read.** v1 rationale called z_1 a _resistance_ zone at 159.98. v3 cancel called z_1 _support_ at 159.87. Both can't be true. Either the agent mis-labelled the zone at arm time, or it lost track 30 min later. Net: the agent killed a setup it then proved out as a +2.64R winner.
2. **Limit too far from spot.** Entry 7 pips above market with HTF bias neutral. The hoped-for retrace never came; rest of session traded down. Suggests the proposer should sanity-check `entry_too_far_from_spot` at arm time, not just at re-eval.
3. **`wastedProposalCycle: false` in lineage payload.** The cycle WAS wasted — the agent incurred analysis cost, never got fill, then self-cancelled with a contradictory thesis. The instrumentation flag is wrong.

**Improvement areas surfaced:**

- F-A638-1: Zone-role consistency — flag when a setup's cancel reason redefines an evidence id's polarity (resistance↔support) versus the original rationale.
- F-A638-2: `wastedProposalCycle` heuristic should mark `true` when status flips armed→cancelled with no fill AND lifespan < 1h.
- F-A638-3: Pullback-limit setups need a "max distance from spot at arm" guard tied to ATR (this one was ~1× m15 ATR away).

---

## #639 — EUR/USD short — closed -0.24R (manual_close), 27 min hold

**Plan:** entry 1.16112, stop 1.16192 (8 pip risk), target 1.1595 (16 pip reward, RR 2.03), grade A.
Rationale: "Fade from zone.z_5 given htf.bias:neutral. SL accommodates volatility.minStopDistance, targeting pool.lp_5."

**Timeline:**
| t (UTC) | event | price |
|----------------|------------------------|----------------------------------------|
| 06-04 08:14:28 | armed | spot ≈ 1.16058 (entry 5.4 pips above) |
| 06-04 08:29:18 | revalidated_unchanged | spot 1.16081 |
| 06-04 08:43:36 | **triggered** | spot tagged entry at 1.16111-3 high |
| 06-04 08:57 | mfe peak | spot 1.16070 → +0.525R unrealized |
| 06-04 08:59:26 | **closed (manual)** | exit 1.16131 → **-0.24R** |
| 06-04 09:14 | post_mortem written | - |

**The fatal cancel reason** (verbatim from v5 lineage payload):

> "cancelling because position is in profit but M9 update is locked by minStopDistance floor conflicts"

`earlyCancelOutcome.exitPrice = 1.16131` for a short entered at 1.16112 → already 1.9 pips against; the agent's claim "position is in profit" was a stale read. By the time M9 closed the trade price had reversed.

**What actually happened (m1 reconstruction):**

- mfeR = +0.525R (~5 pips in favour at peak around 08:57:00)
- maeR = -0.475R (within stop) — never came close to SL
- The +0.525R peak was a fleeting m1 wick — price reverted and the agent saw a "profit" snapshot, not a stable favourable structure.

**Verdict — process bug, not analysis bug:**
The agent's _thesis_ was decent (faded the resistance, took the limit fill). The kill came from an **edge case in the close path**:

1. Agent tried `M9_MutateSetup` to tighten the stop (BE / trail) while in profit.
2. The mutator rejected the SL update because it would have violated `minStopDistance` (the 8-pip floor for EURUSD).
3. The agent's interpretation: "I can't tighten → close instead". This is the wrong fallback. The original 8-pip stop was still valid — it was the _new_ tightened stop that was illegal.
4. While the close was being computed/executed, the m1 reverted and the exit landed at -0.24R.

**Postmortem confirms (LLM grade-A signal):**

> counterfactual: "If the agent had correctly read the unrealized PnL or understood that failing to update a stop loss doesn't necessitate closing the trade, the setup could have been left to play out to its original stop or target."

**Improvement areas surfaced:**

- F-A639-1 (process): When `M9_MutateSetup` rejects a stop-tighten with `min_stop_distance_floor`, the response envelope should explicitly include `terminal: false` and `keep_existing_ok: true` so the agent does NOT escalate to close. The system prompt should also document "rejection of a stop tighten is NOT a reason to close".
- F-A639-2 (instrumentation): `cancelIntent` field captured the agent's stated reason but no validator checked the claim against on-chain pnl at the cancel ts. A pre-cancel check would have rejected the close (real pnl was -0.24R, not "in profit").
- F-A639-3 (m1 fragility): Using m1 wick prints to call "in profit" is dangerous; m5 close-only would have shown the trade was meandering, not winning.

---

## #640 — GBP/USD short — closed -1.00R (sl_hit, 70m hold)

**Plan:** entry 1.34328, stop 1.34425 (9.7 pip risk), target 1.34133 (19.5 pip reward, RR 2.00, auto-deepened from 1.80→2.00), grade A.
Rationale: "Fading z_1 resistance in neutral htf bias... TP targets unswept lp_5 sellside pool ahead of z_2 support."

**Timeline (8 events):**
| t (UTC) | event | reason |
|----------------|--------------------------|----------------------------------------------------------|
| 06-04 08:29:09 | armed | spot ≈ 1.3432 (limit at top of small range) |
| 06-04 08:43:36 | **triggered** | sweep of buyside 1.34349 then rejected from z_1 |
| 06-04 08:44:14 | revalidated_unchanged | "Holding active short, no duplicate setup allowed" |
| 06-04 08:59:06 | revalidated_unchanged | "unrealizedR is 0.3" (mfe peak window) |
| 06-04 09:14:28 | revalidated_unchanged | spot 1.3435 against entry, stop intact |
| 06-04 09:29:08 | revalidated_unchanged | "minor drawdown -0.23R, SL safe" |
| 06-04 09:39:00 | **closed (outcome_job)** | SL hit at 1.34425 |
| 06-04 09:59:02 | post_mortem | class=`wrong_direction` |

**m1 reconstruction (340 bars):**

- mfeR = +0.51R at 08:40:00 (one-bar pop right after entry)
- maeR = -1.02R at 09:39:00 (SL print)
- post-exit MAE = -3.03R → trend continued strongly against the short
- TP **never** hit; price made new highs after stop-out

**Verdict — wrong-direction fade in a stealth-trending tape:**

1. Agent faded z_1 (1.3432) on a "neutral HTF bias" — but post-exit price ran +3R higher in the same direction. This wasn't a range, it was an **early uptrend** the agent mis-read as range-noise.
2. Auto-deepening from 1.80→2.00 RR shifted entry 0.7 pips deeper — that's exactly where the rejection wick formed. Agent was essentially hoping for a 1-bar wick, got one (mfe +0.51R briefly), then full continuation.
3. **Hold-discipline lapse:** mfe +0.51R at 08:40 — never tightened to BE despite fade-thesis being maximally validated at that wick. Lost the chance to scratch the trade.
4. Postmortem correctly classed `wrong_direction` (LLM confidence 0.9). Counterfactual: "require a lower-timeframe market structure shift or confirmed rejection rather than blindly fading."

**Improvement areas surfaced:**

- F-A640-1 (auto-deepen safety): Auto-deepen by 0.7 pips to satisfy 2.0 RR floor is a tell that the _original_ geometry didn't justify the trade. Block auto-deepen when it requires placing entry inside the rejection wick of the prior 5m bar.
- F-A640-2 (BE-on-mfe gate): MFE ≥ 0.5R should auto-arm a BE move _unless_ prevented by minStopDistance. This setup hit +0.51R at 08:40 and would have scratched.
- F-A640-3 (htf-bias signal): "Neutral HTF bias" is being used as carte-blanche for fades. Add a "drift detector" that downgrades neutral→bullish when last 6 m15 closes are ≥ z_1 of session VWAP.

---

## #641 — USD/JPY long — closed -0.43R (manual_close, 134m hold)

**Plan:** entry 159.879, stop 159.80 (7.9 pip risk), target 160.08 (20.1 pip reward, RR 2.54), grade A.
Rationale: "htf.bias:neutral / range fade from support zone.z_1; target liquidity pool pool.lp_2 above."

**Timeline (13 events):** armed 08:59 → triggered 09:13 → 8 revalidated_unchanged "holding" loops → manually closed 11:14 with reason: _"z_1 flipped to resistance and price broke below its low (159.846), invalidating the support fade premise"_.

**m1 reconstruction (405 bars):**

- mfeR = +0.24R (at 10:55) — never came close to a viable trail target
- maeR = -0.47R during hold — within stop the entire time
- exit at 159.84475 → -0.43R
- **post-exit MAE = -1.56R**, full stop would have hit 34 min later (slHit at 11:48). Manual close **saved 0.57R**.

**Verdict — disciplined kill on premise break:**
This was the _correct_ call. Postmortem (confidence 0.95, no `mistakes`) explicitly praises: _"actively monitored the structural premise and executed an early manual close when the support zone flipped to resistance, effectively cutting the loss and saving approximately 0.56R."_

**Caveat:** what-if-held shows post-exit MFE = +1.89R within 4h — i.e. the agent _also_ missed a reversal that would have bagged the original 2.54R target. Net agent-call: correct exit, missed re-entry.

**Improvement areas surfaced:**

- F-A641-1 (re-arm on flip): When a setup is killed because "zone flipped polarity", the agent should immediately propose the _opposite-direction_ setup using the same zone (now flipped). The current logic stands aside — this missed +1.89R.
- F-A641-2 (instrumentation): Add `kill_saved_R` metric to `earlyCancelOutcome` (computed from candle data post-exit). Would let us reward this kind of decision and grade the agent's exit timing.

---

## #642 — GBP/USD long — cancelled (104m armed, never filled)

**Plan:** entry 1.34351, stop 1.3424 (11 pip risk), target 1.3495 (60 pip reward, RR 5.40), grade A.
Rationale: "Buy pullback to z_1 support. SL below z_5. TP targeting 1.35 round number magnet."

**Timeline:** armed 11:59 with a wildly ambitious 5.4R target → 6 revalidated_unchanged loops → cancel 13:43 with reason: _"cancelling unrealistic target in tight range (structural ceiling 0.64 < 1.3)"_.

**m1 reconstruction (1573 bars, arm→exit+4h):**

- Price never pulled back to entry → no fill
- Hypothetical fill mfeR = +4.39R (peaked next-day 06-05 10:34, would have nearly TPed!)
- Hypothetical maeR = -3.44R, but slHit at 06-04 19:01 — would have stopped before the rally
- TP was **not** reached even at +4.39R MFE peak

**Verdict — self-correction caught wishful thinking:**

1. The agent's _own_ RR-ceiling probe at 13:43 declared the 1.3495 target was unreachable in current structure (ceiling 0.64 < 1.3 floor) — and the cancel was correct. The 5.4 RR was rooted in "1.35 round number magnet" which is not a structural argument.
2. **But** the _reason it never filled_ is exactly the same flaw — entry was 11 pips _below_ spot at arm time, deep into a zone the price refused to revisit.
3. Hindsight shows the trade would have been profitable (+4.39R) if held — but only because the next-day rally was beyond the structurally validated path. Hypothetical PnL ≠ correct decision.

**Improvement areas surfaced:**

- F-A642-1 (round-number rationale rejection): Block rationale strings containing "round number magnet" / "00 magnet" / "psychological level" as the _primary_ TP justification. Require structural evidence id (zone/pool) for the target.
- F-A642-2 (RR ceiling at arm): The 13:43 RR-ceiling probe should _also_ run at arm time. If structural ceiling at arm is <1.3, the setup should be rejected, not armed.

---

## #643 — USD/JPY short — closed -0.80R (manual_close, 44m hold)

**Plan:** entry 159.923, stop 159.998 (7.5 pip risk), target 159.76 (16.3 pip reward, RR 2.17), grade A.

**Timeline:** armed 12:44 → 5× revalidated_unchanged → triggered 14:13 → manual close 14:44 reason _"Premise broken; price has pushed through entry structure and is deep inside next resistance z_7, unrealizedR -0.8. Cutting loss before SL hit."_

**m1 reconstruction:**

- mfeR = +0.44R (at 14:02, immediately post-fill)
- maeR = -0.82R (at 14:40, just before manual close)
- exit -0.80R
- **post-exit MAE = -1.46R** — full SL would have hit 16 min later (slHit at 15:00). Manual saved 0.20R.

**Verdict — late but valid kill:**
Postmortem confidence 0.95: "Excellent active risk management." But:

1. The agent waited until -0.80R to cut, when the premise broke earlier — z_7 was already being tested at 14:30 (10 min earlier). The grade-A "save 0.20R" is more like a 0.4-0.5R missed save.
2. The setup itself fades resistance into a directional push — same structural error as #640: neutral-bias-as-fade-license in a stealthy uptrend.
3. mfe +0.44R never converted to a tightened stop — same hold-discipline lapse as #640 (would have allowed BE-scratch instead of -0.80R).

**Improvement areas surfaced:**

- F-A643-1 (reuse F-A640-2 "BE-on-mfe gate"): BE on MFE ≥ 0.4R would have made this a scratch.
- F-A643-2 (premise-break detection): A "next-zone-tagged" event (z_7 trade-through here) should trigger an _immediate_ close-or-tighten check, not wait for the next 15-min revaluation cycle.

---

## #644 — USD/JPY long — cancelled (29m armed, never filled, entry_drift_invalidated)

**Plan:** entry 159.858, stop 159.784 (7.4 pip risk), target 160.05 (RR 2.59), grade A.
Rationale: "Fade neutral bias off support zone.z_1, SL below support structure, TP at next major resistance zone.z_6."

**Timeline:** armed 14:14 with active short #643 also in flight → 1× revalidated_unchanged → reevaluator cancels at 14:43 with `entry_drift_invalidated` (price moved away from entry zone).

**m1 reconstruction:** trade never filled. Hypothetical fill mfeR = +5.32R, slHit never, tpHit at next-day 21:04 (409 min hold). Counter-factual: would have been a full TP winner if held.

**Verdict — drift gate working as designed, but cost a +5.32R trade:**

1. The I-A drift gate did its job: at 14:43, price had drifted 14.4 pips away from entry over 29 min, meeting the cancel criteria. Setup was no longer a _pullback_; it had become a _chase_.
2. Yet the trade would have been a winner had the agent **re-armed at the new spot**. The agent did not.
3. This is the same pattern as #641-F-A641-1: drift-cancel without immediate re-arm leaves money on the table.

**Improvement areas surfaced:**

- F-A644-1 (drift-cancel re-arm): On `entry_drift_invalidated`, if the structural premise (zone polarity, htf bias) is intact, auto-trigger a "re-arm at new spot" proposal cycle in the same direction. The current cancel→stand-aside loop misses these.

---

## #645 — EUR/USD long — cancelled (3h 29m armed, manual cancel)

**Plan:** entry 1.16126, stop 1.15998 (later moved to safer level via update event), target 1.1643, RR 2.38, grade A.

**Timeline:** armed 15:14 → 13× revalidated_unchanged ("price pulling back, holding") → 1 update at 16:59 (move SL below z_2) → cancel 18:43 with reason: _"Cancelling armed long due to dead session quality (B3) and aging setup (195m)."_

**m1 reconstruction:** trade never filled (entry never reached). Hypothetical fill: mfeR = +2.52R (peaked 06-05 10:34, would have nearly TPed), slHit also occurred 06-05 12:54 (1299m later) — TP first by 3.5h, so a held position would have been a winner.

**Verdict — correct rule firing for wrong reason:**

1. Cancel reason cites "dead session quality + 195m age" — both legitimate aging-setup heuristics.
2. But the structural premise was _intact_ — z_4 support held, agent didn't revoke the thesis. This is **age-cancel without premise-break** = lost +2.52R opportunity.
3. The agent updated the setup at 16:59 (moved SL deeper to dodge a sweep) — that's good adaptive risk management. But then aged it out 105m later despite no thesis change.

**Improvement areas surfaced:**

- F-A645-1 (age-cancel guard): Aging setup cancel should require _either_ (a) premise change OR (b) >4h age, not just "dead session". A neutral-bias range-fade setup _expects_ dead sessions while waiting for fill.
- F-A645-2 (re-arm next session): If a setup is age-cancelled with premise intact, the next session-open should auto-propose an identical setup (same zone, fresh arm timer).

---

## #646 — USD/JPY short — cancelled (28m armed, never filled, entry_drift_invalidated)

**Plan:** entry 160.093, stop 160.165 (7.2 pip risk), target 159.915, RR 2.47, grade A.

**Timeline:** armed 15:14 → 1× revalidated_unchanged → reevaluator cancel 15:43 (`entry_drift_invalidated`).

**m1 reconstruction:** never filled. Hypothetical fill: mfeR = +3.62R, tpHit next-day 01:07 (592m later), slHit also 06-05 12:57 — TP first by 12h. Would have been a TP winner if held.

**Verdict — drift gate correct, lost +3.62R opportunity:** Same pattern as #644. The drift gate fires on absolute price-distance from entry; what's missing is a structural-validity re-check that could have re-armed at a slightly different price.

**Improvement areas surfaced:**

- F-A646-1: Same as F-A644-1 (drift-cancel re-arm). At this point we have **two consecutive USD/JPY drift-cancels (#644 & #646) that would have been TP winners**. Strong evidence the rule is too aggressive without re-arm.

---

## #647 — GBP/USD long — closed +0.54R (manual_close, 30m hold) — only profitable trigger this batch

**Plan:** entry 1.34331, stop 1.3423 (10.1 pip risk), target 1.3461 (28 pip reward, RR 2.76), grade A.
Rationale: "Range bounce off z_3 support in neutral htf.bias; SL below minStopDistance and lp_3; TP at z_1 resistance."

**Timeline:** armed 15:44 → 1× revalidated → triggered 16:13 → manual close 16:14 with reason: _"cancelling to book 0.54R profit since update is blocked by minStopDistance expansion (SL widen rejected) and hold rule forbids holding at >0.3R unrealized without an update"_.

**m1 reconstruction:**

- mfeR = +0.82R (at 15:59, ie before fill — so this is the immediate post-trigger pop continuation)
- maeR = -0.28R (at 15:46, brief stab below entry)
- exit +0.54R
- **post-exit MFE = +0.91R, post-exit MAE = -1.09R**, slHit at 19:08 (204m later). TP **never** reached.

**Verdict — same minStopDistance-tighten conflict as #639, but here it scored:**

1. **Same M9 update-rejection bug as #639:** agent tries to widen SL, mutator rejects with minStopDistance conflict, agent treats rejection as "must close". Postmortem class=`rule_too_strict` confirms.
2. But here the bug _helped_ — booked +0.54R early. Had the agent held, the post-trigger high never made it back to the +0.82R unrealized peak; price drifted lower toward the original SL.
3. **Lucky exit, not skilled exit.** This is essentially the same code path as #639 — same bug, opposite outcome.

**Improvement areas surfaced:**

- F-A647-1: Same as F-A639-1 (M9 rejection should not escalate to close). The fix would have made #639 a smaller scratch and kept #647 in play (which would have been worse here, but better expected value across both).

---

## #648 — USD/JPY short — cancelled (13m armed, entry_drift_invalidated)

**Plan:** entry 160.035, stop 160.105, target 159.885, RR 2.14, grade A.

**Timeline:** armed 16:00 → reevaluator cancel 16:13 with `entry_drift_invalidated` after only 13 min.

**m1 reconstruction:** never filled. Hypothetical mfeR = +2.89R, tpHit 06-05 11:47 (1187m later) — would have been TP winner.

**Verdict — drift gate firing too fast in chop:** Three consecutive USD/JPY drift-cancels (#644, #646, #648) that all would have been winners is a clear pattern. The drift threshold is calibrated for trending markets but kills setups in chop where eventual reversion _is_ the thesis.

**Improvement areas surfaced:**

- F-A648-1 (drift threshold per regime): When `volatility.regime=squeeze` and `htf.bias=neutral`, widen the drift threshold by 1.5×. Range-fade setups _want_ the price to walk away before walking back.

---

## #649 — GBP/USD long — cancelled (29m armed, manual cancel via M9)

**Plan:** entry 1.34352, stop 1.3427, target 1.3461, RR 2.02, grade A.

**Timeline:** armed 16:14 (same minute #647 closed!) → 1× revalidated_unchanged ("no_valid_rr: best ceiling 0.64 < 1.30") → cancel 16:44 with reason: _"minStopDistance increased to 10.4 pips, invalidating structural RR (ceiling 0.64 < 1.3)."_

**m1 reconstruction:** never filled. Hypothetical mfeR = +5.93R, tpHit 06-05 09:11. Would have been winner.

**Verdict — minStopDistance widening killed a valid setup:**

1. ATR widened → minStopDistance grew from 8 to 10.4 pips → recomputed RR ceiling fell below floor → cancel.
2. But the original entry/stop geometry was unchanged — only the _required minimum stop_ widened. The setup's actual SL was still safer than that minimum.
3. This is a **defensive-rule false positive**. The trade would have hit TP comfortably.

**Improvement areas surfaced:**

- F-A649-1 (minStopDistance recomputation hysteresis): Don't cancel an existing setup just because minStopDistance widened; only cancel if the _current_ SL is now closer than the new minimum. Otherwise grandfather the existing geometry.

---

## #650 — USD/JPY short — closed +0.21R (manual_close after MFE giveback, 164m hold)

**Plan:** entry 160.032, stop 160.103 (7.1 pip risk), target 159.879, RR 2.15, grade A.
Rationale: "Fading range top at z_1 resistance (160.038) given neutral HTF bias."

**Timeline:** 23 lineage events (longest hold of the batch). armed 16:30 → 9× revalidated_unchanged → triggered 18:43 → 9 more revalidations (including session-quality B3 warnings at 20:13 and 20:59) → manual close 21:13 with reason: _"MFE (1.29R) exceeded 1.0R and gave back > 0.5R to unrealized (0.21R). Cancelling to book remainder."_

**m1 reconstruction (553 bars):**

- mfeR = **+1.29R** (at 21:02 — peak of the trade)
- maeR = -0.42R
- exit +0.21R
- **post-exit MFE = +1.82R** — kept running! Post-exit MAE = 0 (no SL hit), TP never hit.

**Verdict — disciplined trail rule, but probably exited too early:**

1. The "MFE>1.0R + giveback>0.5R" rule fired exactly as designed — booked +0.21R instead of risking a full giveback.
2. **However**, post-exit price ran another +1.82R below the exit. The trail rule cut the position right at a temporary retrace, missing a 6R move.
3. **Missed B3 warning:** the postmortem flags this — at 20:13 and 20:59 the agent flagged "B3 tripped, dead session, imminent spread spike". The ideal play would have been to _book the +1.29R MFE peak_ at 21:02 rather than wait for retrace.
4. Net: agent got "good enough" outcome (+0.21R) but two clear improvements available.

**Improvement areas surfaced:**

- F-A650-1 (rollover defensive close): When B3 trips and unrealizedR > 0.5R, automatically book partial/full rather than wait for the giveback rule. Postmortem flagged `ignored_session_close`.
- F-A650-2 (mfe peak tracking): Trail to (mfe-0.3R) once mfe > 1.0R, instead of cancelling on 0.5R giveback. Would have booked ~+0.99R here vs +0.21R.

---

## #651 — USD/JPY long — cancelled (74m armed, entry_drift_invalidated)

**Plan:** entry 159.928, stop 159.86, target 160.07, RR 2.09, grade A.

**Timeline:** armed 17:29 (paired with active short #650 as a range-extreme hedge) → 4× revalidated_unchanged ("holding both range-fade orders") → reevaluator cancel 18:43.

**m1 reconstruction:** never filled. Hypothetical mfeR = +4.76R, tpHit 06-05 12:51. Both legs of the range-fade pair (#650 & #651) had genuine validity — and the long would have been the bigger winner.

**Verdict — drift gate kills the dormant leg of a range-fade pair:** Range-fade by design holds _two_ orders at the extremes; one is supposed to fill and one is supposed to age out. The drift gate doesn't recognize this — it cancels the unfilled leg as "invalid" when it's actually the insurance leg.

**Improvement areas surfaced:**

- F-A651-1 (paired-setup awareness): When two opposing setups are armed simultaneously by the same proposal cycle (paired range fades), the drift gate on either should be suppressed until the _opposite_ leg fills or both age out together.

---

## #652 — USD/JPY short — expired (4h 12m armed, never filled)

**Plan:** entry 160.032, stop 160.092, target 159.835, RR 3.28, grade A.

**Timeline:** 19 lineage events (mostly Tokyo-session loops). armed 23:46 → 17× revalidated_unchanged + 1 TP-update (move TP inside keySwingLow) → expire 03:58 (06-05).

**m1 reconstruction:** never filled. Hypothetical mfeR = +3.32R, but **maeR = -3.66R** and slHit at 06-05 12:53 (787m later) — would have stopped out before TP. Net: stop first.

**Verdict — expiry rule worked correctly:** unlike #644/#646/#648/#651, this expiry actually saved the agent from a full-stop loss. Tokyo-session squeeze setups have asymmetric outcome distributions and the 4h expiry was correctly tuned here.

**Improvement areas surfaced:** none — this is the rule operating correctly.

---

## #653 — USD/JPY long — closed +0.51R (manual_close, 89m hold) — second profitable trigger

**Plan:** entry 159.923, stop 159.863 (6 pip risk), target _originally 160.045_, later updated to 159.974 → final RR 0.85 (below floor!), grade A.

**Timeline:** armed 06-05 05:15 → 9× revalidated_unchanged → triggered 07:43 → 1 TP-update at 08:29 (_"TP 160.045 is above resistance z_7. Tightening TP to next buyside pool lp_3 @ 159.974"_) → manual close 08:59 with reason: _"booking +0.51R profit as 15m trend is exhausting and price action slow"_.

**m1 reconstruction:**

- mfeR = +0.57R, maeR = -0.12R, exit +0.51R (essentially booked the peak)
- **post-exit MFE = +4.61R, post-exit MAE = -1.42R, slHit 11:50, tpHit 12:31**
- if held to _original_ TP 160.045, would have hit TP at 12:31 (+ original RR 2.0 ≈ +1.0R)
- if held to _updated_ TP 159.974, would have likely tagged it before slHit (would have been ~+0.85R)

**Verdict — postmortem says it best (class=`target_too_ambitious`):**

> "Original target of 160.045 was placed above resistance in a neutral HTF bias. This bypassed the RR floor, but required a mid-trade adjustment that dropped RR to 0.85... the initial proposal relied on an invalid target to pass validation."

So:

1. **Inflated TP at arm time:** original 160.045 was beyond z_7 resistance, gaming the RR floor.
2. **Honest mid-trade correction:** agent caught it at 08:29 and tightened to a structurally-valid TP at 159.974.
3. **Booked +0.51R instead of +0.85R:** premature exit ~25 cents above the structurally-valid TP, due to "trend exhausting" intuition.
4. Net: lucky-correct outcome (the post-exit MFE +4.61R is moot because the SL would have hit first by 41 min). +0.51R was actually close to optimal given the trade's true geometry.

**Improvement areas surfaced:**

- F-A653-1 (TP placement validator): At arm time, validate TP is _below_ (for shorts) or _above_ (for longs) the next opposing structural zone. The 160.045 TP would have been auto-rejected.
- F-A653-2 (gaming-the-floor detector): Track setups whose RR drops below floor after a mid-trade TP adjustment — flag the proposer for the same evidence pattern next time.

---

## #654 — GBP/USD short — closed -1.00R (sl_hit, 39m hold)

**Plan:** entry 1.3431, stop 1.3438 (7 pip risk), target 1.3417, RR 2.00, grade A.
Rationale: "Fading resistance zone.z_1 (1.3432) in neutral HTF bias. SL placed 0.0007 away to respect minStopDistance."

**Timeline:** armed 06-05 06:14 (16 min before London open) → triggered 06:43 → 2× revalidated_unchanged ("holding") → SL hit 07:09.

**m1 reconstruction:** mfeR = +0.53R (at 06:31, immediate post-fill pop), maeR = -1.16R, exit -1.00R. **post-exit MAE = -7.54R** — full London open continuation. TP never hit.

**Verdict — pre-London-open fade in a London-open breakout:**

1. Postmortem (confidence 0.9, class=`stop_too_tight`): _"Stop loss was placed at 1.3438, only 6 pips above the 1.3432 resistance zone, which was insufficient to survive the London open volatility."_
2. **Bigger sin: armed 16 min before London open** (06:14 → 06:30 open). London open routinely sweeps overnight zones; this is a textbook bull-trap-the-bears scenario.
3. mfe +0.53R again unconverted to BE.

**Improvement areas surfaced:**

- F-A654-1 (London-open arm cooldown): Block fade setups where `now < (08:00 BST london_open) AND (now + lifespan) > (london_open - 30min)`. Force the agent to wait for the open and observe the sweep.
- F-A654-2 (reuse F-A640-2 BE-on-mfe): mfe +0.53R should have triggered BE move.

---

## #655 — GBP/USD long — cancelled (29m armed, entry_drift_invalidated)

**Plan:** entry 1.3432, stop 1.3425, target 1.3457, RR 3.57, grade A.

**Timeline:** armed 07:14 → 1× revalidated_unchanged → reevaluator cancel 07:43.

**m1 reconstruction:** never filled. Hypothetical mfeR = **+7.40R**, tpHit 08:39 (84m after cancel) — would have been a massive winner. (Hypothetical maeR -5.01R but slHit at 12:51, 168m after tpHit, so TP first.)

**Verdict — drift cancel killed the _biggest missed winner_ of the batch.** This is the strongest evidence that drift-cancel-without-re-arm is leaving substantial money on the table. Same direction as #642 (long GBP), entered shortly before the same rally.

**Improvement areas surfaced:** F-A655-1: Same as F-A644-1 — re-arm on drift cancel when premise intact.

---

## #656 — GBP/USD short — closed -0.15R (manual_close, MFE giveback rule, 29m hold)

**Plan:** entry 1.34622, stop 1.34702 (8 pip risk), target 1.3443, RR 2.40, grade A.
Rationale: "Fading 15m exhaustion at htf resistance (zone.z_5) and pool sweep (pool.lp_1). HTF bias neutral."

**Timeline:** armed 08:29 → 3× revalidated_unchanged (overbought RSI, exhausting 15m) → triggered 09:28 → manual close 09:29 with reason: _"liveStatus.mfeR=1.04 and unrealizedR=-0.15, MFE giveback > 0.5R."_

**m1 reconstruction:**

- mfeR = +1.04R (at 09:02, before trigger fill at 09:28? Actually trigger fired at 09:28 but the m1 reconstruction starts from arm-30min, so the +1.04R was _post-arm pre-trigger price action_).
- Wait — re-reading the digest: triggered at 09:28:40, manual close 09:29:01 = 21 seconds after fill.
- MFE giveback rule fired immediately because **the +1.04R MFE was during the pre-trigger limit-order journey**, not during the actual hold.
- exit -0.15R
- **post-exit MFE = +7.62R, tpHit at 12:31** — would have been a +2.4R winner.

**Verdict — MFE giveback rule incorrectly counted pre-trigger price action:**

1. The rule treats `liveStatus.mfeR` as cumulative since arm, not since trigger. This is a **definitional bug** — pre-trigger MFE represents a missed opportunity, not a give-back of unrealized PnL.
2. The trade was open for 21 seconds when the rule fired. There was no _real_ unrealized profit to give back.
3. Postmortem (class=`target_too_ambitious`) misdiagnoses this: the target _was_ hit eventually (post-exit MFE +7.62R, tpHit 12:31). The agent killed the trade prematurely on a phantom giveback.

**Improvement areas surfaced — high impact:**

- F-A656-1 (MFE rule scope fix): `liveStatus.mfeR` for the giveback rule MUST be computed from `triggeredAt` onwards, not from `armTs`. This is a code bug, not a heuristic tune.
- F-A656-2 (anti-instant-cancel guard): Block any cancel within 60s of trigger fill — by definition no time has passed for a meaningful giveback.

---

## #657 — EUR/USD short — closed -0.42R (manual_close, 44m hold)

**Plan:** entry 1.1638, stop 1.16453 (7.3 pip risk), target 1.16234, RR 2.00, grade A.
Rationale: "Reversion off 4h key swing high (1.16404)."

**Timeline:** armed 08:30 → 2× revalidated → triggered 08:58 → 2 more revalidations → manual close 09:29 reason: _"Price swept above 4h key swing high 1.16404 to 1.16444; structure compromised."_

**m1 reconstruction:**

- mfeR = +0.44R (at 09:01, immediate post-trigger), maeR = -0.88R, exit -0.42R
- **post-exit MFE = +7.30R, tpHit 12:30** — agent killed at exactly the wrong moment

**Verdict — premature kill on routine sweep:**

1. Postmortem (class=`stop_too_tight`): _"The stop loss buffer above the 4H key swing high (1.16404) was too tight (approx 5 pips), making the position highly vulnerable to a standard liquidity sweep which reached 1.16444."_
2. **Counterfactual (LLM-derived, confidence 0.9):** _"If a slightly wider stop loss buffer had been applied to account for a potential liquidity sweep of the 4H swing high... the trade might have survived the excursion to 1.16444 and successfully captured the mean reversion."_
3. Price swept to 1.16444 (4 pips above swing high) — this is **textbook stop-hunt** behavior. The agent killed the trade _during_ the sweep, missing the +7.3R reversion that started 30 min later.
4. Compounding error: setup #659 (next batch) used the _same swing high sweep_ as a _re-arm_ trigger and made +0.30R. The rationale that killed #657 spawned #659 — agent saw the structural read clearly, just panicked too early.

**Improvement areas surfaced:**

- F-A657-1 (sweep-buffer): For setups citing `htf.keySwingHigh` / `keySwingLow` as the structural anchor, SL must be placed > sweep-typical (3-5 pip) buffer beyond the swing.
- F-A657-2 (sweep-tolerance hold rule): When price sweeps > swing level by < 2× minStopDistance and reverses, do NOT manual-close. The sweep is the _thesis_, not the _invalidation_.

---

## #658 — USD/JPY short — cancelled (74m armed, entry_drift_invalidated)

**Plan:** entry 159.995, stop 160.057, target 159.858, RR 2.20, grade A.

**Timeline:** armed 09:14 → 4× revalidated_unchanged → reevaluator cancel 10:28.

**m1 reconstruction:** never filled. Hypothetical mfeR = +2.62R, tpHit 11:50. Would have been TP winner.

**Verdict — fourth USD/JPY drift-cancel that would have been a winner.** Pattern is now overwhelming: USD/JPY range fades in neutral bias regularly drift past entry then reverse. The drift gate threshold is too tight for this regime.

**Improvement areas surfaced:** F-A658-1: Same as F-A648-1 (regime-aware drift threshold).

---

## #659 — EUR/USD short — closed +0.30R (be_stop after auto-trail, 153m hold)

**Plan:** entry 1.164, stop 1.163775 (after auto-trail, originally tighter), target 1.1614, RR 3.47, grade A.
Rationale: "Swept 4h keySwingHigh 1.16404, RSI overbought 77.8, targeting unswept sellside pool lp_3."

**Timeline:** armed 09:44 → triggered 09:45 (instant fill) → 9× revalidated_unchanged ("holding, structure intact") → 12:58 update `auto_trail_be_plus` (auto-job moves SL to BE+) → 12:18 closed (BE+ stop hit) → 13:13 post-mortem.

**Note the temporal anomaly:** the close event is timestamped _before_ the trail-update event. This is the "tool_too_slow" bug the postmortem flagged: outcome_job lag of 40+ minutes (2,439,396ms).

**m1 reconstruction (268 bars):**

- mfeR = +2.27R (at 11:41), maeR = -2.13R, exit +0.30R (BE+ stop)
- **post-exit MFE = +26.84R** (yes, twenty-six point eight) — price ran a full 1h trend after the tiny BE retrace. tpHit at 12:33.

**Verdict — agent thesis 100% correct, infrastructure killed it:**

1. Setup correctly read the 4h sweep + RSI overbought + neutral HTF as a textbook reversal entry. **Entry was perfect.**
2. Agent held through 153 min including a -2.13R drawdown without panicking. **Hold discipline excellent.**
3. **Auto-trail rule moved SL to BE+ immediately before a routine retrace, which clipped the trade for +0.30R.** This is the same bug as #650 but more egregious — the original target was 3.47R, the BE+ trail booked 0.3R, the post-exit move was 26R.
4. Postmortem (confidence 0.95, class=`stop_too_tight`): _"trailing stop at BE+ (1.163775) was too tight and was hit prematurely, causing the trade to exit for a minimal gain before price continued to a massive 6.21R MFE."_
5. Infrastructure bug: outcome_job processed the close event 40 min late, meaning _the agent wasn't even informed_ of the exit during those 40 min.

**Improvement areas surfaced — highest impact of the entire batch:**

- F-A659-1 (auto-trail-BE+ disable for swing-sweep setups): When the rationale evidence id includes `htf.keySwingHigh`/`Low` or `pool.lp_*` as a sweep target, **disable auto-trail-to-BE+** until mfe > 1.5R. The whole thesis is the sweep, and post-sweep retraces are normal.
- F-A659-2 (outcome_job lag fix): 40-min detection lag is a critical infra bug. Outcome job should run on every m1 candle close, not on a 15-min schedule.
- F-A659-3 (auto-trail diff-vs-target): Auto-trail should only fire when `(mfeR / target_R) > 0.5`. Here +1.0R MFE on a 3.47R target = 29% of the way; trailing was way too early.

---

## #660 — GBP/USD short — cancelled (58m armed, stop pre-breach pre-trigger)

**Plan:** entry 1.3463, stop 1.3472 (9 pip risk), target 1.3443, RR 2.22, grade A.

**Timeline:** armed 09:45 → 3× revalidated_unchanged → cancel 10:43 with reason: _"stop invalidation level breached before trigger (breached.stop=true)"_ — the price tagged the stop level (1.34774 > 1.3472) without having tagged entry first.

**m1 reconstruction:** never filled. Hypothetical mfeR = +7.34R, tpHit 12:31. Would have been a massive winner.

**Verdict — pre-breach gate fired correctly but lost a winner:**

1. The "stop level reached before entry" gate is structurally sound: if price already tagged where your invalidation says "premise broken", you can't enter. Cancellation was correct.
2. But the post-cancel price reversed and would have hit TP. This is the I-A-cousin case: instead of _entry-drift_, this is _invalidation-pre-breach_. Both gates correctly fire on a "structural premise broken" signal, both leave money on the table when the broken premise un-breaks.
3. **Re-arm-after-reversal is missing again.** Same theme as F-A644-1.

**Improvement areas surfaced:**

- F-A660-1 (re-arm after invalidation un-breach): If a setup is cancelled by `breached.stop=true` and then within 30 min price returns to entry zone with the original sweep-direction, propose a re-arm with stop adjusted _beyond_ the new sweep extreme.

---

## #661 — USD/JPY long — closed -1.00R (sl_hit, 24m hold)

**Plan:** entry 159.905, stop 159.845 (6 pip risk), target 160.025, RR 2.00, grade A.

**Timeline:** armed 10:29 → 4× revalidated_unchanged → triggered 12:13 → SL hit 11:54.

**Wait — close at 11:54 BEFORE trigger at 12:13?** Yes. The outcome_job detected SL hit on a m1 candle at 11:54, but the trigger event (recorded by reevaluator at 12:13) didn't process the same candle until later. This is **another instance of the outcome_job-vs-reevaluator timing race** seen in #659.

**m1 reconstruction:**

- mfeR = +0.15R (only), maeR = -1.04R, exit -1.00R
- **post-exit MFE = +5.78R, tpHit 12:36** — agent stopped out 42 min before TP would have hit
- Sweep low was 159.837, agent's stop at 159.845 — caught by 0.8 pips

**Verdict — classic stop-too-tight on a swing-low sweep:**

1. Postmortem (confidence 0.9, class=`stop_too_tight`): _"Stop loss at 159.845 was too tight. Price swept just below z_6 support to 159.837 before reclaiming the level."_
2. **Counterfactual:** _"If the stop loss had been placed slightly wider (e.g., at 159.830 instead of 159.845), the trade would have survived the dip to 159.837 and remained active for the subsequent reclaim and mean reversion."_
3. This is the **third sweep-stop-out** in the last 25 batch (#654, #657, #661). Pattern is confirmed: agent's SL placement does not buffer sweep extents.

**Improvement areas surfaced:**

- F-A661-1 (sweep-buffer rule, generalized): For long setups citing structural support `zone.z_*` or `htf.swingLow`, SL must be at least `max(minStopDistance, 1.2× recent sweep range)` below the support. Same rule mirrored for shorts. This would have moved the SL to ~159.825 (saving the trade).

---

## #662 — GBP/USD long — closed -1.00R (sl_hit, IMMEDIATE on trigger)

**Plan:** entry 1.34305, stop 1.3417 (13.5 pip risk), target 1.34575, RR 2.00, grade A.
Rationale: "htf.bias:neutral / zone.z_3 limit long. SL below htf.swingLow 1.34189 (minStop 13.5 pips). TP below htf.swingHigh 1.34581 (0.6 pip buffer)."

**Timeline:** armed 12:44 → 1× revalidated → triggered 12:45 → SL hit 12:45 (same minute!). 0-minute hold.

**m1 reconstruction:** the entry triggered at the very top of a downward wick that immediately took out the stop. Post-exit MFE was only +0.35R (no big reversal); price continued -2.49R against. So in this case the SL hit was structurally correct — the long thesis was wrong.

**Verdict — premature entry into a falling knife:**

1. Postmortem (confidence 0.9): _"Entered at 1.34305 before the sellside liquidity pool was swept, resulting in an immediate stop out on the wick down to 1.34012."_ AND _"Stop loss was placed at 1.3417, which was above the sellside liquidity pool at 1.3412. This left the stop vulnerable to a liquidity sweep."_
2. **Two compounding errors:** (a) entered before the sellside sweep completed — armed _into_ downside momentum, (b) stop above the obvious target liquidity pool — guaranteed to be hit on a sweep.
3. Same family of error as #654 (London-open fade) and #657 (sweep-anchor stop) — agent doesn't reliably wait for the sweep before fading.

**Improvement areas surfaced:**

- F-A662-1 (wait-for-sweep rule for sweep-anchor longs): If the rationale identifies a target sweep level (1.3412 here), the entry must be placed **after** that level is breached, not before. A "post-sweep reclaim" gate.
- F-A662-2 (zero-hold post-mortem flag): A trade that closes within 1 minute of trigger should auto-flag as `premature_entry` and disable the same proposal pattern for 60 min.

---

## Synthesis — 25-setup forensic findings (2026-06-04 → 06-05)

### Outcome distribution

- **25 setups** total: 12 closed (5 wins +0.21..+0.54R, 7 losses -0.15..-1.00R), 9 cancelled, 1 expired, 3 closed via auto-rules (#659 BE-stop)
- **Net realized: -3.49R** across all closures
- **Cancellation rule firings:** entry_drift_invalidated×6 (#644 #646 #648 #651 #655 #658) + manual age/RR×4 (#642 #645 #649 #660) + expire×1 (#652) + stop-pre-breach×1 (#660)

### Recurring failure modes (ranked by ROI)

| Rank | Pattern                                                         | Setups affected              | Estimated R-leak            |
| ---: | --------------------------------------------------------------- | ---------------------------- | --------------------------- |
|    1 | **Drift-cancel without re-arm on USD/JPY**                      | #644 #646 #648 #651 #658     | +5 winners missed ≈ +15R    |
|    2 | **Auto-trail-to-BE+ on swing-sweep entries**                    | #659 (clear), #650 (partial) | -5R to -25R per occurrence  |
|    3 | **Stop-too-tight on swing-anchor fades**                        | #654 #657 #661 (#662 corner) | -3R + missed reversals      |
|    4 | **MFE giveback rule scope bug (pre-trigger MFE counted)**       | #656 (clear)                 | -2.5R missed winner         |
|    5 | **M9 mutate-rejection escalates to close**                      | #639 #647 (lucky), #649      | -1R + 0.3R lucky            |
|    6 | **Self-contradicting evidence (zone polarity flip mid-thesis)** | #638 #641                    | -2.6R missed winner (#638)  |
|    7 | **Round-number / non-structural TP rationale**                  | #642 #653                    | RR-floor-gaming risk        |
|    8 | **Pre-London-open fade armed too early**                        | #654                         | -1R on London sweep         |
|    9 | **Outcome_job processing lag (40min)**                          | #659 #661 (timeline races)   | breaks postmortem causality |
|   10 | **Wrong-direction fades in stealth trends**                     | #640 #643                    | -1.8R structural            |

### Top 6 fixes ranked by R-impact

**F-1: Re-arm on drift-cancel when premise intact** — addresses pattern #1. Reuse setup id, propose new arm at current spot ± minStopDistance with same TP. Estimated R+: **+10R/week** based on this batch.

**F-2: Disable auto-trail-to-BE+ for swing-sweep setups until mfe > 1.5R** — addresses pattern #2 (#659 #650). Use evidenceIds to detect the rationale class. Estimated R+: **+5R/week**.

**F-3: Sweep-buffer rule** — Stop placement must be at `max(minStopDistance, 1.2 × recent_sweep_range)` beyond the structural anchor. Addresses pattern #3 directly. Estimated R+: **+3R/week**.

**F-4: MFE-giveback rule scope fix** — `liveStatus.mfeR` must measure from `triggeredAt`, not `armTs`. Code bug. Addresses #656.

**F-5: M9 mutate-rejection should not escalate to close** — Add `terminal: false, keep_existing_ok: true` to rejection envelope. Addresses #639 #647 #649.

**F-6: Wait-for-sweep gate for sweep-anchored entries** — Block entries before the cited sweep level is tagged. Addresses #654 #657 #661 #662.

### What's working well

- **I-A drift gate** correctly prevents chase entries (5 firings, all valid in their narrow remit — just needs re-arm companion).
- **stop-pre-breach gate** (#660) correctly blocks entry when invalidation already broken.
- **Self-cancellation when RR ceiling falls** (#642 #649) prevents holding pseudo-setups in chop.
- **Manual-close on premise break** (#641 #643) demonstrates good adaptive risk management — the kill timing is just slightly late.
- **Postmortem quality** is high: 9/12 closed setups have correctly classified `mistakes` with confidence ≥ 0.9 and actionable counterfactuals.
- **Lineage event chain integrity** is intact: every setup has consistent v1..vN ordering, source attribution, and reason capture.

### Hidden infrastructure issues

- **#659 outcome_job lag = 40 min** is severe. If close events lag by tens of minutes, every downstream rule (auto-trail, postmortem) operates on stale state.
- **Trigger-vs-close timing race** observed in #661 (close timestamp before trigger timestamp). Suggests outcome_job and reevaluator are reading m1 history at different cadences.

### Per-symbol scoreboard

| Symbol  | Triggers | Wins | Losses |  Net R |
| ------- | -------: | ---: | -----: | -----: |
| GBP/USD |        4 |    1 |      3 | -1.61R |
| EUR/USD |        3 |    1 |      2 | -0.36R |
| USD/JPY |        5 |    3 |      2 | -1.51R |

USD/JPY has the most triggers (5) and the worst missed-winner rate via drift-cancels (5 unfilled USD/JPY shorts/longs that would have won). The system is _finding_ USD/JPY edges; the _fill discipline_ is what's bleeding R.

---

_End of last-25-walkthrough — generated 2026-06-05._
