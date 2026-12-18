# Shared HYPE portfolio: cutover runbook

## December 18 CRSI four-day sizing — built, not deployed

**Decision (operator, December 18):** size the native CRSI long by HCBR01's
`transfer` rule on real orders, with the side log running beside it. The study
itself says no promotion on this history (one stress account failed a capital
proof inside the research tools, only 7 changed fills in the last 30 days, no
unseen evidence); the operator chose to run it live and judge it on two to four
weeks of trades. Built by Claude on that instruction. Astra has not reviewed it.
Evidence is in the local research library:
`research/astra-hype-crsi-budget-2026-12-18.md` and
`research/fable-5.2-hype-crsi-reallocation-implementation-findings-2026-12-18.md`.

**What changes when it is on.** Only the size of NEW CRSI entries. The signal,
its timing, the one-position limit, shared slots, the 721-minute exit and every
other setup are unchanged. B is the CRSI ticket of the effective sizing profile
($8,666.67 on AA01). Take the UTC day containing the *start* of the 15-minute
signal bar, the five completed daily closes before that day, and count the
strictly higher close-to-close changes among the four. A bar ending at midnight
belongs to the day before.

| Higher closes | Ticket | Balance of unused halves, on the entry's first confirmed fill |
|---|---:|---|
| Exactly 2 | 0.5 B = $4,333.33 | Bank one half |
| 0 or 1, with a half available | 1.5 B = $13,000 | Spend one half |
| 0 or 1, none available | B | None |
| 3 or 4, or no usable daily closes | B | None |

Total requested on filled entries never exceeds B per entry. A single trade at
1.5 B loses one and a half times as much when it is wrong; CRSI has no price
stop, only its timed exit.

**Switches**, both optional fields in the owner's local
`portfolio-live-config.json`:

| Field | Effect |
|---|---|
| `crsiBudgetLive: true` | Real CRSI orders are sized by the rule, and the side log is kept. Only exactly `true` switches it on; absent or anything else is the plain ticket |
| `crsiBudgetShadow: true` | Side log only: records what the rule would have asked. No order changes |

**Where the balance lives.** Each sized reservation carries a durable tag
(`sizeRule`: rule, factor, count), which stays on its order. The balance is
re-derived from the ledger every time: a half is banked by a half-size entry
with a confirmed positive fill and spent by a one-and-a-half entry with one. An
acknowledgement, a zero fill, a never-sent order or a released reservation moves
nothing. A larger entry that is reserved or sent but unresolved holds its half
against reuse. Partial fills count once. A restart reads the same ledger and
gets the same answer; no side file can change a size.

**Things to know.**
- The larger ticket goes through the same capital check as any entry. If
  capital refuses it the entry is refused (`shared_capital`); it does **not**
  fall back to the plain ticket, exactly as in the replay.
- Daily closes come from the ladder's daily candle source, which keeps only bars
  already closed when requested. If it is not healthy at the decision, the entry
  goes in at the plain ticket. A failing size rule also means the plain ticket.
  Sizing can never block or delay an entry.
- The Discord entry notice gains a line such as
  `Four-day sizing: Half ticket · 2 higher closes of 4`.
- Health: `crsiBudgetLive`, `crsiBudget` (balance, pending, available) and the
  side log's `crsiBudgetShadow` view, where `disagreements` counts entries the
  log would have sized differently from the owner. The status log prints
  `CRSI four-day sizing: LIVE` with the balance. The watchdog raises
  `portfolio_config_restart_required`, and Discord resume is refused, while the
  running owner has not loaded the edited switch.
- **Do not roll the code back below this release once a sized entry exists.**
  An older build refuses a ledger that holds a half or one-and-a-half CRSI
  ticket and will not start. Switching off is the config field, not a code
  rollback.
- A defect in the first side-log release (`4b1d5ac`, never switched on): it
  compared the daily closes' read time with the slightly older feed clock and
  would have recorded "no daily data" for every signal. Fixed here; the tests
  now run with the feed clock behind the owner's, as in production.

**Capital check, item 1 of Astra's task.** The study's one failed capital proof
is a disagreement inside the research tools, not a live incident: the
simulator's fill check marked the book at the adverse fill price and left out
the closing fee of the position being opened; the independent proof marked at
the minute open and included it. On the November 11 23:02 UTC fill that is
+$5.04 against −$5.29. The failed study stands. Tested separately with a fill
check that agrees with the proof, on the same parent and candidate: the parent
is unchanged, the candidate passes, one PA07 short is refused at fill and one
later CRSI entry is admitted (candidate less parent +$1,943).
**The live owner does not have that omission.** It has a related gap of its own,
shown on the real coordinator: admission does not count the 0.2% add-on of lots
that are already open, while the standing post-fill limit does. In a narrow band
of equity (about 0.2% of the open auxiliary notional less 0.055% of the new
ticket, for example $42 when adding PA07 beside open L2 and R5) an entry is
admitted, fills, and then latches `filled_capital_limit` recovery.
`src/bot/portfolio/fill-safety.ts` evaluates that limit before submission. **It
is not wired in**; using it would refuse entries that are admitted today, which
is a separate operator decision.

**Verification, all offline.**
`scripts/portfolio-crsi-size-rule-tests.ts`, eight cases on the real setup
runtime and coordinator: 2, 1, 1 from zero sends 43.33, 130 and 86.66 HYPE at
$100; normal ticket for three or four higher closes, missing daily data or a
failing rule, with the entry never blocked; a capital refusal of the larger
ticket spending nothing; an unresolved larger entry holding its half across a
restart and spending it once; switch off giving the plain ticket while a ledger
with sized entries still loads; malformed rules refused; 400 mixed outcomes
against the study's rule; status and watchdog. `portfolio-crsi-budget-shadow-tests.ts`
(eleven) and `portfolio-capital-boundary-tests.ts` (four) cover the side log and
the capital band. The live size function is bit-identical to the study on all
7,410 archived sizing decisions across its 47 valid account paths; the count
equals the study's on all 274 archived signals. In the study: January 2026
+$4,208 with no displaced trade, calendar 2025 +$2,896. Also passing: 19 other
portfolio suites and both typechecks.

**Not tested.** Nothing ran against Bybit. The entry-point wiring of the
switches is covered by typecheck only. The live daily source is the exchange's
daily candle, not the study's minute tape; a different count on a near-equal
close is possible and would show in the side log only by comparison with a
later replay.

### Cutover for CRSI sizing

Only the operator runs this on the VPS. Paste one block at a time. Blocks 1, 2
and 4 to 6 are the same as in the first-buy cutover below; the config edit is:

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f portfolio-pause
jq -e '.expectedAccountUid == "555249668" and .exchangeLeverage == 25 and .enabled == true and .mode == "live" and .entryEnabled == true' portfolio-live-config.json >/dev/null
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-crsi-sizing.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq '.crsiBudgetLive = true' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
jq '{crsiBudgetLive, mainBaseUsdt, r3EntryEnabled, sizingProfile, enabled, mode, entryEnabled}' portfolio-live-config.json
)
```

After the restart expect health `crsiBudgetLive` true, `crsiBudget` with
`balance` 0, and the status line `CRSI four-day sizing: LIVE`. **To switch it
off:** pause, `jq 'del(.crsiBudgetLive)'` the same way, restart the owner, then
the watchdog and Commander. Entries already open keep their size and exit as
usual; the banked balance stays on record.

## December 18 ladder first buy $350 and R3 entries off — operator confirmed deployed

**Status — settings loaded December 18 at 16:43 UTC.** The operator's pasted
transcript shows the VPS at `8ec93dc`, the two fields set in the local config,
`hype-portfolio-live` restarted (start 16:43:33 UTC) and health reporting
`mainBaseUsdt` 350, `mainBaseOverride` 350, `mainCycleBaseUsdt` 800 and
`r3EntryEnabled` false with no recovery. The watchdog's read-only pass returned
no incidents; watchdog and Commander were restarted. The status log showed
`R3 OFF (no new entries)` and `Ladder first buy: $350.00 for new cycles | open
cycle keeps $800.00 until flat`. At that moment the ladder held one $800 rung of
a cycle opened before the change, R3 was flat, and entries were still paused by
the deploy. **Not yet observed:** a first buy at $350, and an R3 signal recorded
as `source_disabled`.

**Decision (operator, December 18):** ladder first buy $800 → $350 with the same
1.35 multiplier, 11 rungs and rules; new R3 entries off. The other five tickets,
every gate and every exit are unchanged. Evidence and task, both in the local
research library: `research/astra-6.3-portfolio-350-findings-2026-12-18.md` and
`research/fable-5.2-portfolio-implementation-task-for-astra-6.3-2026-12-18.md`.
Built by Claude on the operator's instruction. Astra has not reviewed it.

**How it is set.** Two optional fields in the owner's local
`portfolio-live-config.json`, like `sizingProfile`:

| Field | Absent | Set |
|---|---|---|
| `mainBaseUsdt` | The pinned `bot-config.json` value, $800 | `350` or `800` only |
| `r3EntryEnabled` | Enabled | `false` blocks new R3 entries |

`bot-config.json` and its `mainConfigSha256` pin are **not** changed. Changing
that tracked file would have made a plain pull-and-restart refuse to start until
the pin was edited by hand; with a local field, pulling changes nothing until
the operator edits the config and restarts, and removing the fields is the
rollback. Any other value (for example `500`, `"350"`, `"false"`) blocks all
new entries and adds with `main_base_invalid` or `r3_entry_flag_invalid`, while
exits and existing inventory are still serviced.

**Open-cycle rule: a cycle keeps the first buy it opened with until it is
flat.** The size of the next rung is read from the open rungs' own durable
reservations (each was reserved at first buy × 1.35^level), not from the
config. The configured first buy sizes only the first rung of the next cycle. A
restart reads the same ledger and gives the same sizes; one cycle can never mix
two schedules, and the order boundary refuses a rung that is off its cycle's
schedule. Chosen over "deploy only while flat" because it needs no flat ladder
to deploy, treats the open cycle exactly as today, and also covers a rollback.
**Consequence:** a cycle that is open at deployment continues on the $800
schedule (rungs 9, 10 and 11 would be $8,826, $11,915 and $16,085). Shrinking
an open cycle's remaining rungs would be a different, unreplayed rule and is
not built.

**$350 schedule.** Rungs: $350.00, $472.50, $637.88, $861.13, $1,162.53,
$1,569.41, $2,118.71, $2,860.25, $3,861.34, $5,212.81, $7,037.29; eleven rungs
cost **$26,143.85** against $59,757.37 before. Partial exits can free rungs
that are bought again: the $350 replay's highest ladder cost was **$32,931.90**.
Capital budgeting follows by itself, since it uses each reservation's actual
size; a smaller ladder frees capital, so more setup entries can be admitted,
as the replay already includes.

**R3 off.** R3's four-hourly signal is still observed and its window sealed, so
nothing is caught up later; the decision is recorded as `source_disabled` and
takes no slot or capital. An R3 entry reserved before the switch is released
through the normal durable cancellation only while provably unsubmitted; a
submitted or unknown one stays owned until its receipts. An R3 position that is
already open keeps its indicator exit and 12-hour timeout. Re-enabling never
submits a missed signal.

**Checking R3 afterwards.** No live shadow book is kept. R3's would-be trades
are read from Astra's forward-parity replay (PFP01,
`scripts/portfolio-forward-parity-lib.cjs`, outputs under
`backtests/portfolio-forward-parity/`), which reproduces every R3 signal from
published data once it has been extended to the latest sync. Review the first
30 completed would-be trades. The exact report row for that count is Astra's to
name; this change adds none.

**What health and status show.** Health: `mainBaseUsdt` (effective first buy
for new cycles), `mainBaseOverride` (the local field as loaded),
`mainCycleBaseUsdt` (first buy of the open cycle, null when flat) and
`r3EntryEnabled`. Status log: `R3 OFF (no new entries)` in the sizing line and
`Ladder first buy: $350.00 for new cycles | open cycle keeps $800.00 until
flat`. The watchdog raises `portfolio_config_restart_required`, and Discord
resume is refused, while the running owner has not loaded the edited config.

**Forward registration.** SA01's October 25 prospective record is broken for
the ladder and R3 from the deployment time. Recorded in
`research-inputs/portfolio-selection-sa01-change-2026-12-18.json`; the frozen
card and its sealed registration are untouched. The deployment time must be
filled in there once known.

**Verification, all offline:** `scripts/portfolio-ladder-size-r3-tests.ts`,
twelve cases: a new cycle at $350 then $472.50; an $800 cycle kept on its
schedule under a $350 setting with and without restarts in the middle, giving
identical sizes, and the next cycle at $350; the rollback mirror; the boundary
refusing an off-schedule rung or an unknown first buy; unknown values blocking
new risk; the unchanged hash pin refusing a wrong hash; R3 sealed as
`source_disabled` and never retried; flag absent behaving as today; an open R3
position closed by its unchanged timeout; a pre-switch R3 reservation released;
status and watchdog output. Also passing: write recovery, execution, brackets,
main runtime, main policy, add latency, feed health, fill summary, setup
runtime, lifecycle, foundation, sizing, shared account, slow loop, protection,
Commander/status, latency, overlap exits, remaining sources, structural
restart and the Bybit order and integration suites; both typechecks and the
build. The local read-only watchdog pass runs and reports only stale collector
inputs, as expected on a synced copy.

**Not tested:** nothing ran against Bybit. The forward replay tooling was not
changed or rerun for the new settings. The $350 economics are Astra's replay,
not re-derived here.

### Cutover for the first buy and R3

Only the operator runs this on the VPS. Never `pm2 restart all`; do not start a
retired owner. Paste one block at a time.

1. See what is coming, then pull and build. Nothing changes in the running
   owner until block 4.

```bash
cd /opt/bybit-rev
git fetch origin
git log --oneline HEAD..origin/main
```

```bash
git pull --ff-only
npm run build
npx tsc -p tsconfig.vps.json --noEmit --pretty false
git log --oneline -1
```

2. Pre-restart checks, read-only. Go on only with kill timeout 120000 or more,
   a health age under 60 seconds, `recovery` null, the three counters at 0,
   every pending row resting, and no timeout due in the next ten minutes.

```bash
pm2 jlist | jq '.[] | select(.name=="hype-portfolio-live") | {status:.pm2_env.status, kill_timeout:.pm2_env.kill_timeout}'
jq '{ageSec:((now*1000-.writtenAt)/1000|floor), status, error, recovery, pendingMutations:.monitor.pendingMutations, activeExits:.monitor.activeExits, reservations:.monitor.reservations, pending:[.pending[]|{owner,reason,resting}]}' data/HYPEUSDT_portfolio_health.json
pm2 logs hype-portfolio-live --lines 60 --nostream | grep -i "timeout due" | tail -4
```

3. Pause, back up the armed config and set only the two fields. The block stops
   at the first failed check and leaves the config untouched.

```bash
test -e portfolio-pause && echo "ALREADY PAUSED - skip block 6" || { touch portfolio-pause; echo "paused by this deploy"; }
```

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f portfolio-pause
jq -e '.expectedAccountUid == "555249668" and .exchangeLeverage == 25 and .enabled == true and .mode == "live" and .entryEnabled == true' portfolio-live-config.json >/dev/null
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-350.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq '.mainBaseUsdt = 350 | .r3EntryEnabled = false' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
jq '{mainBaseUsdt, r3EntryEnabled, sizingProfile, enabled, mode, entryEnabled, mainConfigSha256}' portfolio-live-config.json
)
```

4. Restart the owner only and wait for the new process. The block waits up to
   five minutes by itself, then prints.

```bash
T0=$(date +%s%3N)
pm2 restart hype-portfolio-live
for i in $(seq 1 60); do jq -e --argjson t "$T0" '.processStartedAt > $t and .status == "healthy" and (now*1000 - .writtenAt) < 60000' data/HYPEUSDT_portfolio_health.json >/dev/null 2>&1 && break; sleep 5; done
jq '{started:(.processStartedAt/1000|floor|todate), ageSec:((now*1000-.writtenAt)/1000|floor), status, error, recovery, entryEnabled, mainBaseUsdt, mainBaseOverride, mainCycleBaseUsdt, r3EntryEnabled, sizingProfile, owners:(.owners|map_values({side,qty})), pending:[.pending[]|{owner,reason,resting}]}' data/HYPEUSDT_portfolio_health.json
```

   Expect a start time of a few minutes ago, `status` healthy, `recovery` null,
   `mainBaseUsdt` 350, `mainBaseOverride` 350, `r3EntryEnabled` false, the same
   `sizingProfile` as before and positions matching Bybit. `mainCycleBaseUsdt`
   is 800 while the present cycle is open and null when the ladder is flat. If
   `error` is `main_base_invalid` or `r3_entry_flag_invalid`, or the log says
   "portfolio account lock unavailable", stop: keep the pause, remove no lock
   file and use the rollback below.

5. Watchdog and Commander, so both read the new settings.

```bash
npm run watchdog -- --once --dry-run
pm2 restart hype-health-watchdog
pm2 restart commander
pm2 logs hype-portfolio-live --lines 200 --nostream | grep -E "New-entry sizing|Ladder first buy|Ladder [0-9]+/11|Controls:" | tail -4
```

   Expect `"incidents": []`, `R3 OFF (no new entries)` and `Ladder first buy:
   $350.00 for new cycles`.

6. Unpause (skip if block 3 said ALREADY PAUSED), then confirm.

```bash
rm portfolio-pause
```

```bash
sleep 60; jq '{ageSec:((now*1000-.writtenAt)/1000|floor), status, error, recovery, entryEnabled, mainBaseUsdt, r3EntryEnabled}' data/HYPEUSDT_portfolio_health.json; pm2 ls --no-color
```

   The first buy of the next ladder cycle should post in Discord as
   `open: rung 1/11` for about $350 of HYPE. No `pm2 save` is needed.

**Rollback.** No code rollback is needed; absent fields mean the previous
behaviour. Pause as in block 3, then:

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f portfolio-pause
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-rollback.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq 'del(.mainBaseUsdt, .r3EntryEnabled)' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
jq '{mainBaseUsdt, r3EntryEnabled, sizingProfile, enabled, mode, entryEnabled}' portfolio-live-config.json
)
```

Then repeat blocks 4 to 6. Expect `mainBaseUsdt` 800, `mainBaseOverride` null
and `r3EntryEnabled` true. A cycle opened at $350 keeps the $350 schedule until
it is flat. R3 signals missed while it was off are not submitted.

## December 18 execution-review corrections — operator confirmed deployed

**Status — deployed December 18 at 15:52 UTC.** The operator's pasted
transcript shows the VPS fast-forwarded from `ae801bc` to `148ee10`, a clean
build and production typecheck, and the pre-restart checks passing on the first
read (healthy, no recovery, nothing in flight, ladder TP resting, kill timeout
120s). A second read seconds later showed the timing state `candle_settling`.
With entries paused, `hype-portfolio-live` was restarted; its health file then
showed a new start time of 15:52:28 UTC, healthy, no recovery, the ladder TP
verified resting and the ladder at 8 of 11 rungs. The watchdog's read-only pass
returned no incidents and it was restarted; the pause was removed. One read a
minute after unpausing showed `minute_feed_gap`; the next two were healthy.

**Not yet observed live:** none of the corrected paths has been seen to run on
Bybit. The first ladder entry notice reading `open: rung N/11`, or a refusal
with `main_target_preempts_add`, `main_shared_capital` or
`exchange_write_refused_locally`, would be the first evidence.

**Source:** Astra's December 18 engineering review of the live owner. The
operator asked Claude to fix its first five items and to add the rung number to
the ladder's Discord entry notice. The review's later items (ledger copying,
final freshness before send, minute-rollover capital, slot ownership, worker
restart, receipt clock tolerance) are not started. No signal, size, threshold or
five-second evidence limit changes. Astra had not reviewed this code when it
was deployed.

**1. A failed TP cancellation could freeze the whole book.** A cancel request
that errored left the order marked "cancel requested" but still live. Such an
order no longer counts as verified protection, so reconciliation stopped before
the account read. The ladder's quote comes from that read, and the only code
that asked the venue again needed a fresh quote, so nothing retried. No owner
could exit, including R3, which has no exchange-side stop.
*Change:* every servicing pass now completes a recorded cancellation by itself,
before reconciliation, with no quote, gate or approval involved. It asks at most
once every five seconds per order, by that order's own ID, and a fill that races
the retry is still settled from its receipts. A failing retry is reported as the
pass error and tried again. An owner with an unfinished exit keeps its existing
path. After a restart the first pass asks again at once.

**2. An order that was never sent was treated as "maybe sent".** The PM2
legacy-owner check runs after the order intent is saved and before the request.
If it failed, nothing reached Bybit, but the intent waited for a receipt for
ever, with the same freeze.
*Change:* the order boundary now reports a refusal by its own local checks as
"not sent". The owner then closes that intent locally (zero fill, marked
`unsentAt`), releases its reservation, completes an attached bracket that can
have no children, and keeps reading the account. For 15 seconds afterwards it
writes no new order intent, so a lasting local fault cannot add a ledger record
every pass; the issue `exchange_write_refused_locally` stays in health
meanwhile. A locally refused maker TP is not read as a failed PostOnly attempt.
*Unchanged:* a timeout, a lost response or a rejection answer from Bybit is
still held as unknown until exchange evidence.

**3. The ladder could add a rung after its TP price was reached.** Adds are
approved by a timer as well as by a price drop, and the checks run after the TP
was cancelled did not include the batch target, which lives in TP maintenance.
With the maker TP off the book for the seconds an add takes, price could run
through the target and the bot bought another rung instead.
*Change:* the add decision, at every point it runs (before the cancel, after it
and on the submission's own account read), now applies the same target decision
as TP maintenance. A bid at or through the target refuses the add with
`main_target_preempts_add`; the same pass then services the exit, by market if
the maker order is gone. This predates the December 18 add correction, which
re-ran the same decision and so carried the gap over.

**4. Shared capital was tested only after the TP was cancelled.** An add that
capital would refuse cancelled the TP, was refused, and had its TP replaced, on
every pass.
*Change:* the same capital test runs before the cancellation and refuses with
`main_shared_capital`, leaving the resting TP untouched. The reservation still
repeats the test after cancellation. A recent local write refusal is checked at
the same point.

**5. Two alert defects.** While the health file was unreadable, the watchdog
announced every other portfolio incident as cleared after two samples; only two
incident types were protected. Now none of them can clear until health is
readable and no longer shows the fault. Separately, the health file labelled
any unfinished protective order as resting, so a TP stuck in "cancel requested"
never raised `portfolio_order_pending`. It is now labelled resting only when
confirmed at the venue and not being cancelled, and its age for that alert
counts from the cancel request.

**Discord entry notice.** A ladder entry's headline is now `open: rung N/11`
instead of `open: signal`, with a `Ladder rung` field beside the unchanged size
and price fields. N is the number of rungs held after that fill. Other setups'
notices are unchanged.

**Verification, all offline on the simulated exchange:**
`scripts/portfolio-write-recovery-tests.ts`, nine cases. Before the changes
eight failed, reproducing items 1 to 4; the ninth is the unchanged rule that an
ambiguous submission stays held.

| Behaviour checked | Result |
|---|---|
| One failed TP cancel, then a healthy venue, R3 exit due | Cancel completed on the next pass, account reads resume, R3 closed, ladder protected by one TP |
| Cancel keeps failing | One request per five seconds, same order only, error visible; resumes after restart |
| Fill races the retried cancel | Settled from its receipts |
| Entry, exit and attached entry refused locally | Intent closed, reservation released, account still read, one attempt per back-off, exit still owed and later sent |
| Lost response on a submission | Still held as unknown |
| Local refusal against a failed request at the Bybit boundary | Zero requests and "not sent", against one request and "unknown" |
| TP placement refused locally | Placed again as a maker order |
| Target reached after the cancel | No rung bought, ladder closed with its profit on the same pass |
| Target reached before the cancel | No cancel, no rung, exit serviced |
| Capital short | Refused before the cancel, same TP still resting |

Feed-health gains a group (eleven) for the two alert defects; it fails under the
old clear rule. Fill-summary covers the rung label. Also passing: execution,
brackets, main runtime, main policy, add latency, setup runtime, slow loop,
protection, shared account, lifecycle, Commander/status, latency, overlap
exits, remaining sources, structural restart, sizing, foundation and the four
Bybit boundary suites, plus both typechecks. Nothing was run against Bybit.

**Not done, and one related gap seen while reading:** a rejection answered by
Bybit, or a request that never arrived, still leaves the intent unresolved for
ever, because "not found" is deliberately not terminal. That is the same freeze
by another route and needs a design decision on venue history lag, not a quick
patch. The synced ledger shows no such case so far.

**Deployment record:** see Status above. `hype-portfolio-live` and
`hype-health-watchdog` were restarted as separate steps after build and
preflight, per [PM2 operations](pm2-vps.md). The ledger gains one optional
field, `unsentAt`, written only when a write is refused locally; an older build
reads such a ledger but would treat a refused maker TP as a failed PostOnly
attempt. Commit `148ee10` contains only this correction; other local work in
`src/bot/portfolio-live.ts` is not part of it and was not deployed with it.

## December 18 ladder-add correction — operator confirmed deployed

**Status — deployed December 18 at about 11:53 UTC.** The operator's pasted
transcript shows the VPS fast-forwarded from `2fc5335` to `ae801bc` (this also
brought in `dabca80`, which changes no runtime code), a clean build and
production typecheck, and every pre-restart check passing: healthy, no
recovery, nothing in flight, the ladder TP resting, kill timeout 120s and the
nearest timeout about four hours away. With entries paused, only
`hype-portfolio-live` was restarted, then `hype-health-watchdog`; the pause was
removed and the PM2 list saved. Two read-only watchdog passes returned no
incidents. The operator then reported that the ladder added a rung, its first
add since it reopened on December 17.

**Still to confirm from synced evidence:** the transcript's post-restart health
read was taken seconds after the restart and shows the previous process's last
file (start time December 11, no `performance.addExpiry`), so it does not prove
which build is running. On the next sync, confirm a health file with a
December 18 start time and `performance.addExpiry`, the add's status lines and
pass time, `Service reads` at 1 on passes without an add, and no
`portfolio_main_add_expired` incident. The add itself has not been checked
against the logs.

**Problem:** from the ladder's reopening on December 17 until this deployment,
every approved add was
refused with `main_approval_expired` or `main_capital_or_price_expired`. Over
20.4 hours in position, 1,401 of 1,937 status passes ended that way and the
ladder stayed at one rung. Each refused attempt cost two extra full account
refreshes, which produced the `portfolio_execution_delayed` incident (loops of
14–20s instead of about 5s). Exit lateness was zero in every sample; slot and
MACD entries were unaffected. [Dated evidence](incidents/2026-12-18-ladder-add-approval-expiry.md).

**Cause:** an add took one account read to build its approval, a second full
read immediately after it, and then required the first read's price and cash
evidence to be under five seconds old. Account reads have taken about 2.4s
since the November 12 venue slowdown (1.4s before), so with a resting TP the
evidence was 5.8s old or more. The same rule applied again across the two reads
after the TP cancellation. The ladder was flat from November 4 to December 17,
so the add path had not run at the new latency. The November 12 correction and
its regression cover maintenance reuse, not an add.

**Fix (no signal, size, gate, exit or threshold change):**

- `admissionEvidence()` performs the same full reconciliation as maintenance.
  With no pending order, issue or unfinished exit, it now records the same
  maintenance-reuse proof, so the maintenance call that follows directly reuses
  it instead of reading the unchanged book again. The proof still serves
  maintenance only, inside one serial pass, for under five seconds. Admission,
  submission, protection and cancellation keep their own fresh reads.
- The last check before the durable send no longer ages the earlier approval
  across `open()`'s own account read. `open()` passes that read to the main
  driver, which runs the complete decision again on it: pause, exits, every add
  gate, quote and cash. The reserved rung and size must be approved again
  unchanged; otherwise nothing is sent, the reservation is released and the
  remaining inventory gets its TP back on the same pass.
- The five-second limits are unchanged. Cash evidence older than five seconds
  at the final read is still refused as `main_capital_or_price_expired`, and a
  snapshot that cannot complete inside five seconds still fails closed before
  any cancellation.

**Behaviour to expect:** an add now works whenever a single account read
completes inside five seconds, instead of needing two consecutive reads to fit.
Because every gate is evaluated again at the final read, an add can be refused
there for an ordinary reason such as a minute-rollover input not yet published.
It is retried on the next pass. A pass that performs an add still makes seven
account reads in sequence; at today's latency that single pass takes roughly
25–30s, and software exits wait for it. Ordinary passes return to one refresh.

**New watchdog incident:** `portfolio_main_add_expired` (warning only). It is
raised when approved adds have been refused for expired evidence for at least
ten minutes over at least ten attempts, and ends with a submitted add or ten
minutes without such a refusal. It reports the refusal count and the latest
account-read and refresh durations. It is separate from loop time because a
refused add no longer slows the loop. Alert only; it never pauses or trades.

**Verification:** `scripts/portfolio-add-latency-tests.ts` runs the real
coordinator, main runtime, driver and owner loop on a virtual network at the
December 18 trace (account read six rounds, order and bracket reads 2.5 rounds
each). Before the fix it reproduced the incident: refused for expiry, three
account reads, 13.2s pass. After it, nine cases pass:

| Case | Result |
|---|---|
| Resting TP plus one bracket, 400ms per request | Rung added, one TP for both rungs, bracket untouched; 31.0s pass |
| Ladder only, 400ms | Rung added; 24.0s pass |
| Same book, 800ms | Rung added; 62.0s, exactly double |
| 900ms (account read 5.4s) | Fails closed before any cancellation |
| No approved add, 400ms | One refresh, 4.4s |
| Gate withdrawn, pause, or cash older than 5s at the final read | Refused, nothing sent, TP restored |
| Admission proof | Reused by maintenance only; never by admission or submission; never across a pending exit |

These are simulated timings, not predicted VPS timings. One existing
expectation changed deliberately: the main-policy `final_read_expiry` case used
a 4.0s final read, which is now valid evidence on its own; it now uses 5.1s and
still expects `main_capital_or_price_expired`, and a new `slow_final_read` case
pins the 4.0s add. Main policy (45), main runtime (24), execution (26),
brackets (27), setup runtime (32), protection (18), shared account (12),
lifecycle (18), slow loop, seven latency groups, ten feed-health groups and
eleven Commander/status groups pass, as do both typechecks. Pinned report:
`backtests/portfolio-add-latency-verification/570fea2445fe3d63/verification.json`.

**Not done:** the account read itself is not shortened. A read approaching five
seconds still stops reconciliation, as described under November 12. The cost of
an add that is refused after its TP was cancelled is not bounded beyond the
existing rejected-order backoff. No economics were run.

**Deployment record:** see Status above. The steps followed
[PM2 operations](pm2-vps.md) and the November 12 kill-timeout note below: build
and preflight first, then `hype-portfolio-live` and `hype-health-watchdog`
restarted as separate steps. The commit for this correction (`ae801bc`)
contains only this change; other local work that is not yet committed is not
part of it and was not deployed with it. Astra has not yet reviewed the change.
When checking a restart, read the health file only after its start time has
changed; the file written during shutdown belongs to the previous process.

## November 17 confirmed-candle conflict — local fix, not deployed

**What happened:** the collector journal contains two different confirmed versions
of the **03:23 UTC** minute. The first was received at 03:24:00.287 (close 69.230,
volume 624.74); the second at 03:24:02.286 (close/low 69.216, volume 708.17).
The collector requires `confirm === true`; the raw WebSocket envelopes were not
retained, so this establishes a recorded confirmed update, not its upstream cause.
The immutable portfolio feed rejected it at **03:24:02.599**, then stayed faulted.
Discord's incident began at 03:25:14 and remained active. Restarting the old code
would reread the same conflicting journal rows and fail again.

**Impact/evidence:** the November 17 ~20:02 synced health still has entries off,
all owners flat, no pending mutations/exits/recovery, and a 3.1s loop. Its feed is
stuck through 03:24 UTC. This is a real input failure, not the earlier slow-loop
incident or evidence that Ubuntu needs a reboot to restore candle processing.
The snapshot is not a current exchange check. Missed trades/PnL were not replayed.

**Local correction:** stage WebSocket-confirmed minutes until **five seconds after
their close**, before publishing them to the strategy feed. Within that window,
accept only later receipts with the same open, non-shrinking high/low range and
non-decreasing volume/turnover. Identical deliveries remain idempotent. An
inconsistent update or any change after publication still fails closed. There
is no last-row-wins rewrite, REST substitution, deleted journal row or edited
trading ledger. Both the source settlement deadline and actual consumer
observation bound availability; restart does not backdate decisions or replay
missed entry windows. The small delay applies to minute-feed-dependent decisions;
strategy thresholds, sizing, exchange freshness and independent exits are unchanged.

Catch-up carries unsettled rows across bounded reads; it does not seal a first
version while its revision sits in the next file chunk/pass. Late repairs retain
their own observed clocks. Health exposes `feed.loader.settlement` (pending,
release time, revision count and latest changed fields). Fatal conflicts now retain
their minute/field details rather than becoming a generic `feed not ready` error.

**Alerts:** the exact pending current minute within the five-second window is
`candle_settling`, a short feed wait, never trading permission. Existing feed-delay
alert thresholds apply; it does not generate a new per-candle Discord alert.
After the deadline, a missing minute is a fault again. Older gaps, source conflicts,
worker failures and unrelated account/input faults are not exempted.

**Verified locally:** 23 feed cases, 10 feed-health groups, 12 remaining-source
cases, 18 lifecycle cases and both typechecks pass. The existing pinned bootstrap
plus synced journals catch up in eight bounded passes through **20:00 UTC**, the
end of the saved journal: **55,149 new minutes**, one compatible revision, no gap,
all OHLCVT fields independently compared. No exchange calls or economic replay.
Evidence: `backtests/portfolio-candle-settlement/44abe4aa1055812d/verification.json`.
Verified SHA-256 snapshot (with `complete.json`):
`X:\VenzenData\backups\snapshots\reverse-copy\2026-11-17T201826Z-3a0abad3`.
Reusable check: build, then run `scripts/portfolio-candle-settlement-audit.cjs`
through the storage wrapper. Source journals and the seed are unchanged.

**Deployment, only after approval:** keep `portfolio-pause`; preserve VPS-local
config/state. Build before restarting **only** `hype-portfolio-live` with its
120-second PM2 kill timeout, then `hype-health-watchdog` for the new timing label.
Do not start retired owners or clear locks blindly. Require a fresh new-process
health snapshot, current candle prefix, no gap/error, matching positions and no
pending/recovery before removing the pause. A verified resting TP is not a pending
mutation. The collector needs no restart for this change. A separate Ubuntu
maintenance window may apply package updates/reboot after trading ownership is
safely stopped; the OS update does not repair this journal conflict.

**Requested reboot-first rollout (November 17, not yet confirmed):** verify a
fresh paused/flat account snapshot and zero pending work first. Confirm the
portfolio's configured PM2 kill timeout is at least 120 seconds and retired
owners remain stopped. Stop the portfolio gracefully, require both owner locks
to disappear, then save that deliberately stopped process list before reboot.
After reconnecting, leave the old owner stopped while pulling/building the fix;
preserve armed local configs and all pause/state files. Start the patched owner
paused, restart the watchdog, and verify new-process health before resuming.
Finally save the intended running process list. Do not clear locks automatically
or combine this rollout with an Ubuntu release upgrade. A failed guard means
stop at that stage and inspect, not continue into the next paste.

## November 12 slow-loop correction — operator confirmed deployed

The operator confirmed healthy/live after recovery on November 12. The initial
restart had left locks from a dead process and caused repeated startup failures;
the operator verified that PID absent, quarantined only those two locks, and
restarted with a **120-second PM2 kill timeout**. Do not treat stale-lock removal
as a normal deployment step. November 17 synced timings remain about three seconds.

**Problem:** Claude's dated log audit reports 9–10 full refreshes per unchanged
pass with two brackets, producing roughly 40–60 second loops. A refresh taking
over five seconds had already expired its own maintenance-reuse clock. A slower
venue therefore caused more requests, not merely slower requests. The audit's
zero recorded exit lateness is limited evidence, not proof of uninterrupted
management or protection. The cause of the external latency increase remains
unknown; an additional position page is an inference until request traces show it.

**Local fix (no strategy, sizing or alert-threshold changes):**

- Start the maintenance-only reuse clock at **completion**, for under five
  seconds within the same unchanged serial pass. New passes, changed books,
  pending work, errors and recovery invalidate it. This does **not** refresh the
  age of any exchange evidence or authorize a trade.
- Read different brackets concurrently; drain failed siblings before releasing
  the owner. Validate and apply receipts serially. Submission, admission,
  protection and cancellation still take their own fresh evidence.
- Overlap account identity with the initial HYPE position fence; overlap the
  existing instrument lookup with the middle account/scope reads. Keep identity
  on every snapshot, all collateral/order scopes, both position fences and their
  matching signatures. With two-page HYPE position reads and one-page scope
  reads, this is five sequential request rounds instead of six warm/seven cold.
  The total reads per snapshot are not reduced by caching account identity.
- Enable SDK connection reuse and numeric rate-limit metadata. No timeouts or
  five-second snapshot/write freshness limits are raised.

**Visibility:** `performance.reads.account` and `.orders` contain dated,
bounded traces: endpoint, phase, page, duration, return code, numeric rate-limit
remaining/limit/reset, total request count and sequential depth. No bodies,
headers, cursor strings or credentials are stored. Depth sums the maximum page
chain per sequential phase; it is not the number of requests. Up to eight
completed order/bracket traces and 128 request rows per trace are retained.
`performance.service` adds the last full-refresh duration, `5000 - duration`
(`refreshBudgetMarginMs`), maintenance-completion headroom and actual account
evidence headroom. The first margin is a comparison with the **old reuse
budget**, not a new safety gate: a negative value does not imply that the
individual account snapshot failed. Status adds one compact account-read line.
All margins are diagnostics at health-write time, never submission permission.
No additional Discord warning threshold is introduced; the existing sustained
latency/account-fault incidents remain in force. Headroom allows earlier manual
inspection without another transient-alert stream.

**Hour-rollover audit:** the owner requests HYPE/BTC 1h candles together after
the ten-second close grace; the 4h reader joins at its own boundary, and daily,
5m-context, 48h-high and seven-day-history maintenance may overlap. Each existing
`LiveCandleSource` already has single-flight and a minimum ten-second retry—it
does not fetch on every tick. Collector repair is globally one page per 30s;
the alarm's daily-kline poll runs every five minutes from process startup, not
necessarily UTC rollover. Their coincidence is possible, **not established as
the cause** of the 10006 responses. The patch adds a portfolio-only, shared
public-kline cooldown after 10006/10016: 20/40/60s on successive rejected waves.
Sibling failures do not multiply that cooldown. No in-loop sleeps or automatic
retry; missing current candles still fail closed. Signed account/order reads
and writes are not paused by this public-only cooldown. Public traces retain
the last 16 calls, concurrency and skipped-backoff count under
`performance.reads.publicCandles`. Other processes are unchanged. Initial
rollover bursts still need measurement; do not claim the venue quota is solved.

**Verification:** the real coordinator on a virtual network, with two brackets
and ten maintenance calls, performs one refresh/nine reuses: **3.68s at 460ms
per request; 7.36s at 920ms**. The former serial read path models a 5.06s
refresh, already outside its start-based reuse window. These are simulations,
not predicted VPS timings. The account-reader fixture independently verifies a
two-page read takes five rounds (2.0s at 400ms), retains every account scope and
rechecks identity. Stale writes, changed position fences, foreign inventory,
failed-sibling draining and concurrent diagnostic isolation are covered.
Existing execution (26), brackets (27), protection (18), setup runtime (32),
main runtime (24), Bybit evidence (25), orders (14), integration (5), account
response, six latency groups and eleven Commander/status groups pass. Both
typechecks and the overview's test/check pass. The dedicated regression is
`scripts/portfolio-slow-loop-tests.ts`; its pinned report is under
`backtests/portfolio-slow-loop-verification/5480d9f4879282a3/verification.json`.
Verified SHA-256 snapshot (with `complete.json`):
`X:\VenzenData\backups\snapshots\reverse-copy\2026-11-12T170255Z-b89380b2`.

**Five-second outage decision — design only:** keep refusing mutations on stale
or unreconciled evidence; never blindly market-close the shared side or cancel
another owner's protection. An already-durable exit remains pending and retries
through the same reconcile/cancel/close sequence once fresh proof returns.
Exchange-resident brackets can act independently; timed lots and software-only
ladder exits cannot be guaranteed during a sustained account/API outage. The
existing faults require operator attention. A future exit-only fast path needs
a separately approved ownership/receipt design; exchange-backed disaster stops
also need safe sibling cancellation/binding and explicit economic approval.
Neither is added here, and no new stop or automatic pause/flatten is introduced.

**Deployment:** prepared for operator-requested commit/push; VPS deployment is
not yet confirmed. Preserve armed VPS
configs, pause files, inventory and receipts. After an approved deploy, restart
the portfolio owner; restart Commander too to pick up the shared status format.
No collector/alarm/watchdog restart is required by this patch. Compare the next
natural two-bracket period with the audit, without forcing a trade:

```bash
jq '{writtenAt,status,error,tickMs,performance,reconciliation,pending,recovery}' \
  data/HYPEUSDT_portfolio_health.json
```

## November 11 write reduction and diagnostics — local, not deployed

**What changes:** the portfolio still evaluates the trend on each policy call,
but saves `lastTrendCheck` only when its blocked flag or reason changes. Its
timestamp now means **last changed result**, not latest evaluation. No portfolio
decision uses that timestamp; the retired ladder owner remains untouched.
Tests confirm 20 unchanged service calls cause zero additional ledger writes,
both flat and with one rung, after initial reconciliation/TP setup. Real minute
cursors still persist. The latch, capital window, high-exit cursor and trading
events still write; **2,900 writes/day is not a measured ceiling**. Production
latency/write reduction requires observation after deployment.

**Errors:** the tick, feed/worker, ladder-input, public-candle and funding paths
now retain sanitized exception messages, codes and stack frames in PM2 stderr.
Status/fill-summary failures use the same logger. Public/settlement API rejection
codes are retained, not response bodies. Known environment secrets, credential
fields, signatures and URLs are redacted; arbitrary request objects are not
serialized. Throttling uses origin, error name/code and a digit-normalized
message prefix, after redaction. A different failure at the same origin logs
immediately; numeric IDs/timings do not defeat throttling. The limit is once per
minute per signature, with suppressed-repeat counts on its next emitted failure.
Memory/output is bounded to 31 specific signatures plus one explicitly marked
overflow bucket; expired signatures make room for new failures. Logging
failure cannot escape into trading. Existing fail-closed behavior, fatal exits,
Discord incident rules and thresholds are unchanged; this adds no Discord sends.
Inspect with `pm2 logs hype-portfolio-live --err --lines 50 --nostream`.
The existing pull script already includes these PM2 logs.

**Not included:** no sizing/entry/exit/stop changes, no terminal-order pruning and
no exchange-resident catastrophe stop. The saved exit-lab rejects tighter
economic stops. Archival must preserve receipt deduplication, attribution and
restart lookups. A future native backup for the existing emergency rule must
resolve the shared-long-side hazard: after a TP fills, software cancel/confirm
alone cannot remove its sibling stop while the owner is offline. Do not add an
unpaired reduce-only stop or choose new timed-lot stop thresholds from this patch.

**Verification:** 44 main-policy/driver cases, 19 feed cases, 7 diagnostic cases
and 10 fatal-path child-process cases pass; project/VPS typechecks pass. No
exchange calls or economic replays. Policy receipt:
`backtests/portfolio-main-policy-verification/f78a3a2dda4cb1f4/verification.json`.
Verified SHA-256 snapshot (with `complete.json`):
`X:\VenzenData\backups\snapshots\reverse-copy\2026-11-11T203556Z-f1c60fd5`.
Deploy only on operator instruction: preserve local config/state/pause files,
build and restart **only the portfolio owner**; no collector/watchdog change is
required for this patch. No state migration, reset or old-owner startup.

## Prior deployment and capital records

Latest operator report, **October 26, 2026 (Europe/Oslo report date):** deposited
**5,249.2517517 USDT** into hypehedgeguy, UID 555249668. Reported post-deposit
equity is **$23,593.87 with one open position**. Exact transfer UTC, transaction ID,
free collateral and position details were not provided; no independent exchange
query was made. Record this as an **external capital contribution, not trading
P&L**. Do not reset realized P&L, strategy state or historical replay seeds.
No configuration, sizing or live controls changed for this accounting note.

The operator's October 25 pasted health confirms AA01 sizing loaded in live mode,
healthy, reconciled at **01:08:33.712 UTC**, with 113.55 HYPE long, no pending work
or recovery. Entries were paused then. The newer synced **October 27 08:32:35 UTC**
snapshot has entries armed but is degraded by `minute_feed_gap`: all owners flat,
no pending work/recovery, equity/free $23,296.70. The fix below is not yet confirmed
deployed. Neither snapshot is a current exchange query.

Historical activation, 2026-10-11: operator-confirmed **live and armed** on hypehedgeguy.
The pasted health snapshot, with reconciliation at 11:37:06 UTC, shows mode live,
entries true, healthy, long/short quantities zero, no pending/recovery/error,
equity $19,045.56 and tick 11.969s. Watchdog dry-run reports no incidents.
This confirms activation, not a production trade or an incident-free history.
The earlier observe snapshot verified repeated evaluation of all setup builders.
Trading rules live
in [the maintained overview](live-strategy-overview-2026-09-25.md#operational-live-config-explained).
This page is the operational procedure, not a second strategy definition.
Initial cutover instructions below are retained for reference; do not repeat
initialization or restart old owners after the completed activation.

The combined-loop check passes: three setup slots plus the main ladder share the
simulated hedge account; the maker TP owns only the main quantity; a setup exit
still executes while entries are paused; outgoing collateral remains reserved
through its minute, including a restart. This is wiring evidence, not a full
historical portfolio replay or a live venue-fill guarantee.

## October 27 invalid-minute repair — prepared, not deployed

**Incident:** the 07:37 and 07:38 UTC HYPE candles were stamped received
783–788ms before their close. Four raw rows (two copies per minute) were rejected
by the portfolio. The collector's repair scan counted those records as present,
reported zero missing minutes, and never fetched usable replacements. At the
08:32:35 snapshot, 53 later minutes waited behind that gap. The earlier L2 timeout
fully closed 168.17 HYPE at 06:17:12 UTC; it is not an outstanding position.

Bybit timestamp-window errors and Binance timeouts also occurred. Account reads
subsequently recovered. The operator's clock check was synchronized, with no
time-sync journal entries in the incident window; the timing trigger is still
unknown. This patch fixes the persistent repair blockage, not NTP or API latency.

**Patch:** publication-tagged one-minute rows must satisfy the portfolio's
source/identity, numeric candle and receipt/close clock rules to suppress repair.
Apply that check both when finding gaps and after the REST request, so an invalid
concurrent row cannot cancel its replacement. Legacy price-only coverage and
five-minute handling are unchanged. Raw data is preserved; valid REST replacements
are appended to `data/candle-repairs/` with their actual new availability time.
No historical publication is invented. Trading validity checks, sizing, state,
signals and Discord alert thresholds are unchanged. Real gaps still alert.

**Verification:** test suites and the HTML test mode were skipped at the
operator's explicit request. Production typecheck, diff review, HTML regeneration
and freshness check only. Recovery after deployment is not yet observed.

**Deploy:** pause portfolio entries; preserve VPS-local configs and state; pull
and build, then restart **`bybit-collect` only**. Leave `hype-portfolio-live`
running: it already consumes appended repair rows. The repair worker runs at
startup, then cycles streams every 30 seconds (about six minutes per full cycle).
Wait for fresh repair health and portfolio health, current feed `through`,
`gapAt:null`, no loader/policy error, healthy account reconciliation and no recovery.
Then guarded Discord `-resume`, `-status`, and `pm2 save`. If still degraded,
retain the pause and inspect the reported cause; do not rewrite candles, clear
state, reseed the cache or replay expired entry windows. No automated VPS action
was performed here.

## October 25 ADX sizing

See [verification, capital limit and remaining evidence gaps](portfolio-adx-sizing-2026-10-25.md).
Explicit profile `AA01-PA07-3x-L2-R5-2x-others-1.3x-v1`: PA07 $20k,
L2/R5 $13,333.33 each, SF08/CRSI $8,666.67 each, R3 $13k; ladder unchanged.
The previous `PAL02-PA07-3x-others-1.3x-v1` meaning is preserved: L2/R5 are
$8,666.67 there. [October 23 evidence](portfolio-selective-sizing-2026-10-23.md)
is historical, not the new allocation. Missing field means baseline
`HS01-base-v1`. Repository config stays disabled/observe and baseline-sized.
There is no deployment, automatic config migration, equity compounding or
position top-up in this commit. The historical HTML chart remains baseline.

**Capital:** all owners at maximum need about $22,464 before extra stop-risk
reserves. The October 26 reported equity is about $1,130 above that estimate;
this is not free collateral or guaranteed admission headroom, especially with
open-position P&L and extra reserves. Existing capital guards
refuse new entries/adds, without changing old quantities or forcing a close.
An invalid profile fails closed for new risk but leaves owned exits serviced.
Commander refuses resume if config and running profile do not match.

### Sizing cutover

Only the operator runs this on the VPS. Do not start any retired owner or run
`--initialize-flat`. Protect pending fills and current inventory throughout.

1. `cd /opt/bybit-rev`; `git status --short`. Preserve all VPS-local armed
   config and pause/state files. This release does **not** change
   `portfolio-live-config.json`; stop if pull would overwrite unrelated local work.
2. `touch portfolio-pause` (or Discord `-pause`). Wait for fresh healthy status,
   `entryEnabled:false`, no recovery, no unconfirmed mutations/reservations or
   active exits. Reconcile current exchange quantities/open orders. Confirm
   existing maker/bracket protection, if any; old-size positions can remain.
3. `git pull --ff-only`, then `npm run build` as separate commands; stop on any
   error. Do not restart old services. Backup config before changing only the
   sizing field:

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f portfolio-pause
jq -e '.expectedAccountUid == "555249668" and .exchangeLeverage == 25 and
  .enabled == true and .mode == "live" and .entryEnabled == true and
  ((.sizingProfile // "HS01-base-v1") as $p |
    ["HS01-base-v1", "PAL02-PA07-3x-others-1.3x-v1", "AA01-PA07-3x-L2-R5-2x-others-1.3x-v1"] | index($p) != null)' portfolio-live-config.json >/dev/null
jq -e '(now*1000-.writtenAt < 30000) and .status == "healthy" and
  .entryEnabled == false and .error == null and .recovery == null and
  .monitor.pendingMutations == 0 and .monitor.reservations == 0 and
  .monitor.activeExits == 0 and (all(.pending[]; .resting == true))' data/HYPEUSDT_portfolio_health.json >/dev/null
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-sizing.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq '.sizingProfile = "AA01-PA07-3x-L2-R5-2x-others-1.3x-v1"' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
pm2 restart hype-portfolio-live
pm2 restart commander hype-health-watchdog
)
```

4. Leave pause in place until the **new process** has fresh healthy health,
   expected profile/tickets, synchronized quantities, no unresolved work and
   verified protection. Use the following read-only view; compare its start time
   with your restart and its quantities against Bybit:

```bash
jq '{ageSeconds:((now*1000-.writtenAt)/1000),processStartedAt,status,error,
  sizingProfile,tickets,entryEnabled,reconciliation,pending,recovery,
  owners:.monitor.owners,reservations:.monitor.reservations,
  activeExits:.monitor.activeExits}' data/HYPEUSDT_portfolio_health.json
npm run watchdog -- --once --dry-run
```

5. Only after accepting that evidence: Discord `-resume`, then `-status` for
   armed acknowledgement and the selected profile. No unconditional `rm` of
   pause/recovery/state files. `pm2 save` preserves the intended process list.
   First L2/R5 fill should show actual rounded notional near $13,333, not a top-up
   to existing positions. Record the effective UTC restart/profile acknowledgement
   with the retained pre-change config. Keep SA01's old forward registration
   immutable; do not pool changed sizing into its frozen allocation result.

### Compatible rollback

Pause entries and drain pending work as above. On **this or a later compatible
build**, change only `.sizingProfile` to `"PAL02-PA07-3x-others-1.3x-v1"` (the
previous selection), or `"HS01-base-v1"` (original tickets), restart the portfolio,
confirm fresh health/protection and intended tickets, then guarded resume.
New entries return to old sizes; existing larger positions and submitted
obligations keep their actual quantities and exits.

**Do not roll back the binary below support for any sizing profile in its state,
including terminal history.** The October 23 binary does not know AA01 tags.
Do not edit tags, resize state, reset receipts or restore a
stale config/state backup to bypass this. A binary rollback needs a separately
reviewed compatible transition. Default legacy owner stops remain in force.

## October 20 execution-latency correction — local, not deployed

**Problem:** the October 18 PA07 timeout was due at 12:01:00 UTC but filled at
12:01:54.372. Its close intent was recorded at 12:01:54.104: almost all the
delay preceded submission, rather than waiting for Bybit to fill. The composed
owner repeatedly reread the same account and protections inside one pass.
Sampled healthy status medians were 12.8s with no structural bracket, 30.7s
with one and 47.1s with two. The old single-ladder owner did not have this
multi-controller servicing path.

**Correction, strategy rules unchanged:**

- Share successful, unchanged maintenance checks only inside one serial loop
  and for less than five seconds, including read time in that version
  (**superseded by the November 12 completion-clock correction above**). Inventory, receipt,
  reservation or exit changes, pending evidence, recovery, errors, expiry and
  a new loop prevent reuse. Admission, submissions and cancellations still
  perform fresh validation; this is not permission to trade on cached evidence.
- Run independent TP/SL read requests concurrently, but keep exchange writes
  and receipt application serial and retain the full identity/receipt checks.
- Record due setup exits before slow reads; service exits first, before queued
  entries and again before the loop finishes. The existing cancel/reconcile/
  residual-close path still applies. No earlier strategy exit or wider entry
  window is introduced.
- Deliver Discord start/fill messages outside the trading loop, one at a time.
  Preserve saved notification IDs and receipt-derived PnL. Allow at least 5s
  between successful deliveries and 60s after failure; no per-tick retry storm.

**What to watch:** status/Commander now show account-read time, protection-read
time, refresh/reuse counts and maximum setup-exit lateness. The health file
adds `performance`, including funding-read time. These are measured durations,
not a promise that future API calls or market fills meet a fixed latency.

One watchdog incident, `portfolio_execution_delayed`, warns for loops over 10s
sustained for 60s, or setup exits at least 30s overdue. It becomes critical for
an exit at least 60s late, or loops over 30s sustained for five minutes.
Warnings retain the watchdog's two-sample activation; clearing needs 60s of
healthy owner measurements plus its two healthy samples. Existing reminders
remain 4h for warnings / 30m for critical incidents. Data, ownership and pending
receipt faults retain priority; suppressing a secondary latency message does
not falsely clear its incident. No alert automatically pauses or trades.

**Verification:** the composed two-bracket simulation performs one account
snapshot and one observation per bracket on an unchanged pass. Focused checks
cover expiry, external fills after reuse, unresolved receipts, due-intent order,
restart/ownership races and notification backoff/lifecycle. This proves reduced
duplicate work, not a live millisecond result. Existing strategy replay evidence
is unchanged.

Deploy only after review/commit, preserving VPS-local configs and all state.
Pause entries, build, restart **`hype-portfolio-live` and
`hype-health-watchdog`** (owner timing plus alert reader); Commander needs no
restart unless its own deployed build differs. Do not start retired owners.
Require fresh paused health, matching account inventory/protection and no
recovery or unresolved mutation before resuming. Observe the next natural
entry/exit and compare:

```bash
jq '{writtenAt,status,error,tickMs,performance,reconciliation,pending,recovery}' \
  data/HYPEUSDT_portfolio_health.json
npm run watchdog -- --once --dry-run
```

Do not force a test trade or increase freshness/alert limits to make latency
appear healthy. In this October version a long read could itself prevent reuse;
the November 12 correction above removes that amplification without widening
exchange-evidence freshness.

## October 12 add expiry repair

The first eligible add repeatedly cancelled its maker TP and then failed because
the approval or its underlying account/price evidence had expired. The local
repair obtains fresh evidence and reruns the unchanged exit/add gates after
terminal cancellation, retaining the original inventory identity. A fill during
cancellation cannot become a new ladder. Freshness is checked again after the
final account read, immediately before entry submission; the five-second bound
is unchanged. Only genuinely unsubmitted reservations are released on failure.

The shared loop now attempts exit/TP servicing even if an add throws. A durable
state-write failure still stops trading instead of attempting repair orders.
Missing/unknown exchange evidence can still delay protection; this is not a
guarantee of uninterrupted TP coverage or execution.

Deploy only a reviewed committed build, preserve the VPS-local live config and
`portfolio-pause`, and restart only `hype-portfolio-live`. Do not initialize state
or restart old owners. Before resuming, verify fresh paused health, matching
exchange/owned quantity, no recovery/unresolved mutations, and one correctly
sized reduce-only TP. After resuming, check the next naturally eligible add:
one new rung or an explicit valid gate, no repeated identical TP cancellations,
and the target resized to the remaining main quantity. No forced test trade is
required. The repair does not change sizing, strategy gates, targets or alarms.

## October 12 candle journal catch-up repair

The old loader read only the last 1 MB of each journal on startup. Once those
bytes no longer contained the first minute after the pinned bootstrap, the
worker could never join its historical prefix to the live feed. The synced
main journal's 1 MB tail began at October 10 14:48 UTC, after the required
12:51 UTC minute; the missing bridge was present earlier in the same file.

The loader now scans local journals from the beginning once, discards rows
before the bootstrap overlap, then resumes at a byte cursor. Reads use 256 KiB
chunks and at most 8 MiB per file per refresh; no full-file buffer or REST
backfill. Unchanged complete files are only stat'ed. Incomplete records wait
for their newline; rotation/truncation restarts the scan. Valid future-dated
publications wait until their recorded availability and are not silently lost.
Consumer observation time remains the availability of newly ingested history.
Gaps, conflicts and the existing pending-buffer limit still fail closed.

Read-only verification joined all **2,499 minutes** from October 10 12:51 UTC
through the synced journal's October 12 06:30 UTC cutoff in five bounded passes,
with zero pending candles/conflicts. The 19 feed tests, seven feed-health groups
and both production typechecks pass. No strategy, account, bootstrap, candle
file or alert threshold changed, and no exchange calls were made.

Deploy with entries paused, preserve live configs/state and restart only
`hype-portfolio-live`. Do not initialize or regenerate the bootstrap. Inspect
`feed.loader.bytesRead` and `unreadBytes` for catch-up progress, then require a
current `feed.health.through`, `gapAt:null`, no loader/policy/input error and
fresh healthy paused account reconciliation before resuming. A real missing
candle must remain blocked; do not clear an incident by bypassing that check.
Verify the remaining quantity and correctly sized reduce-only TP on Bybit.

## October 13 first trades review

The [operator report](portfolio-first-trades-2026-10-13.md) reconciles all 100
execution receipts and extends the setup replay through October 13 12:04 UTC.
The repaired ladder added twice, resized its TP, then closed at its 48h-high
rule. Repeated add-approval expiry and TP cancel/recreate churn did not recur.

Outstanding: SF08's 04:01 UTC signal appears with original collector publication
times but disappears when catch-up history is marked observed at the October 12
restart (`late_context`). This is reproduced on a prefix ending before entry,
not inferred from the trade outcome. The correction is included in the October 13
release below; deployment is unconfirmed. Brief missing-input snapshots and five
API rate-limit errors also remain.

October 13 notification update, **deployment unconfirmed**: filled orders show average price
and fees; closes show receipt-derived net realized PnL including allocated entry
and exit fees, excluding funding. Entries explicitly say PnL is not realized.
Child-fill intents sharing an exchange order are grouped; delivery preserves
the existing notified-link file (the October 20 patch makes it asynchronous).
No old message
backfill, account writes, strategy or alert thresholds are changed.

## October 13 SF08 restart-history correction — deployment unconfirmed

The worker now keeps **collector publication and worker observation separately**.
SF08/PA07 structure is rebuilt with original publication times; an entry still
requires every dependency to have been observed by its original entry boundary.
A restart no longer labels all historical formation bars as late. Genuine late
collector/repair publications, missing data and entries whose window passed
remain blocked. Bootstrap prices remain modelled warmup, not live receipt evidence.

The [isolated release incident regression](../../backtests/portfolio-sfp-restart-fix/23e39be977aacd43/verification.json)
reproduces the old miss and restores the October 13 04:01 SF08 through the actual
production source cache, with the replay's exact signal ID, stop and target.
The post-restart PA07 publication also remains identical. Synthetic checks cover
late worker inputs, late repairs, future data and no historical catch-up entry.
The feed, remaining-source and lifecycle suites pass; the existing feed parity
check matches 86,395 aggregate bars, 122,146 indicator features and 104 main features.
The staged release (excluding unrelated working-tree research changes) also
passes the full build, VPS typecheck, restart/PnL regressions and HTML checks.

No detector thresholds, sizing, slots, bracket policy, entry windows, shared
capital rules or indicator receipt clocks change. No account/state/collector
files are edited. The cache uses one extra numeric timestamp per minute (about
8 MB per million minutes), with no extra exchange calls or per-tick rebuild.

When deployment is authorized, use the existing paused-entry maintenance flow
and restart only `hype-portfolio-live`. Preserve configs, notified-link state,
positions and the pinned bootstrap; **do not initialize or replay missed entries**.
Confirm `feed.health.structuralClock` is
`source_publication_with_worker_observation_gate`, feed catch-up is complete,
and account/protection health is current before resuming. A new build does not
retroactively open the missed October 13 trade.

## Preconditions

- Account UID 555249668, HYPE hedge mode, both sides 25x, cross margin. The bot
  never changes leverage or account mode. Unsuffixed BYBIT credentials only.
- Old main/SFP/HL-short trading owners stopped; both accounts flat with no
  unresolved orders. Keep `bot-pause` and `lawbster-sfp-pause`.
- Preserve VPS-local `sfp-live-config.json`, `bot-state.json`, `.env` and both tiny
  probe reports. Do not reset/stash-drop them to make a pull succeed.
- Only deploy a reviewed commit. `git status --short` before pulling; reconcile
  any local file also changed by that commit. No `git reset --hard`.

## 1. Transfer the existing bootstrap once

From local PowerShell, after creating `data/portfolio` on the VPS:

```powershell
scp backtests/portfolio-feed-bootstrap/88cd5182ee20dd09/hype-warmup.jsonl.gz deploy@46.225.80.0:/opt/bybit-rev/data/portfolio/hype-warmup.jsonl.gz
```

The 24,505,646-byte packet is historical warmup, not historical live evidence.
Expected SHA256:
`b57af6877889cb63e148ff6f92e78f6cfd06a475e6bc1825b215d0c2f5f8fdd8`.
Do not regenerate it or commit the dataset. Continuous local collector/repair
minutes must bridge its Oct 10 12:51 UTC end to the present. A gap is a blocker,
not permission to fill candles from the future. A much later deployment may need
a one-time verified bootstrap extension; copying only the most recent tail is
not enough if it no longer spans that gap.

## 2. Build and read-only preflight

After the release commit is pulled, run as deploy in `/opt/bybit-rev`:

```bash
npm run build
node dist/bot/portfolio-live.js --preflight
```

Require correct UID, flat long/short, zero orders, no full-side protection,
expected equity and `bootstrapHashMatches:true`. `readyToArm:false` is deliberate.
The main config content hash ignores whitespace/line endings; semantic drift
blocks startup. Do not replace the pin just to bypass a mismatch.

October 11 preflight correction: account-info responses may omit the top-level
server timestamp (as documented by Bybit). Only that endpoint permits omission;
the request and whole snapshot still expire after five seconds, and any supplied
timestamp is checked. Startup/preflight failures now emit a sanitized endpoint
and reason, not a generic stop message. No trading rules or enable flags changed.

## 3. Observe only

Back up config/state to `$HOME` first. Then:

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f bot-pause
test -f lawbster-sfp-pause
touch portfolio-pause
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-observe.$(date -u +%Y%m%dT%H%M%SZ).json"
cp bot-state.json "$HOME/bot-state.pre-portfolio.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq '.enabled=true | .mode="observe" | .entryEnabled=false' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
pm2 start dist/bot/portfolio-live.js --name hype-portfolio-live --kill-timeout 30000 -- --initialize-flat
pm2 restart hype-health-watchdog
pm2 save
)
```

First initialization requires flat saved legacy state and imports its risk/latch/
cooldown memory. It does not edit that file or import any positions. Observe mode
refuses every exchange write, even with a stray flatten signal. Do not run a
second copy with `--once` while PM2 owns its locks.

After warmup, paste these compact checks:

```bash
jq '{ageSeconds:((now*1000-.writtenAt)/1000),mode,entryEnabled,status,error,tickMs,reconciliation,pending,recovery,feed,mainInputs}' data/HYPEUSDT_portfolio_health.json
npm run watchdog -- --once --dry-run
```

Healthy observing must show mode observe, entries false, a current heartbeat,
flat reconciled quantities, no pending/recovery, current continuous minute
coverage, and healthy main sources. Review actual tick/receipt latency before
arming: long API cycles can miss one-minute entry windows. Startup-only freshness
is not enough; verify after warmup and across a subsequent minute boundary.

## 4. Shared-book acceptance and paused live start

`scripts/portfolio-joint-receipt-parity.ts` reconstructs the sealed combined
ladder/setup/MACD book using the production lot ledger. Evidence:
`backtests/portfolio-joint-receipt-parity/ef58d80524e4f355/verification.json`.
In each TP model it reconciles all 406,851 minute-close equity marks and every
monthly total; 7,385 / 7,201 receipts and 6,073 / 5,965 decision groups match.
At $19,047.16 seed capital, no archived admission changes. Rechecking with the
live cash mark after observed exits, while retaining outgoing collateral,
also changes no approval (minimum standard-path headroom $6,116.58).

This closes the shared-account receipt/capital composition check. Together with
the source/allocator parity and assembled-loop tests, it supports proceeding to
a **paused live-mode check**. It does not claim a fresh full-history run of the
live main-policy detector, an asynchronous exchange simulator, guaranteed fills,
or liquidation safety. Signals/main actions in this audit are sealed inputs;
the known stress-path risks in the builder handoff still apply. Do not describe
this as a new profitable strategy result or add it to the archived earnings.

No new daemon code was required; an operator already running `a18e5f3` need not
pull/build again for this step. Keep old owners stopped. Run as deploy:

```bash
(
set -euo pipefail
cd /opt/bybit-rev
test -f bot-pause
test -f lawbster-sfp-pause
test -f portfolio-pause
test ! -e portfolio-flatten
jq -e '.enabled == true and .mode == "observe" and .entryEnabled == false and
  .expectedAccountUid == "555249668" and .initialEquity == 19047.16' portfolio-live-config.json >/dev/null
jq -e '(now*1000-.writtenAt | . >= 0 and . < 30000) and
  .uid == "555249668" and .status == "healthy" and .mode == "observe" and
  .entryEnabled == false and .error == null and .recovery == null and
  (.pending | type == "array" and length == 0) and
  .reconciliation.longQty == 0 and .reconciliation.shortQty == 0 and
  (now*1000-.reconciliation.at | . >= 0 and . < 15000)' data/HYPEUSDT_portfolio_health.json >/dev/null
cp portfolio-live-config.json "$HOME/portfolio-live-config.pre-live.$(date -u +%Y%m%dT%H%M%SZ).json"
TMP="$(mktemp ./portfolio-live-config.json.XXXXXX)"
jq '.mode="live" | .entryEnabled=true' portfolio-live-config.json > "$TMP"
mv -- "$TMP" portfolio-live-config.json
pm2 restart hype-portfolio-live
pm2 save
)
```

The pause file still blocks every entry. After warmup, inspect:

```bash
jq '{ageSeconds:((now*1000-.writtenAt)/1000),processStartedAt,uid,mode,
  configuredEntryEnabled,entryEnabled,status,error,tickMs,reconciliation,
  pending,recovery,mainInputs,feedError:.feed.health.policyError,
  gapAt:.feed.health.gapAt}' data/HYPEUSDT_portfolio_health.json
npm run watchdog -- --once --dry-run
```

Require a **new process identity**, `mode:live`, `configuredEntryEnabled:true`,
effective `entryEnabled:false`, fresh healthy/flat reconciliation, no pending or
recovery, no feed/main-input error and a clean watchdog before removing the
portfolio pause. Do not remove the legacy pauses. That staged check passed;
the operator then removed only `portfolio-pause` and returned the live/armed
snapshot recorded above. No further restart or activation is required.

## Controls and recovery

- `touch portfolio-pause`: entry pause, exits continue in live mode.
- `touch portfolio-flatten`: persistent all-owner drain, also pauses entries.
- `rm portfolio-pause`: only removes the pause; cannot enable a disabled config.
- `touch portfolio-regime-arm`: explicit reset of the daily red/green breaker
  only. It does not clear damaged-regime or transaction recovery.
- Configuration changes require restarting the new owner. Never switch to observe
  while it holds inventory; observe startup requires flatness.
- Commander migration is operator-confirmed deployed on October 11. Default/HYPE
  commands target the portfolio exclusively (table below). Old rung-size and
  Discord regime overrides are refused for HYPE.
- Unknown fills/child ownership: keep entries paused, inspect Bybit and the
  checksummed ledger. Never delete state/locks to clear an incident.
- After a crash a lease may need manual recovery: verify the exact recorded PID
  is dead, PM2 owner stopped and no other writer exists before removing that exact
  stale lock. No automatic stale-lock stealing.
- Rollback to old owners is **flat-only** after all portfolio child/entry orders
  are terminal. Stop the portfolio, disable its takeover config, reconcile old
  flat state and actual account, then explicitly choose which legacy owner to
  restart. Never start the old bot over virtual portfolio inventory.

Collectors keep running. Maker-TP shadow for the retired main can be stopped
after cutover; the portfolio watchdog does not interpret its old heartbeat.

## Discord controls and status (October 11)

Operator-confirmed after deployment: Commander acknowledged pause/resume and
reported entries armed, healthy, flat with no pending work at 13:01:26 UTC.
The subsequent locally synced 13:10 UTC health is separate dated evidence.

The existing command channel is still the access boundary. Anyone allowed to
post there can issue these commands; keep it private. No new credentials or
process are needed. Commander writes signals only; the portfolio remains the
sole exchange writer.

| Discord command | Effect |
|---|---|
| `-status` | Read the latest portfolio health: ladder depth, three slots, MACD short, owner quantities/cost/estimated PnL, protection, deadlines, gates and health |
| `-pause` | Save `portfolio-pause`; no new entries/adds once checked, exits keep running. Already-submitted orders may still fill |
| `-resume` | Remove only `portfolio-pause`, after fresh healthy live/account evidence, enabled config, no active drain/exit, and no pending mutation/reservation |
| `-flatten` | Save pause first, then persistent `portfolio-flatten`: drain **all owners**, including late fills; leave entries paused |

Each accepts `hype` or `portfolio` as its optional argument. `-close hype`,
`-close portfolio` and the old `-closeladder` alias now flatten **the whole
portfolio**, not only main rungs. `-help` explains this scope. Explicit SUI/FART
commands retain their separate legacy routing. There is no HYPE fallback to old
files if the portfolio config/health is absent or invalid.

Replies acknowledge a **saved request**, not an exchange fill or an already
completed pause. Check `-status` afterward. Flatten still needs a running owner
and a reachable venue; if it is stalled, inspect Bybit directly. No command
restarts a dead owner, clears recovery, enables a disabled config, or touches
`bot-pause` / `lawbster-sfp-pause`. Do not remove those old pauses.

Resume requires health <=30s old and account evidence <=60s old. Resting
protection is not treated as an unfinished mutation; open transactions and
reservations block resume. A valid monitor schema is required, so updating only
Commander will not enable resume over the older owner build. A pending flatten
file or active exit prevents resume. Commands older than 90s (or future-dated)
are rejected rather than replayed; startup skips the existing channel history.
Polling is serial to avoid duplicate execution during slow Discord replies.

The same read-only summary is available without Discord or a new daemon:

```bash
node dist/bot/portfolio-status.js
pm2 logs hype-portfolio-live --lines 45
```

The owner prints once a minute, plus changes to positions, receipts, protection,
mode and health. This uses the existing snapshot; **no additional exchange reads
or trading decisions**. Gates are the actual tick results, not parallel
recomputations. Realized PnL is the portfolio ledger since activation, net of
trading fees and before separately shown funding; it does not import the old
ladder's startup PnL. Unrealized PnL uses last bid/ask before exit fees. Exposure
is entry cost, not margin or a live mark. Protection means last verified; stale
health/account evidence is marked, not silently substituted with old state.
Timed/indicator positions without a price stop are labelled as such by design.

Deployment of this observability/control update does not change strategy rules.
Preserve the armed VPS-local configs. Build/test before restarting. Pause entries,
wait for fresh health with no non-resting pending transactions, reservations,
recovery or active drain, then restart **only `hype-portfolio-live` and
`commander`**, never the old owners. Verify fresh owner health/status and the
new Commander online message. Test `-status` and `-pause`, then `-resume` only
when ready to re-arm. **Do not test `-flatten` against real positions unless
you actually intend to close them.** Keep the watchdog/collectors running.

Local checks: `npm run test:portfolio-commander`, build and VPS typecheck. The
control tests use temporary files only, not the real command channel or venue.

## October 15 high-input rollover correction — local, not deployed

The October 15 console contains 185 high-only degraded snapshots, all at seconds
0–6 of a minute. The separate 48h-high reader briefly lacked the newest closed
minute, while the worker feed and 14-day entry context were healthy. Status then
retained that sample until the owner finished another roughly 30s loop. The
old “missing inputs: none” line covered only overextended-entry inputs.

- Reuse the one-second, single-flight refresh pump for **public 1m high-context
  candles only**, independent of owner REST work. Stop it when the owner shuts
  down. The reader still avoids requests for complete windows and retains its
  10s retry throttle; this is not one exchange request per second.
- For less than 10s after minute rollover, classify `high_minute_rollover` as a
  timing delay only if the prior 2,880-bar window validates, exactly the newest
  bar is missing, and there is no fetch error. `healthy`/`decisionReady` remain
  false: no stale-window fallback and no late-entry or exit-window extension.
- Older gaps, malformed bars, fetch errors and missing latest bars beyond that
  grace retain the fault path. Other faults still take priority. Existing
  sustained-fault/watchdog thresholds are unchanged.
- `mainMissingInputs` lists the main health check's actual missing inputs;
  `mainContext.high` exposes coverage, timestamps, refresh pending/error and
  timing classification. Console/Commander show a separate **Ladder 48h high**
  line. SF08 and the other setup policies are unchanged.

Offline checks cover rollover/recovery, holes/invalid bars, API failure, the
unchanged 30s high-exit decision window, refresh without owner ticks, shutdown,
watchdog classification and status. No historical strategy retuning or exchange
writes. This does not optimize the owner's remaining REST latency.

On deployment, update/restart only `hype-portfolio-live`, `hype-health-watchdog`
and `commander`, following the existing pause/reconcile procedure. Keep collectors
running and old owners stopped. Observe several minute boundaries, not just one
healthy snapshot:

```bash
jq '{status,error,degradation,mainMissingInputs,high:.mainContext.high,tickMs}' data/HYPEUSDT_portfolio_health.json
```

## Feed refresh and alert classification (October 11)

Operator-confirmed deployed: the 13:01:26 UTC status shows an 11.7s tick with a
952ms feed snapshot, no gap and no feed fault. This does not prove historical
ladder-context readiness; the separate recovery correction below is pending.

The synced 12:34:57 UTC health shows a 11,739ms tick, no pending orders or
recovery, and a feed snapshot rejected for freshness. The setup stage completed
5,349ms before health publication. The old worker refreshed only on owner
requests, so serial exchange work could outlast its five-second snapshot budget.
This is a real temporary inability to use those inputs, not proof of bad candles.

The read-only worker now refreshes autonomously one second after each completion,
single-flight, independently of owner REST work. Unchanged journal files are only
stat'ed and existing feature caches are reused; no extra Bybit calls or daemon.
Health sampling occurs after awaited funding work, using a current clock.
Snapshots must still be at most five seconds old and in the current decision
minute. Candle availability, gaps and source errors remain checked; a heartbeat
does not make stale candles tradable. No sizing, entry, exit or cooldown rule is
changed, and the owner never waits for a worker refresh to service exits.

Health, console and on-demand status separate transport freshness from data
faults. `feed.diagnostics` records snapshot time/age, received time, required
decision minute, candle-through time, gap and fault. `degradation` maintains
separate fault and feed-delay clocks.

| Condition | Watchdog treatment |
|---|---|
| Refresh delay / minute rollover / bootstrap under 60s | Visible in health/status; no feed-delay incident yet; dependent decisions still fail closed |
| Timing-only delay lasting at least 60s | `portfolio_feed_delayed`, warning; subject to the existing two-sample warning lifecycle |
| Timing-only delay lasting at least five minutes | Same incident escalates to critical |
| Worker failure/exit, invalid worker clock, or recovery | Critical `portfolio_degraded`, without the timing grace |
| Candle gap, loader/policy/input error, account/execution error | Critical degradation after the existing 60s sustained-fault threshold; never downgraded to a timing warning |

Missing owner heartbeat, identity/config mismatch and unconfirmed transactions
retain their separate checks. Independent exits remain serviced by the running
owner; feed-dependent exits still require valid inputs. The watchdog remains
alert-only. Old health schemas retain conservative critical handling.

For subsequent deployment, keep armed VPS-local
configs preserved, entries paused and pending mutations/recovery/drain clear.
Build before restarting `hype-portfolio-live`; verify fresh health, then restart
`hype-health-watchdog` to load the new classification. Also restart `commander`
when its control/status code changes. Keep collectors running and never
restart retired owners. Inspect the following before re-arming, then check a
subsequent setup publication window (not just one healthy tick):

```bash
jq '{ageSeconds:((now*1000-.writtenAt)/1000),status,error,tickMs,degradation,feed:.feed.diagnostics,reconciliation,pending,recovery}' data/HYPEUSDT_portfolio_health.json
npm run watchdog -- --once --dry-run
```

Local checks: `test:portfolio-feed-health`, `test:portfolio-feed`,
`test:portfolio-setup-runtime`, Commander/watchdog regression tests and both
production typechecks. The worker test holds the owner quiet for 6.5s and verifies
fresh snapshots continue without requests; stale/current-minute rejection and
fault priority are tested separately. No live test orders are needed for this fix.

## Historical-context recovery (October 11, deployed)

Operator-confirmed at **2026-10-11 13:33:12 UTC** after deploying `3651c4a`:
live, entries armed, healthy, all owners flat, no pending work/recovery,
14-day history **4,032/4,032**, no missing inputs. The missing-context gate
cleared; normal trend/damaged-regime blocks remained. This is dated operator
evidence, not a continuous health claim. The compact current rule map is the
[tabbed operator guide](live-strategy-overview.html).

The operator's new startup log stops at four pages with `backfillStop=api_error`.
Synced health around 13:10 UTC still reports `overextended_context_unavailable`
despite a ready minute feed. Historical initialization returned normally after
an interrupted backfill; the portfolio marked it prepared, while later refreshes
checked only six hours and fetched the newest 200 five-minute candles. This
could leave the required 14-day history incomplete without a health incident.
The log alone does not distinguish an API rejection from a local request/startup
timeout, or identify all failed entry sub-checks.

The correction is input recovery/observability only, not strategy tuning:

- Startup keeps its existing seed and hydration behavior. Background recovery
  targets the configured 14-day requirement (4,032 closed 5m bars); existing older
  seed/fetched rows are retained. Portfolio RSI/CRSI still come from the canonical
  minute worker, and S/R uses its unchanged configured map window.
- Incomplete initialization remains visible. With recent context healthy, a
  background request fetches one page ending at the first missing historical
  candle. Successful partial repairs resume after 10s; failed/no-progress repairs
  retry after 30s, then 60s, 120s, 240s, capped at 5m. Healthy history stops repair.
  Recent-candle refreshes take priority. No repeated seed reload or exchange
  account/order calls are added.
- Requests share the existing single-flight ownership. A timed-out request must
  settle before another can start. Late results are checked against the request's
  start time; a candle that was forming then is not silently treated as final.
  The order-management loop never awaits repair.
- The original entry predicate is unchanged and shared with diagnostics. Health
  now checks the full required history and fresh-entry inputs, so six healthy
  hours cannot conceal missing 14-day coverage. Sustained missing history uses
  the existing critical input-fault path, not the refresh-delay warning path.
- `mainContext` in health reports coverage, first missing timestamp, original
  hydration result/error, request status and repair backoff. `overextended`
  shows current missing inputs and RSI/CRSI; `report.add.decision.entryContext`
  records the exact values/checks used by that add decision when evaluated.
  Console/Discord status shows required versus available bars and retry details.

Local verification reproduces interrupted startup, interior gaps, no progress,
late completion, single-flight ownership, exponential retry, healing and the
unchanged entry predicate. Existing context-manager and main-policy tests are
reused. Deployment is confirmed above; strategy thresholds and sizing are unchanged.

For a future redeployment, after build and the usual paused-entry/pending-work preflight, restart only
`hype-portfolio-live` for recovery and health reporting. Restart `commander` too
to load the richer Discord formatter. The already-deployed watchdog understands
the existing critical input-fault classification; it needs no new rule.
Do not restart the old owners or bypass the gate. Check:

```bash
jq '{status,error,mainInputs,mainContext,entryCheck:.report.add.decision.entryContext}' data/HYPEUSDT_portfolio_health.json
```

Expect `mainContext.coverage.healthy=true`, 4,032/4,032 bars, and no missing
overextension inputs after recovery. Normal trend/damaged-regime blocks may
remain. Recovery has no guaranteed deadline during a genuine source outage.

## PM2 cleanup after cutover

October 11: operator requested removal of unused non-HYPE alarms, the retired
HL-short trio and the old maker-TP shadow. Preserve Commander, HYPE alarm,
collectors, portfolio and watchdog online; preserve the existing stable-corridor
entry stopped. Keep legacy main/SFP entries stopped. The proposed inventory is
in the [overview](live-strategy-overview-2026-09-25.md#current-pm2-services-and-cleanup).
Cleanup is now operator-confirmed by the October 11 PM2 list: six online and
three stopped, with all eleven removal candidates absent. Stable corridor and
the two old owners remain stopped. No post-cleanup watchdog output was included
in that paste; the last clean watchdog evidence is the earlier activation check.
The commands below are the completed procedure, not another task to run.

The read-only check below uses saved retirement evidence, not a new exchange
flatness check: the portfolio may now legitimately hold its own short. Do not
start or run the retired short CLI. The PM2 backup stays privately under `.pm2`;
it can contain environment secrets, so do not paste or commit it. Do not restore
all processes from this backup over a running portfolio.

```bash
(
set -e
cd /opt/bybit-rev
jq -e '.enabled == true and .mode == "live" and .expectedAccountUid == "555249668"' portfolio-live-config.json >/dev/null
node -e 'const r=require("./dist/bot/hl-short-retirement").readHlShortRetirement(process.cwd(),"HYPEUSDT"); if(!r.retired || r.error) throw Error("Stop: HL retirement evidence invalid");'
cp -p "$HOME/.pm2/dump.pm2" "$HOME/.pm2/dump.pre-portfolio-cleanup.$(date -u +%Y%m%dT%H%M%SZ).pm2"
pm2 delete alarm-BLUAIUSDT alarm-DUSKUSDT alarm-RIVERUSDT alarm-SIRENUSDT alarm-STGUSDT alarm-TAOUSDT alarm-VVVUSDT
pm2 delete hype-hl-short-live hype-hl-short-shadow hype-hl-short-bpv-shadow
pm2 delete hype-maker-tp-shadow
pm2 save
pm2 list
npm run watchdog -- --once --dry-run
)
```

`pm2 delete` removes these process registrations (and stops the maker observer),
not their source, data or history. Preserve the HL retired state/health files:
the watchdog still uses them to validate retirement. Portfolio takeover already
suppresses the old maker shadow's heartbeat, so no watchdog restart or new
opt-out is required. Investigate any unexpected incident; do not delete evidence
to silence it. Removing already-stopped entries is list cleanup, not RAM saving;
the maker observer is the only running process removed, about 95 MB in the
operator's snapshot. No changes are made to the separate stable-corridor project.
