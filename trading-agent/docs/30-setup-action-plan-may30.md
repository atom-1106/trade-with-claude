# 30-Setup Forensic Review — Final Action Plan (May 30, 2026)

> **Implementation status (2026-05-30):**
>
> - ✅ **Shipped:** I1, I2, I3, I4, I6, I7, I8, I9, I11 (telemetry), I12 (flag-gated), I15
> - ⏸ **Deferred:** I5 (news feed), I13 (MFE column on dashboard), I14 (auto-deepen cohort segment in dashboard) — non-agent-logic dashboard polish
> - Validation: full `tsc --noEmit` clean (0 errors); full vitest suite green (94/94 test files passing).
> - Behaviour gates added with safe env opt-outs:
>   - `GATE_DISABLE_DEAD_SESSION=true` reverts I6 (default-on dead session block)
>   - `GATE_REGIME_SOFTEN_HIGH_RR=true` enables I12 regime soften (off by default)
>   - `GATE_DISABLE_AUTO_TRAIL=true` reverts I2 auto_trail_be_plus

Derived from per-setup forensic walk of setups **#522 → #551** (May 28–29, 2026).
Window result: **+2.85R / 15 fills, 30 proposals, 47% no-fill rate, 1 organic TP_hit (#523)**.

This plan enumerates every issue surfaced, in priority order, with:

- **Class** — what kind of fix is needed: `code` / `config` / `prompt` / `data-feed` / `observability` / `investigation`
- **Failure mode** & **evidence** (setup IDs)
- **Impact** (R/30 setups expected, plus secondary effects)
- **Files** to touch
- **Contradictions / interactions** with existing functionality or other items
- **Acceptance criteria**

> **Reading order:** ship P0s top-to-bottom. Every later fix's R-claim depends on the
> earlier fixes being honest. Verify after each P0 with a 30-setup replay before moving on.

---

## Priority Index

| #            | ID     | Class              | Title                                                                                             | Est. R lift / 30                    |
| ------------ | ------ | ------------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **P0**       | I1     | code               | Gate `auto_deepened_entry` by striking distance                                                   | +5 to +8R (fewer no-fills)          |
| **P0**       | I2     | code               | Mandatory MFE-trail rule when `mfeR ≥ 1.5`                                                        | +2 to +4R (preserve runners)        |
| **P0**       | I3     | code               | `entry_wrong_side` invariant in proposer + replay                                                 | +1R (kills S548-class)              |
| **P0**       | I4     | code               | `sweep_before_entry` invariant                                                                    | +1R (kills S535-class)              |
| **Deferred** | ~~I5~~ | data-feed + config | ~~Wire real news events into `B4_CheckNewsCalendar`~~ — _**deferred (owner will pick up later)**_ | +2 to +3R (S522-class) when shipped |
| **P1**       | I6     | code               | Mirror B3 Friday-close gate at proposal time                                                      | −LLM cost, +0.5R (S551, S549)       |
| **P1**       | I7     | investigation      | Verify H3 staleness gate fires                                                                    | data trust + cleaner stats          |
| **P1**       | I8     | code + prompt      | Relax minRR floor on **update** ops when in profit                                                | +0.4R (S533-class)                  |
| **P1**       | I9     | code               | `zone_role_consistency` guard                                                                     | −LLM noise (S550-class)             |
| **P2**       | I10    | code               | Entry confirmation for fade/reversal setups                                                       | +0.3R (S545-class)                  |
| **P2**       | I11    | observability      | Flag `wasted_proposal_cycle < 60s`                                                                | telemetry only                      |
| **P2**       | I12    | prompt + config    | Soften regime hard-veto when `rrTarget ≥ 4`                                                       | +0–5R (S528-class, controversial)   |
| **P3**       | I13    | observability      | "MFE-capture-rate" dashboard column                                                               | drives I2 tuning                    |
| **P3**       | I14    | observability      | `auto_deepened_entry` outcome dashboard                                                           | drives I1 tuning                    |
| **P3**       | I15    | investigation      | Backtest I6 against last 90 days                                                                  | de-risks I6 ship                    |

**Cumulative expected lift (in-scope only, excl. deferred I5):** **+9 to +18R per 30 setups** (vs current +2.85R baseline). I5 (news feed) would add another +2 to +3R when shipped later.

---

## P0 — Ship First

### I1 — Gate `auto_deepened_entry` by striking distance — `code`

- **Failure mode:** Cosmetic RR round-up (e.g. 1.86 → 2.00) deepens the limit
  entry by ≤0.25 × ATR. When price has already begun the directional move, the
  deepened price never gets revisited and the trade goes unfilled while target
  is reached.
- **Evidence (8 instances):** S547 (+4.96R missed), S538 (+2.71R), S532
  (+3.13R), S529 (+0.55R), S527 (+1.18R), S544, S543, S542, S536. **Counter-evidence:**
  S523 same mechanism but filled fast and hit TP +2R (proves the mechanism is
  fine when fill latency is short).
- **Files:**
  - `trading-agent/src/worker/gateChain.ts` lines 459, 490 (kind tag + emit)
  - `trading-agent/src/worker/rrSupport.ts` line 435 (the deepening calc itself)
- **Change:**
  1. In `rrSupport.ts`, before applying the deepen, compute
     `distanceToEntryR = |currentSpot − newEntry| / R`.
  2. **Skip the deepen if `distanceToEntryR > 0.5`.** Keep the original RR
     value; let the proposal either pass minRR as-is or be rejected by the
     existing minRR gate (no behavioural regression — that path is exactly
     what would happen today if the deepen weren't available).
  3. Emit a `gateChain.skippedAdjustments` array entry with reason
     `entry_too_far_for_deepen` so we can count it on the dashboard.
- **Impact:** Of the 8 missed-fill instances, ~6 had `distanceToEntryR` already
  above 0.5 at proposal time. Eliminating those removes ~12R of unrealized
  opportunity from the rejection bucket. Conservative net: +5 to +8R / 30.
- **Contradictions:** Mildly contradicts the **existing minRR floor on creates**
  — the deepen exists because we want `rrTarget ≥ 2` reliably. After this
  change, more proposals will fail the minRR gate. That is **the correct
  outcome**: the deepen was hiding a quality problem (proposed entries too
  far), not solving it. Pair this with I12 (regime softening) to keep
  proposal yield up.
- **Acceptance:** Replay setups #522–#551 with the gate enabled; expect
  ≥5 of {S547, S538, S532, S529, S527, S544, S543, S542, S536} to either
  fill (no deepen needed → entry is closer to spot) or be cleanly rejected
  with reason `minRR_below_floor` (no fake fix).

---

### I2 — Mandatory MFE-trail rule when `mfeR ≥ 1.5` — `code`

- **Failure mode:** The agent has the M1_TightenOnly tool and uses it well
  _opportunistically_ (S526 +0.7R BE_stop) but **inconsistently**. There is
  no guaranteed rule, only judgment. Three setups show severe MFE → loss
  bleed in this 30-setup window alone.
- **Evidence:**
  - S541 EUR/USD short: MFE **+2.19R** → realized **−0.51R** (no trail event in lineage)
  - S549 GBP/USD long: MFE **+1.49R** → realized **+0.20R** (premature manual exit, no trail used)
  - S540 GBP/USD long: MFE **+9.0R** → realized **+5.15R** (57% capture, ~4R of upside given back)
- **Files:**
  - `trading-agent/src/worker/liveSetupStatus.ts` (live `mfeR` tracker — already exists per audit-fix-plan-may26 P0.2)
  - `trading-agent/src/agent/postmortem/outcomeJob.ts` or a new
    `trading-agent/src/worker/forcedTrail.ts` worker tick
  - `trading-agent/src/worker/agentSetupPersistence.ts` (lineage event kind)
- **Change:**
  1. In the live-status tick (per minute), if `setup.status='triggered'` and
     `mfeR ≥ 1.5` and `currentSlR_distance > 0.3R from entry on profit side`,
     emit a deterministic `M1_TightenOnly` patch: `SL → entry ± 0.3R` (BE+).
  2. Lineage event `kind: 'auto_trail_be_plus'`, separate from agent-driven
     updates so we can audit it.
  3. Floor only — never tightens further than the agent's own SL if the agent
     has already moved tighter.
- **Impact:** S541 would cap loss at +0.3R instead of −0.51R (+0.81R swing).
  S549 would still exit on agent's manual close but with locked +0.3R floor
  (~+0.1R swing). S540 would not be affected (agent already did better).
  Forward-looking value is larger because today's _unobserved_ MFE-bleed
  trades aren't in PMs (they're hidden by missing self-criticism).
  Conservative: +2 to +4R / 30.
- **Contradictions:**
  - **Interacts with audit-fix-plan-may26 P0.2 (frozen R denominator)**: this
    rule must use the _frozen_ `entry_risk_distance`, not the live SL.
    Confirm P0.2 is shipped before I2 (it is, per memory).
  - **Does not contradict** R4 (good discretionary trailing observed in S526) —
    rule is a _floor_, agent can still tighten further by judgment.
  - **Could trigger on S523 (TP_hit +2R)** — at MFE 1.5R the auto-trail would
    set SL to entry+0.3R, then TP hits at +2R as before. No regression.
- **Acceptance:** Replay S541, S549; both must show an `auto_trail_be_plus`
  lineage event and final realized R ≥ 0.

---

### I3 — `entry_wrong_side` invariant — `code`

- **Failure mode:** Proposer occasionally publishes a setup whose entry price
  is on the **wrong side of spot** for the trade direction. E.g. short with
  `entry < currentSpot` (would only fill if price moves further _up_, which
  contradicts the short thesis).
- **Evidence:** S548 EUR/USD short with entry below spot. Adverse approach
  +2.29R before cancel. PM: `wrong_direction`.
- **Files:**
  - `trading-agent/src/tools/setup/proposeMutate.ts` (proposer validator)
  - `trading-agent/src/worker/gateChain.ts` (replay path; mirror the check
    so existing replayGateChain CLI catches historical violations)
- **Change:** Hard-reject any proposal where:
  - `direction='short'` and `entry < currentSpot − tolerance` (tolerance = `0.05 × R`)
  - `direction='long'` and `entry > currentSpot + tolerance`
    Emit `gate=entry_wrong_side`, fail-closed.
- **Impact:** ~+1R / 30 (one S548-class slip per ~30 cycles).
- **Contradictions:** None expected. There is no legitimate workflow that
  benefits from publishing entries on the wrong side of spot. Confirm tolerance
  is small enough to allow at-the-money breakouts (`entry ≈ spot`).
- **Acceptance:** `replayGateChain` over S548 emits `entry_wrong_side` failure;
  no false positives across S522–S551.

---

### I4 — `sweep_before_entry` invariant — `code`

- **Failure mode:** Agent writes rationale citing `sweep of lp_X` or
  `reclaim of z_X` while the geometry places entry on the side that would
  trigger _before_ the sweep occurs. The thesis is right; the order placement
  contradicts it.
- **Evidence:** S535 GBP/USD long "lp_1 sellside sweep reclaim" with entry
  ABOVE the lp_1 level — would fill before the sweep ever happens. SL_hit −1R.
- **Files:**
  - `trading-agent/src/tools/setup/proposeMutate.ts` post-validator, OR
  - A new contract-level lint in `trading-agent/src/agent/contracts/`
- **Change:** When rationale contains `/sweep|reclaim/` plus a context-key
  reference (`lp_\d+|z_\d+`), look up that key's level from the proposal's
  context payload. Verify:
  - long + "sweep of lp_X (sellside)": `entry ≤ lp_X.level − tolerance`
  - short + "sweep of lp_X (buyside)": `entry ≥ lp_X.level + tolerance`
    Else reject with `gate=premise_geometry_mismatch`.
- **Impact:** ~+1R / 30 (S535-class).
- **Contradictions:** Possible false positive if rationale legitimately says
  _"anticipating sweep, fading early"_ — that is a different premise. Mitigate
  with positive-keyword whitelist (`anticipating`, `front-running`, `before
sweep`) that bypasses the check. Log bypass for review.
- **Acceptance:** S535 fails the gate; S523 (also a fade thesis) passes.

---

### I5 — Wire real news events into `B4_CheckNewsCalendar` — `data-feed` + `config` — **DEFERRED**

> ⏸ **Status: Deferred.** Owner will tackle the news-feed wiring in a later cycle.
> Keep this section as the spec so it can be picked up directly when work resumes.
> Until then, the existing `B4_CheckNewsCalendar` gate remains a silent no-op in production
> (receives `[]`). Setups that get hit by news spikes (S522-class) will continue to occur;
> they are not addressed by any other item in this plan, so this gap is **acknowledged risk**
> until I5 ships.

- **Failure mode:** Tool **already exists** at
  [trading-agent/src/tools/circuit-breakers/index.ts](trading-agent/src/tools/circuit-breakers/index.ts#L433)
  and is invoked at preflight (`step02-preflight.ts` line 117). It receives
  `config.newsEvents ?? []` — i.e. an **empty array** if no upstream feeder
  populates it. The gate is therefore a silent no-op in production.
- **Evidence:** S522 EUR/USD short SL_hit −1R on the SAME candle as trigger
  (14:15:00 UTC). PM raised `news_event_not_surfaced` and `missing_news_tool`
  (PM is wrong about "missing" — it's wired but unfed).
- **Files:**
  - `trading-agent/src/ingest/` — add a news-events ingester (FF-Calendar XML
    or ForexFactory weekly JSON)
  - `trading-agent/src/workflow/orchestrator.ts` (or wherever `WorkflowConfig`
    is built) — populate `newsEvents` from the cache
  - `trading-agent/.env.example` — add feed URL/api-key vars
- **Change:**
  1. Add a small ingester that pulls weekly events to a local JSON cache.
  2. Read cache when constructing `WorkflowConfig.newsEvents`.
  3. Already-existing `B4_CheckNewsCalendar` will then actually gate.
  4. Recommended thresholds in the existing tool (verify, do not duplicate):
     block proposal if **high-impact event within ±15 min** for either trade
     currency.
- **Impact:** S522 alone was −1R that would have flipped to +2.31R captured
  if the order had been cancelled before 14:15. Estimated **+2 to +3R / 30**;
  larger if news-driven outliers occur more often than this window suggests.
- **Contradictions:** None — pure activation of an existing dormant gate.
  Watch out for **double-blocking** with B3 (session filter) on Fridays
  near NFP — prefer the more conservative gate, do not stack.
- **Acceptance:** `WorkflowConfig.newsEvents.length > 0` in production logs;
  replay of S522 with the wired feed shows the proposal cancelled at
  14:15 ± 15 min.

---

## P1 — Medium impact, ship after P0 stabilises

### I6 — Mirror B3 Friday-close gate at proposal time — `code`

- **Failure mode:** B3 currently fires on **trade management** (close/cancel)
  but the **proposer** has no equivalent check, so setups get armed in dead
  Friday sessions and immediately self-cancel a few ticks later.
- **Evidence:**
  - S551 USD/JPY short −0.51R: agent self-closed citing Friday B3 — but the
    proposer should never have armed it on Friday.
  - S549 GBP/USD long: similar Friday timing.
  - S531 GBP/USD long: cancelled 18 sec after proposal citing
    _"Session is closed"_ — proposer didn't check session.
- **Files:**
  - `trading-agent/src/tools/circuit-breakers/index.ts` lines 324, 341
    (the `isWeekendClose` and Friday-2pm guards already exist)
  - `trading-agent/src/tools/setup/proposeMutate.ts` — call the same
    function as a hard-reject before publishing
- **Change:** Reuse `B3_CheckSessionFilter` (don't duplicate) inside
  `proposeMutate`; if it returns `dead` or `weekendClose`, reject with
  `gate=B3_session_dead_at_proposal`.
- **Impact:** Mostly cost reduction (LLM tokens for proposals that get
  cancelled within a minute) + ~+0.5R from S551-class avoidance.
- **Contradictions:** **Could mask discretionary Friday morning setups.**
  Mitigate by only blocking after Friday 14:00 EST (matches existing
  weekend-gap rule, not the entire Friday session).
- **Acceptance:** S531, S551, S549 all reject at proposal in replay.

### I7 — Verify H3 staleness gate fires — `investigation`

- **Failure mode:** Suspicion only. S539 USD/JPY short went unfilled for
  **4h30m** with `nearestApproachR` exceeding the documented threshold but
  was never auto-cancelled by H3.
- **Files:** `trading-agent/src/worker/` — find H3 staleness handler (per
  audit-fix-plan-may26 H3 was added).
- **Change:** Replay-test S539 against current main; if H3 doesn't fire,
  diagnose (off-by-one on duration? stale-by-spot vs stale-by-time?).
- **Impact:** Data trust + cleaner cancellation reasons. Indirect R lift only.
- **Contradictions:** None.
- **Acceptance:** S539 reproduces a `gate=H3_staleness` cancel in replay,
  OR a documented bug ticket explains why it's intentionally not firing.

### I8 — Relax minRR floor on **update** operations when in profit — `code` + `prompt`

- **Failure mode:** Current minRR floor applies to both **create** and
  **update** operations. On expiry-extension updates for already-running
  trades, the floor forces the agent to inflate TP to an unrealistic level
  just to keep the order alive. This caused a real loss.
- **Evidence:** S533 GBP/USD long −0.40R. PM has dual finding:
  - `target_too_ambitious` (the inflated TP)
  - `rule_too_strict` (PROMPT issue) — _"RR floor on updates forced the
    agent to artificially inflate the take profit just to extend expiry."_
- **Files:**
  - `trading-agent/src/worker/gateChain.ts` (the minRR check around line 459)
  - `trading-agent/src/agent/prompts/` (the prompt that mentions the floor)
- **Change:**
  - In `gateChain.ts`, when `op === 'update' && trade.status === 'triggered'
&& trade.mfeR >= 0.5`, allow expiry-only patches with **no** RR floor
    (TP unchanged) and any TP shrinks (toward current price).
  - Update prompt to state: _"On update ops for in-profit trades, you may
    keep the original TP and only shift expiry."_
- **Impact:** ~+0.4R / 30 (S533 directly).
- **Contradictions:**
  - **Interacts with I1**: I1 stops cosmetic deepening on creates; I8 stops
    cosmetic stretching on updates. Together they tame the "fight against
    the floor" pattern. No contradiction — both relax cosmetic-only RR
    inflation.
  - Does NOT relax the floor on **fresh** creates (those still need quality
    filtering).
- **Acceptance:** S533 replay: agent allowed to extend expiry without
  TP modification; final outcome managed dynamically (PM CF projection).

### I9 — `zone_role_consistency` guard — `code`

- **Failure mode:** Agent occasionally references a zone with the wrong role
  (e.g. calls `z_5` "resistance" when context payload classifies it as support).
  Agent self-corrects on next tick but consumes an LLM cycle.
- **Evidence:** S550 USD/JPY short — initial rationale called z_5 a resistance,
  next tick agent recognised it was support and cancelled.
- **Files:** `trading-agent/src/tools/setup/proposeMutate.ts` post-validator.
- **Change:** Parse rationale for `z_\d+` references with role qualifier
  (`resistance|support`); compare against context's zone classification;
  hard-reject on mismatch with `gate=zone_role_mismatch`.
- **Impact:** LLM cost reduction; ~0R direct (S550 cost was 0R).
- **Contradictions:** None — purely catches typos/hallucinations.
- **Acceptance:** S550 rejects at proposal; no false positives over S522–S551.

---

## P2 — Lower frequency / smaller magnitude

### I10 — Entry confirmation for fade/reversal setups — `code`

- **Failure mode:** Fade/reversal setups can trigger and reverse within the
  same minute candle.
- **Evidence:** S545 USD/JPY short −0.32R: triggered, then cancelled
  **26 seconds later** in the same candle. No price-action confirmation.
- **Files:** `trading-agent/src/worker/agentSetupPersistence.ts` (trigger
  detection), or a new pre-trigger gate.
- **Change:** For setups whose rationale contains `/fade|reversal|reclaim/`,
  require a 1-bar **close** beyond the entry on the trade side before
  marking `triggered`. Until then, keep `armed` and re-evaluate.
- **Impact:** ~+0.3R / 30. Trade-off: misses a few fast successful fades.
- **Contradictions:**
  - **Conflicts with S523** (a fade thesis that worked because of fast fill
    and instant reversal). Confirmation-required would have delayed S523's
    fill by ~15 min and possibly missed +2R. **Mitigate** by making this
    setting opt-in per pair / regime, or by accepting a 1-min CLOSE that's
    already past entry by ≥0.2R (which S523 satisfied — its 14:14 candle
    closed at 159.334 = TP, well past entry 159.475).
- **Acceptance:** S545 doesn't trigger; S523 still triggers (regression test).

### I11 — Flag `wasted_proposal_cycle < 60s` — `observability`

- **Failure mode:** Same agent that proposes a setup cancels it < 60 seconds
  later, indicating the proposer lacked context the canceller had.
- **Evidence:** S531 (18 seconds alive).
- **Files:** `trading-agent/src/critic/triage/` — add a derived field to
  the postmortem batch.
- **Change:** Compute `proposalLifespanMs = cancel_ts − create_ts`; if
  status=cancelled and lifespan < 60_000, tag `wasted_proposal_cycle` in PM
  metadata. Surface count in dashboard.
- **Impact:** Observability only; feeds prompt iteration.
- **Contradictions:** None.
- **Acceptance:** S531 tagged in next critic run.

### I12 — Soften regime hard-veto when `rrTarget ≥ 4` — `prompt` + `config` ⚠

- **Failure mode:** Premium-range = sell-only and discount-range = buy-only
  rules are hard vetoes. They occasionally veto asymmetric high-RR contra-trend
  setups.
- **Evidence:** S528 USD/JPY long with `rrTarget=5.37` and a 0.7-pip stop.
  Cancelled by `regime=sell_only`. Price then ran +5.01R toward target.
  Single instance; not enough to overhaul regime logic on its own.
- **Files:**
  - `trading-agent/src/agent/prompts/` (regime-bias instructions)
  - `trading-agent/src/tools/setup/proposeMutate.ts` (if regime is enforced
    in code, not just prompt)
- **Change:** When `rrTarget ≥ 4` AND original-R is small (≤ 1× ATR/3),
  **soften** the regime veto to a confidence penalty
  (`confidence × 0.5`) instead of a hard reject.
  **Require explicit acknowledgement** in rationale:
  _"contra-regime: accepting because rr=X.XX, R=Y pips."_
- **Impact:** Highly variable. If S528 was a one-off, gain ≈ 0R. If contra-trend
  high-RR setups are systematically vetoed, gain could be +5R / 30. Need backlog
  data first → tag as **controversial**, ship behind a feature flag.
- **Contradictions:** ⚠️ **Directly contradicts** the existing regime-bias
  philosophy. This is the most contentious item. Pair with I15 (90-day
  backtest) before enabling.
- **Acceptance:** Feature-flagged; off by default; backtest dataset attached
  before flipping on.

---

## P3 — Observability & validation

### I13 — "MFE-capture-rate" dashboard column — `observability`

- **Failure mode:** No continuous feedback loop on "how much of MFE did the
  agent capture?"
- **Files:** `trading-agent/src/dashboard/` + `trading-agent/src/critic/triage/`
- **Change:** Per closed setup, compute `captureRate = realizedR / max(mfeR, 0.01)`
  (handle losses as 0). Show in setup table and as 30-setup rolling average.
- **Impact:** Drives I2 tuning (the 1.5R threshold can be data-driven once
  this exists).
- **Contradictions:** None.
- **Acceptance:** Column visible in dashboard; current 30-setup average
  reflects observed ~30–60% range.

### I14 — `auto_deepened_entry` outcome dashboard — `observability`

- **Failure mode:** No visibility into how often the deepen helps vs hurts.
- **Files:** `trading-agent/src/dashboard/`
- **Change:** Cohort split: `auto_deepened` vs `natural` entries; columns
  for fill rate, average realized R, average missed R on no-fills.
- **Impact:** Drives I1 tuning.
- **Contradictions:** None.
- **Acceptance:** Dashboard segment shipped.

### I15 — Backtest I6 (and I12) against last 90 days — `investigation`

- **Failure mode:** R-claims for I6 and I12 are estimated from a 30-setup
  window. Backtest against 90 days before flipping flags.
- **Files:** `trading-agent/scripts/replayGateChain.ts` (extend to mass mode)
- **Change:** Bulk replay all setups since Mar 1 with each gate set
  on/off; compare net R + cancel-rate.
- **Impact:** De-risks I6 and especially I12.
- **Contradictions:** None.
- **Acceptance:** Backtest report attached to PR before merge.

---

## Cross-Cutting Concerns

### C1 — Dependency on audit-fix-plan-may26 P0.2 (frozen R denominator)

I2 (forced trail), I13 (capture-rate), and any future R-aggregation depend
on a **frozen entry_risk_distance**. Per memory, P0.2 is shipped — verify
once via:

```sql
SELECT count(*) FROM setups WHERE status IN ('triggered','closed') AND entry_risk_distance IS NULL;
```

Must return 0.

### C2 — Agent self-criticism is reliable signal

PM `mistake.class` + `prompt_issue.class` enums called out almost every
issue in this plan. **Treat them as a queue.** Recommendation: add a
weekly job that aggregates PM-flagged classes into a leaderboard and
auto-files this kind of plan.

### C3 — Cancellation rate (47%) is the headline metric

Half of all proposals never fill. Two root causes:

- **Entry too deep** (I1 + I12) — addressable
- **Aggressive cancellation** (B3, H3, regime) — partially desirable, partially
  over-trigger (I7)

Target post-fix: **cancellation rate ≤ 30%**, fill-quality unchanged or better.

### C4 — There is one (1) clean TP_hit in 30 setups

S523. Study it as the template:

- Filled within 27 minutes of proposal
- `auto_deepened_entry` worked because price was within striking distance
- Held only 4 minutes
- No updates needed
  The closer real production looks to S523, the better. I1 specifically targets
  _not breaking_ the S523 pattern while killing the S547-class lookalikes.

---

## Action Item Checklist (what to actually do)

- [ ] **I1** Implement striking-distance gate in `rrSupport.ts`; backfill replay
- [ ] **I2** Implement `auto_trail_be_plus` worker tick + lineage event
- [ ] **I3** Add `entry_wrong_side` invariant in proposeMutate + gateChain
- [ ] **I4** Add `sweep_before_entry` invariant with rationale parser
- [ ] ~~**I5** Wire news ingester → `WorkflowConfig.newsEvents`~~ — **DEFERRED** (owner will take this up later; tracked separately)
- [ ] **I6** Call `B3_CheckSessionFilter` from `proposeMutate`
- [ ] **I7** Replay S539 to verify H3 staleness fires
- [ ] **I8** Relax minRR floor in `gateChain.ts` for in-profit updates + prompt update
- [ ] **I9** Add `zone_role_consistency` validator
- [ ] **I10** Add fade-confirmation gate (with whitelist for fast TPs)
- [ ] **I11** Add `wasted_proposal_cycle` PM tag
- [ ] **I12** ⚠ Feature-flagged regime softening (after I15 backtest)
- [ ] **I13** MFE-capture-rate dashboard column
- [ ] **I14** auto_deepened_entry cohort dashboard
- [ ] **I15** Bulk replay backtest infrastructure for I6 + I12

---

## Sources

All evidence comes from `tmp-summaries.jsonl` (30 setups #522–#551) plus the
per-setup detail blocks generated via [scripts/view-setup.cjs](trading-agent/scripts/view-setup.cjs).
Postmortem mistake/prompt-issue/tool-gap class names come from the
`setup_postmortems` table and were preserved verbatim.

---

# 📖 Plain-Language Walkthrough — Each Issue Explained with Live Examples

This section walks through every issue in **simple terms**, using a real setup
from the May 28–29 window as the worked example. Each entry covers:
**What happened → Why it broke → How to fix → What it costs us today**.

> **Notation:** "1R" = the trader's risk distance from entry to stop loss. A
> trade that gains 1R = a win equal to its risk; −1R = a full stop-out.
> "MFE" = Maximum Favourable Excursion (the best unrealized profit during the
> trade). "MAE" = Maximum Adverse Excursion (worst unrealized loss).

---

## I1 — Cosmetic Entry Deepening (Highest-Cost Issue)

### What happened (live example: S547 GBP/USD long, May 29)

The agent computed a long setup at GBP/USD with:

- Proposed entry: 1.34xxx
- Stop loss: a small distance below
- Take profit: a known liquidity pool
- Resulting reward-to-risk (RR) = **1.86**

The system has a rule: minimum RR must be ≥ 2.0. So the **gate chain** auto-deepened
the entry by ~3 pips (within 0.25 × ATR), pushing the entry further away
from current price. New RR = **2.00**. Setup published.

Then GBP/USD ran straight up to the take-profit zone over the next 2 hours —
**+4.96R of unrealized profit if the order had filled.** But the deepened
entry was now too far below current price, so the limit was never touched.
Order expired unfilled.

### Why it broke

The system optimised a **cosmetic number** (RR = 2.0 is prettier than 1.86) at
the cost of **probability of fill**. When price has already begun moving, you
don't get a second pullback to the deeper price.

### Pattern frequency

Eight separate setups in this 30-setup window: S547, S538, S532, S529, S527,
S544, S543, S542, S536. Total opportunity lost: **~12R**.

### Why it's NOT always wrong (S523 counterexample)

S523 USD/JPY short was also auto-deepened (1.86 → 2.0) — and it filled within
27 minutes and hit the +2R take-profit. So the mechanism is fine **when fill
latency is short**.

### How to fix

Add one check before applying the deepen in [trading-agent/src/worker/rrSupport.ts](trading-agent/src/worker/rrSupport.ts):

```
distanceToEntryR = |currentSpot − newEntry| / R
if distanceToEntryR > 0.5:
    skip the deepen, leave RR as-is, let the existing minRR gate decide
```

In English: "If the deepened entry is already more than half-an-R away
from where price is right now, don't deepen — the order will sit there
unfilled while price runs."

### Impact today

Direct R lost in the 30-setup window: **~12R** of opportunity that the agent
correctly identified directionally but couldn't capture because the entry was
pushed too deep.

---

## I2 — MFE Not Banked (Winners Bleeding Back to Losses)

### What happened (live example: S541 EUR/USD short, May 29)

The agent went short EUR/USD. Trade went immediately in its favour. At one
point unrealized profit reached **+2.19R** — more than double the risk. Then
price reversed. The agent did not move the stop loss. The original stop got
hit. Final result: **−0.51R loss.**

So the agent went from "+2.19R win in hand" to "0.51R loss" — a **2.7R round-trip
giveback** on a trade that, by all rights, should have locked in at least a
small win.

### Why it broke

The agent has a tightening tool (`M1_TightenOnly`). It uses the tool well _when
it remembers to_ — see S526 (a +0.7R BE_stop where the agent trailed three
times). But there is **no mandatory rule**. If the agent gets distracted by
other workflow steps, MFE bleeds away.

### Pattern frequency

Three separate cases in 30 setups:

- S541: +2.19R MFE → −0.51R realized (2.7R giveback)
- S549: +1.49R MFE → +0.20R realized (1.3R giveback)
- S540: +9.0R MFE → +5.15R realized (4R giveback) — this is the BEST trade of
  the period, and it still gave back nearly half its MFE

### How to fix

A deterministic background tick: every minute, for every triggered setup,
check `mfeR`. If `mfeR ≥ 1.5` AND the current stop is still more than 0.3R
away from entry on the profit side, **automatically** move the stop to
"break-even plus 0.3R."

The agent can still trail tighter by judgment. The rule is a **floor**, not a
ceiling.

### Impact today

S541 alone: **+0.81R swing** (−0.51R → +0.30R floor).
S540 not affected (agent already did better).
Forward-looking, this is the single highest-value fix because today's
_hidden_ MFE-bleed trades aren't even in postmortems — they show as small
losses without the system knowing they were once winners.

---

## I3 — Entry on the Wrong Side of Spot

### What happened (live example: S548 EUR/USD short, May 29)

The agent proposed a **short** EUR/USD with the entry price set **below**
current spot. Read that twice: a short order's entry must be at or above
current price (the market falls into a short fill, or you sell at a higher
price). This entry was placed **below** spot — meaning the market would have
to first rally and then fall to hit it. Adverse approach reached **+2.29R**
against the proposed direction before the agent self-cancelled.

### Why it broke

LLM hallucination. Geometry self-consistency was never verified by code.

### How to fix

Hard-reject any proposal where:

- direction = short and entry < (spot − tolerance)
- direction = long and entry > (spot + tolerance)

Add this in both [trading-agent/src/tools/setup/proposeMutate.ts](trading-agent/src/tools/setup/proposeMutate.ts)
and [trading-agent/src/worker/gateChain.ts](trading-agent/src/worker/gateChain.ts) (so the
existing replay tool catches historical violations).

### Impact today

Wasted LLM tokens + risk that the order _could have_ triggered if price had
made a deep enough excursion. Estimated **~+1R per 30 setups** prevented.

---

## I4 — Premise vs Geometry Contradiction

### What happened (live example: S535 GBP/USD long, May 29)

The agent's rationale said: _"Long after lp_1 (sellside liquidity pool) sweep
reclaim."_ In plain English: _"Wait for price to dip below lp_1, then buy when
it bounces back up."_

But the entry price was set **above** lp_1. Meaning the order would fill on
the way **down** — _before_ the sweep ever happens. The premise required a
move that the order placement made impossible to wait for. Result: filled too
early, then SL hit at **−1R**.

### Why it broke

The English text and the numbers were not cross-checked.

### How to fix

When the rationale text contains keywords like `sweep`, `reclaim`, or
`reversal at lp_X / z_X`, look up that level from the proposal context and
require:

- Long + "sweep of lp_X (sellside)" → entry must be ≤ lp_X − tolerance (so
  price has to wick _below_ the level, then come back up to fill you)
- Short + "sweep of lp_X (buyside)" → entry must be ≥ lp_X + tolerance

Add a whitelist for legitimate "anticipating sweep, fading early" theses.

### Impact today

S535 was a clean −1R loss. ~**+1R per 30 setups** prevented.

---

## I5 — News Calendar Tool Wired but Empty — **DEFERRED**

> ⏸ **Owner has chosen to defer this work.** The walkthrough below stays for reference
> so it can be picked up later. **Acknowledged risk:** S522-class same-candle stop-outs
> on macro releases will continue to occur until this lands.

### What happened (live example: S522 EUR/USD short, May 28)

EUR/USD short triggered at 14:40:31. Stop loss hit at the **14:15:00** candle —
i.e. the **same minute the order filled**. MFE never reached positive. MAE
−1.13R.

The 14:15 candle was a known macro release (likely US data — 8:15am ET is a
typical release window). Price spiked through the stop level and then
immediately reversed.

### Why it broke

The system **already has** `B4_CheckNewsCalendar` at [trading-agent/src/tools/circuit-breakers/index.ts](trading-agent/src/tools/circuit-breakers/index.ts) (around line 470). It's
even called at preflight in [trading-agent/src/workflow/steps/step02-preflight.ts](trading-agent/src/workflow/steps/step02-preflight.ts) line 117.

But it receives `config.newsEvents ?? []` — and **nothing in the system
populates that array**. The gate runs every cycle, sees zero events, and lets
every proposal through. It's been a silent no-op the entire time.

The postmortem caught the bug correctly but mis-described it as a
"missing tool." It's not missing. It's **starving**.

### How to fix

Two-part fix, no new code logic needed:

1. Add a small ingester (Forex Factory weekly XML or any free economic
   calendar feed) that writes upcoming events to a local JSON cache. Refresh
   weekly + on demand.
2. Wherever `WorkflowConfig` is built, populate `newsEvents` from that cache.
3. Existing `B4_CheckNewsCalendar` will then actually work — it already
   knows how to block proposals within ±15 min of high-impact events.

### Impact today

S522 alone: **−1R that would have been avoided entirely** (and probably
flipped to +2.31R since MFE was 2.31R after the spike). Estimated
**+2 to +3R per 30 setups** plus protection against future blow-up trades.

---

## I6 — Friday Session Closure Not Gated at Proposal

### What happened (live example: S531 GBP/USD long, May 28)

23:41:17 — agent proposes GBP/USD long.
23:41:35 — **same agent** cancels it 18 seconds later, citing
_"Session is closed, trend is exhausting, TP relies on swept lp_5 pool to meet MIN_RR."_

The agent that cancelled clearly knew about the dead session. The agent that
proposed didn't. Same model, same context, two different conclusions in 18
seconds.

### Why it broke

`B3_CheckSessionFilter` runs in trade-management contexts (close, cancel,
ratchet) but is not invoked from `proposeMutate`. So the proposer is blind to
session state.

### How to fix

Call the existing `B3_CheckSessionFilter` from inside `proposeMutate` and
hard-reject if it returns `dead` or `weekendClose`. **No new logic** —
just reuse the function.

### Impact today

Mostly LLM cost reduction (proposals burning tokens to be cancelled by the
same model 18 seconds later). Plus ~**+0.5R per 30 setups** from S551-class
Friday-armed setups that lose money in dead liquidity.

---

## I7 — H3 Staleness Gate May Not Be Firing

### What happened (live example: S539 USD/JPY short, May 29)

Setup armed. **4 hours 30 minutes** went by with the limit order untriggered.
Price drifted neither toward entry nor toward target. Eventually cancelled by
some other mechanism.

The H3 staleness gate (added per the May 26 audit fix) was supposed to
auto-cancel orders that had aged out of relevance. Either it didn't fire, or
it fired with wrong threshold.

### Why it might have broken

This is **suspected**, not confirmed. Could be:

- Threshold in minutes instead of milliseconds (off by 60×)
- "Stale" defined by spot-distance not by time
- Gate registered but never wired into the worker tick

### How to fix

1. Replay S539 against current `main`. Either H3 fires correctly (and
   something else delayed the cancel), or it doesn't (and we need to debug).
2. If buggy, fix the threshold/wiring.
3. Add a unit test: setup armed > 2 hours with `nearestApproachR > 1.0`
   → must produce H3 cancel.

### Impact today

Pure data-trust + cleaner cancellation reasons in the audit log. No direct R
lift, but allows other gates to be reasoned about correctly.

---

## I8 — minRR Floor Forces Bad TP Stretches on Updates (Prompt Issue)

### What happened (live example: S533 GBP/USD long, May 29)

The agent had a long GBP/USD trade in modest profit. Expiry was about to
lapse (the trade-management lifecycle has expiry windows). The agent wanted
to extend the expiry to keep the trade alive.

**But** the gate-chain enforces a minimum RR floor on **every** update
operation, not just creates. To extend the expiry, the agent had to also
modify the take-profit. To pass the minRR floor, the agent had to set TP to
an unrealistic level — a level it explicitly knew was too far away.

Postmortem flagged TWO findings:

- `mistake.class = target_too_ambitious` (the inflated TP)
- `prompt_issue.class = rule_too_strict` (the system rule that **forced** it)

Quote from the PM: _"An RR floor constraint on updates forced the agent to
artificially inflate the take profit target just to extend the trade's
expiry time."_

The TP-stretch made the trade physically harder to win, then price reversed
and the trade lost **−0.40R**.

### Why it broke

Treating create-time and update-time identically. Creating a fresh setup with
RR < 2 is a quality issue. Extending an already-running trade's expiry has
nothing to do with whether RR ≥ 2.

### How to fix

In [trading-agent/src/worker/gateChain.ts](trading-agent/src/worker/gateChain.ts),
when `op === 'update' && trade.status === 'triggered' && trade.mfeR >= 0.5`:

- Allow expiry-only patches (no TP change) regardless of RR
- Allow TP shrinks (toward current price) regardless of RR
- Keep the floor on TP **stretches** (those are the bad ones)

Update the prompt to tell the agent it can keep the original TP and just
shift expiry on in-profit trades.

### Impact today

S533 directly: **+0.4R**. More importantly, removes a system pressure that
was making the agent commit known-bad actions to satisfy a system rule.

---

## I9 — Zone Role Mismatch (Resistance/Support Confusion)

### What happened (live example: S550 USD/JPY short, May 29)

Agent proposed: _"Short at z_5 resistance."_

Context payload classified `z_5` as **support**. The agent had used the wrong
role label. Next tick the agent self-corrected and cancelled.

### Why it broke

LLM hallucination on a parseable fact. The agent referenced a context object
but mis-stated its property.

### How to fix

A small validator: parse the rationale for `z_\d+` references with role
qualifiers (`resistance` / `support`). Compare against the context's zone
classification. Hard-reject on mismatch.

### Impact today

S550 cost 0R (caught itself next tick). Pure LLM-token waste. Worth fixing
because it's deterministic (cheap to detect) and prevents one whole class of
hallucination from polluting the lineage table.

---

## I10 — Fade Setups Triggering and Reversing in the Same Candle

### What happened (live example: S545 USD/JPY short, May 29)

A fade-setup (selling premium) triggered. Then **26 seconds later in the same
1-minute candle**, the agent cancelled it. Price had reversed against the
short within seconds. Net result: locked in **−0.32R** on noise.

### Why it broke

The `triggered` event fires the moment price touches the entry level. For
fast-reversing fade theses, the entry tag is hit on a noise spike, not a
genuine move. By the time anything else can react, price has already
reversed.

### How to fix

For setups whose rationale matches keywords like `fade`, `reversal`, or
`reclaim`, require a **1-bar close** beyond entry on the trade side before
marking `triggered`. Until then, keep the order `armed` (limit still active)
and re-evaluate next bar.

### Caveat (the contradiction with S523)

S523 USD/JPY short was also a fade thesis. It triggered fast, hit TP fast,
+2R win. Confirmation-required would have **delayed S523's fill by 15
minutes** and possibly missed the +2R.

**Mitigate** by allowing immediate trigger if the 1-min candle that hits
entry **closes ≥ 0.2R already past entry on the trade side**. S523 satisfied
this — its trigger candle closed at TP. S545 didn't — its trigger candle
closed back near entry.

### Impact today

S545 directly: ~**+0.3R per 30 setups**.

---

## I11 — Wasted Proposal Cycle (< 60s Lifespan)

### What happened (live example: S531 again)

Setup proposed at 23:41:17. Cancelled at 23:41:35 by the **same agent**.
18-second total lifespan. The proposer didn't know the canceller's facts.

### Why it broke

Whatever context arrived between the create call and the cancel call should
have been available at the create call. Either the create call had
incomplete context (data race) or it ignored the context (LLM lapse).

### How to fix (observability only — no behaviour change)

In the postmortem critic, compute `proposalLifespanMs = cancel_ts − create_ts`.
If `status = cancelled` and `lifespan < 60_000`, tag the PM with class
`wasted_proposal_cycle`. Surface the count on the dashboard.

This doesn't fix anything by itself — it gives us a measurable feedback loop
to prompt-iterate against.

### Impact today

Telemetry. Indirect: helps tune I6 and shows whether the proposer's context
window is starved.

---

## I12 — Regime Hard-Veto Killing Asymmetric Winners ⚠ Controversial

### What happened (live example: S528 USD/JPY long, May 28)

The agent proposed a USD/JPY **long** with:

- Stop loss only **0.7 pips** away (extremely tight)
- Take profit at a level giving **rrTarget = 5.37** (very high reward-to-risk)

Then the regime filter cancelled it because the regime was classified
"premium range" (sell-only). The cancel reason verbatim: _"Cancel long
because we are in premium range (sell_only) and prefer shorting z_6."_

Price then ran **+5.01R** toward the long's target within 30 minutes. The
short setups taken instead of this long lost or scratched.

### Why it broke

The regime filter is a **hard veto**. It treats "premium range = sell only"
as an absolute rule regardless of the setup's individual asymmetry.

### Why this is controversial

Regime bias is the system's core philosophy — selling premium and buying
discount has positive expected value over many trades. Softening the
veto every time the agent proposes high-RR contra-trend setups could
**undermine** that philosophy if abused. One winner does not make a strategy.

### How to fix (carefully)

Behind a feature flag, OFF by default:

- When `rrTarget ≥ 4.0` AND `R ≤ 1× ATR/3` (small risk), convert the regime
  veto from hard-reject to **confidence penalty** (multiply confidence by
  0.5).
- Require explicit acknowledgement in the rationale text: _"contra-regime:
  accepting because rr=X.XX, R=Y pips."_
- **Pair with I15** (90-day backtest) before flipping the flag on. If
  contra-regime high-RR setups are systematically negative-EV across 90
  days, leave the flag off forever.

### Impact today

S528 alone: +5.01R missed (had it been allowed). But this is **one data
point**. Could be 0R or +5R per 30 setups going forward. Will not know until
backtest.

---

## I13 — MFE Capture Rate Dashboard Column

### What's missing today

We don't have a single number that says _"of the maximum unrealized profit
this trade ever showed, what fraction did we keep?"_ Without this, I2's
threshold (1.5R for forced trail) is a guess.

### How to fix

Per closed setup, compute `captureRate = realizedR / max(mfeR, 0.01)`
(handle losses as 0). Display in the setup table and as a 30-setup rolling
average on the dashboard.

### Live example numbers from this 30-setup window

- S526: captureRate = 0.7 / 2.23 = **31%** (acknowledged "good" trade)
- S540: captureRate = 5.15 / 9.0 = **57%** (best trade, still gave back 4R)
- S541: captureRate = −0.51 / 2.19 = **−23%** (lost money on a +2R MFE)
- S523: captureRate = 2.0 / 3.31 = **60%** (clean TP_hit)

### Impact today

Pure observability. But it's the metric that makes I2 tunable.

---

## I14 — Auto-Deepen Cohort Dashboard

### What's missing today

We have one variable (the deepen ran or didn't) and many outcomes (filled,
not filled, lost, won, missed-by-X). No segmented view.

### How to fix

Dashboard segment splitting setups into `auto_deepened` vs `natural` cohorts,
showing for each:

- Fill rate
- Average realized R (filled subset)
- Average missed R (no-fill subset)
- Distribution of `distanceToEntryR` at proposal time

### Live example breakdown from this window

- Auto-deepened, filled: S523 (+2R)
- Auto-deepened, not filled: S547, S538, S532, S529, S527, S544, S543, S542, S536
  — fill rate 1/10 = **10%**, missed-R sum ≈ **12R**

That ~10% fill rate is the **real number** that justifies I1.

### Impact today

Drives I1 tuning post-ship.

---

## I15 — Bulk Replay / Backtest Infrastructure

### What's missing today

`replayGateChain` runs one setup at a time. To validate I6 (Friday gate)
and especially I12 (regime softening), we need to replay **hundreds** of
historical setups with each gate set on/off and compare aggregate R.

### How to fix

Extend [trading-agent/scripts/replayGateChain.ts](trading-agent/scripts/replayGateChain.ts)
to accept a date range and a gate-flag matrix. Output: CSV with
`setup_id, baseline_outcome, hypothetical_outcome, delta_R`.

### Why it matters

- I6 (Friday gate at proposal): if backtest shows we lose +X winners on
  Friday morning to gain +Y avoided losers, sign the trade-off
  consciously.
- I12 (regime softening): the only way to know whether contra-trend
  high-RR setups are real edge or survivorship bias is to look at all
  of them, not the single +5R memory of S528.

### Impact today

De-risks shipping I6 and I12.

---

## Putting It All Together — A Decision Tree

If you're triaging which fix to do first, follow this order:

1. **Already in production** (I1, I2, I3, I4): pure code, low risk, high R lift, ship now.
2. ~~**Wiring change only** (I5): no new logic, just plug in a feed.~~ — **DEFERRED**, take up later.
3. **Reuse existing function** (I6): call B3 from proposer, no new logic.
4. **Investigation** (I7): low effort, may turn into a code fix.
5. **Targeted prompt+code change** (I8, I9): touch one rule, ship.
6. **Behavioural risk** (I10): code change with regression possibility — needs S523 regression test before merge.
7. **Telemetry only** (I11, I13, I14): non-blocking, ship anytime.
8. **Backtest first** (I15): unblocks I6 + I12.
9. **Controversial / philosophical** (I12): only after I15 says yes.

The single highest leverage bet, if you can ship only one thing, is **I2
(forced MFE trail)** because it's the only fix that addresses the
already-correct directional calls bleeding back to losses. I1 is a close
second because it addresses the highest-volume issue.
