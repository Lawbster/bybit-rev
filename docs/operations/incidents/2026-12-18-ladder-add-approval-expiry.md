# Ladder adds refused on expired evidence — evidence and task for Astra

December 18, 2026. All times UTC. Prepared by Claude from the logs synced at
09:39:22 and the current source. The investigation changed nothing on the VPS:
no config, state or restart. Exit lateness was zero in every sample.

## Update: deployed December 18, your review still requested

The operator deployed commit `ae801bc` at about 11:53 UTC on December 18,
without waiting for review, and reported that the ladder then added a rung, its
first add since it reopened on December 17. The deployment record and the
confirmations still owed from synced logs (new-build health marker, the add's
status lines and timing) are in the runbook section linked below. The change is
live without your review; please review it as final reviewer of live code.

## Update: fix built, your review requested

Later on December 18 the operator instructed Claude to fix it. Work items 1 and
4 below are implemented and tested, and were committed and pushed the same day
at the operator's request.

The operator also reports that Bybit moved its trading engines from Singapore
to Tokyo on November 12, which is the latency step described below.

- **Changed:** `execution-coordinator.ts` (`admissionEvidence()` records the
  maintenance-reuse proof; `open()` passes its account read to the approval
  check), `main-runtime.ts` (`openApproved` takes a synchronous `confirm`),
  `main-driver.ts` (the approval decision is split into a synchronous `derive`
  used both after admission and on the final read), `latency.ts` and
  `health.ts` (`portfolio_main_add_expired` warning), `portfolio-live.ts`
  (three lines wiring the tracker).
- **One existing expectation changed on purpose:** main-policy
  `final_read_expiry` used a 4.0 s final read. That read is now valid evidence
  on its own, so the case uses 5.1 s and still expects
  `main_capital_or_price_expired`; `slow_final_read` pins the 4.0 s add.
- **New regression:** `scripts/portfolio-add-latency-tests.ts`, nine cases. It
  reproduced the incident on the unfixed code (refused for expiry, three
  account reads, 13.2 s pass).
- **Points worth your scrutiny:** the final check now re-runs every gate, so it
  can refuse at a minute rollover where the old clock check would have passed;
  the decision's policy-memory writes now also happen inside `open()`'s
  exclusive section; `admissionEvidence()` reuse also applies to the setup
  seal path.
- **Not done:** work items 2, 3 and 5. An add pass still makes seven account
  reads in sequence, about 25–30 s at today's latency.

Details, test table and rollout notes are in the
[portfolio runbook](../portfolio-live.md#december-18-ladder-add-correction--operator-confirmed-deployed).

## Task in one paragraph

Since the ladder reopened on December 17, every approved ladder add has been
refused with `main_approval_expired` or `main_capital_or_price_expired`. The add
path needs two full account refreshes inside one five-second evidence window,
and at the request latency Bybit has had since November 12 that cannot fit. The
ladder is held at one rung, and each refused attempt costs two extra refreshes,
which is the `portfolio_execution_delayed` alert. Make an approved add
executable at current latency without loosening the five-second rule, shorten a
refresh, and alert on refused adds directly.

## What happened

Parsed from `logs/pm2/hype-portfolio-live-out.log` (170,795 status blocks,
October 11 to December 18 09:38):

| Period | Passes | Loop p50 / p90 | Refreshes per pass | Account read | Approved adds refused | Ladder orders submitted |
|---|---:|---|---:|---:|---:|---:|
| Oct 29–Nov 4, ladder in position (up to 11 rungs) | 12,584 | 3.4 / 4.6 s | 1 | 1.40 s | 4 | 57 |
| Dec 12–16, ladder flat | 14,842 | 4.6 / 6.1 s | 1 | 2.40 s | 0 | 0 |
| Dec 17–18, ladder with resting TP only | 892 | 13.9 / 15.6 s | 3 | 2.53 s | 522 | 3 first rungs in total |
| Dec 17–18, ladder TP plus PA07 bracket (R3 from 04:01) | 1,045 | 18.5 / 20.3 s | 3 | 2.60 s | 879 | |

- **Ladder episodes:** Dec 17 08:02–10:55, 10:56–14:56, and 20:06 to now. Each
  stayed at 1 of 11 rungs. Over 20.4 hours in position, 1,401 of 1,937 passes
  (72%) ended with an approved add refused. The current decision is
  `approved: true, level 1, notional 1080`, result `main_approval_expired`.
- **Refusal reason follows the open book.** Ladder only:
  `main_capital_or_price_expired` 479, `main_approval_expired` 43. With the
  bracket: `main_approval_expired` 755, `main_capital_or_price_expired` 124.
- **First rungs are marginal too.** While flat this week: 13 refusals for 3
  submissions.
- **Slots and R3 alone do not slow the loop.** With no ladder position, one to
  three slot or R3 positions give one refresh and a 5–6 s loop.
- **Alert:** `portfolio_execution_delayed` warning from the first ladder entry,
  critical since Dec 18 08:31:27 after passes over 30 s (19 in this period).

## Mechanism

Per-request trace in `data/HYPEUSDT_portfolio_health.json` (09:39:05): account
read 2,425 ms, 19 requests, sequential depth 6 (before 810 ms, scope 835 ms,
after 776 ms; signed requests 177–456 ms each). Main TP order read 1,011 ms.
Bracket read 1,015 ms. Last full refresh 4,799 ms, `refreshBudgetMarginMs` 201.

1. [main-driver.ts](../../../src/bot/portfolio/main-driver.ts) `tryAdd` calls
   `admissionEvidence()`, a full uncached refresh (A), then stamps the approval.
   `equityKnownAt` and `priceKnownAt` are the account snapshot's `observedAt`,
   which is its start, so the evidence is already about 2.4 s old when stamped.
2. [main-runtime.ts](../../../src/bot/portfolio/main-runtime.ts) `openApproved`
   then calls `execution.maintain()`. `admissionEvidence()` ran as a
   non-maintenance operation and cleared the reuse cache, so this is a second
   full refresh (B) of the same book, milliseconds after A.
3. `evidenceIssue` then requires the approval and its capital and price
   evidence to be under 5 s old. Ladder only: B is 1.0 + 2.4 = 3.4 s, so capital
   age is 2.4 + 3.4 = 5.8 s. With a bracket B is 4.4–4.8 s, and the approval
   clock itself expires.
4. October passed because the account read was 1.4 s: about 1.4 + 0.6 + 1.4 =
   3.4 s.
5. Past that check the path still has a cancel of the resting TP, a third
   refresh for re-approval (C) and a fourth inside `open` (D), with the same
   rule across C and D. With a bracket open, C to D is again about 5.8 s. Fixing
   only step 2 is not enough.
6. A refused add is retried on every pass at the cost of two refreshes, so the
   loop is three refreshes for as long as the ladder holds a position and its
   add gates approve.

## Why it was not seen earlier

Account-read time stepped from 1.40 s to about 2.4 s on November 12 and has
stayed there for five weeks. The ladder was flat from November 4 to December
17, so the add path never ran at the new latency. The November 12 correction
and its regression (`scripts/portfolio-slow-loop-tests.ts`) cover unchanged
maintenance with two brackets, not an approved add with a resting TP.

## Not affected, from the same logs

- Slot and R3 entries: PA07 (Dec 17 22:01) and R3 (Dec 18 04:01) entered while
  the loop was slow. No `entry_window_expired` anywhere in the log.
- Protection: PA07 TP and SL and the ladder maker TP are verified resting. The
  stale-TP reprice at Dec 18 06:06 succeeded.
- The machine and process were not examined this time. The November 12 checks
  found neither at fault, and the pattern here follows the book, not the host.

## Nearby hard limit, unchanged

A snapshot must complete inside 5 s. Completion headroom while in position:
median 2.6 s, tenth percentile 1.8 s, minimum 0.44 s. `snapshot_expired`
appears 33 times in the error log. A further doubling of request latency stops
reconciliation, and with it the software exits (R3, timeouts, ladder stops).

## Work requested, in priority order

1. **Make an approved add executable.** No full re-read between stamping an
   approval and checking it. Refresh B duplicates A. For the final check, D's
   own snapshot is fresher than C's, so derive or re-verify the approval from
   the read `open` has just taken. Your design; the five-second rule stays.
2. **Shorten a refresh (4.8 s today).** Pending orders, brackets and the account
   are read in three sequential stages, each proving identity again. The HYPE
   position read is two pages every time, three times per snapshot, about 1.2 s
   of the 2.4 s. Decide what can overlap or be avoided without weakening the
   ownership and scope proof.
3. **Bound the cost of a refused add.** A refusal should not triple loop time
   indefinitely.
4. **Alert on the real condition.** A sustained run of approved adds refused for
   expiry should raise its own incident naming the reason. Consider a warning
   when the refresh margin is nearly gone; it is 201 ms now and nothing fires.
5. **Operator decision, no change without it:** signed requests cost 180–450 ms
   each. On November 12 connect took 6 ms and first byte 287 ms, which suggests
   the time is beyond the nearby edge. Whether to move the owner closer to the
   venue is the operator's call; measure from a candidate host first.

## Constraints

- No change to signals, sizes, gates, exits, stops or alert thresholds.
- Do not raise the five-second freshness limits and do not trade on cached
  evidence. A racing maker fill must still invalidate the approval.
- Preserve sole-writer ownership, durable intents, receipt accounting and
  restart reconciliation.
- Local only until the operator asks for deployment. Update the portfolio
  runbook and overview, and regenerate the HTML, if documented behaviour
  changes.

## Acceptance

- A regression on the simulated port reproduces today: about 400 ms per signed
  request, a resting main TP and one open bracket, add gates approving. Before
  the fix the add is refused for expiry with three refreshes per pass. After
  it, the add is submitted and its TP restored on the same pass.
- At 800 ms per request the add either still succeeds or fails closed with a
  distinct reason, and loop time grows roughly in proportion.
- A write attempted on evidence older than 5 s is still refused. Existing
  execution, bracket, protection, setup-runtime, main-runtime, main-policy and
  slow-loop suites pass.
- After deployment, compare against the table above on the next ladder episode
  with a bracket open: adds submitted, one refresh on a pass with no add.

## Not verified

- What changed at Bybit on November 12, and where its origin is relative to the
  VPS.
- The economic effect of the missed adds. This is an execution defect, not a
  performance claim.
- Whether the status logger prints every pass; pass counts are status blocks.

## Sources

Synced `logs/pm2/hype-portfolio-live-out.log`, `hype-portfolio-live-error.log`,
`data/HYPEUSDT_portfolio_health.json` (09:39:05) and
`data/HYPEUSDT_operational_watchdog_state.json`. Synced copies are dated
evidence, not live state.
