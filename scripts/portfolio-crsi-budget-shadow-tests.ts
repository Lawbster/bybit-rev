/** HCBR01 transfer sizing in shadow mode: the four-day count, the request table,
 * exactly-once balance changes from the ledger's receipts, restart, and the
 * proof that the owner's actual orders are identical with the shadow on or off.
 * Real setup runtime and coordinator on the simulated exchange. No exchange calls.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CrsiBudgetShadow, dailyContext, transferRequest, type DailyInput } from '../src/bot/portfolio/crsi-budget-shadow';
import { PortfolioSetupRuntime, type SetupFeedPort, type SetupFeedSnapshot } from '../src/bot/portfolio/setup-runtime';
import { dueEntrySources } from '../src/bot/portfolio/lifecycle';
import type { Decision, PortfolioSignal } from '../src/bot/portfolio/allocation';
import { ADX_SIZING, BASE_SIZING, ticketNotional } from '../src/bot/portfolio/sizing';
import { MINUTE as M } from '../src/bot/portfolio/contract';
import { fixture } from './portfolio-bracket-tests';
import { T } from './portfolio-execution-tests';

const DAY = 86_400_000, BAR = 15 * M, B = ticketNotional('CRSI', ADX_SIZING), FEE = .00055;
const near = (a: number, b: number) => assert(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const cases: string[] = [], failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); cases.push(name); }
  catch (e) { failures.push(`${name}\n    ${(e as Error).stack?.split('\n').slice(0, 8).join('\n    ')}`); }
}
/** Thirty completed daily candles ending the day before `today`, closes given oldest first for the last ones. */
function daily(today: number, lastCloses: number[], at = today + 3600_000): DailyInput {
  const value = Array.from({ length: 30 }, (_, i) => ({ timestamp: today - (30 - i) * DAY, close: 50 + i }));
  lastCloses.forEach((close, i) => { value[30 - lastCloses.length + i].close = close; });
  return { at, healthy: true, value };
}
const signalAt = (barEnd: number): PortfolioSignal => ({ id: 'I02:CRSI:' + barEnd, source: 'CRSI', side: 1,
  decisionAt: barEnd + M, eligibleAt: barEnd + M, knownAt: barEnd + 2000, expiresAt: barEnd + M + 721 * M });
const decided = (s: PortfolioSignal, reason: Decision['reason'] = 'accepted'): Decision => ({ id: s.id, source: 'CRSI', at: s.eligibleAt + 1000, reason,
  ...(reason === 'accepted' ? { reservation: { ...s, owner: 'setup0' as const, requestedNotional: B, decisionPrice: 100, sizingProfile: ADX_SIZING } } : {}) });
type Order = { link: string; kind: 'open'; lotId: string; appliedQty: number; terminal: boolean; unsentAt?: number };
const book = (orders: Order[] = [], cancelled: Record<string, { at: number; reason: string }> = {}, reserved: string[] = []) => ({
  orders: Object.fromEntries(orders.map(o => [o.link, o])), cancelledReservations: cancelled,
  reservations: Object.fromEntries(reserved.map(id => [id, {}])) }) as never;
const filled = (id: string, qty = 86.66, terminal = true): Order => ({ link: 'pf_o_' + id.slice(-6), kind: 'open', lotId: id, appliedQty: qty, terminal });

async function main() {
  const tmp = fixture(), dir = tmp.dir; let n = 0;
  const fresh = (clock: () => number = () => T) => new CrsiBudgetShadow(path.join(dir, `shadow-${n++}.json`), null, clock);
  const D0 = T + 40 * DAY; // a UTC midnight
  try {
    await test('four-day count: strictly higher closes of the five completed days before the signal bar\'s day', () => {
      const e = D0 + 15 * 3600_000 + BAR; // bar 15:00-15:15
      const up = (closes: number[]) => dailyContext(e, e + M, daily(D0, closes)).count;
      assert.equal(up([10, 11, 12, 13, 14]), 4); assert.equal(up([10, 9, 8, 7, 6]), 0);
      assert.equal(up([10, 11, 10, 11, 10]), 2); assert.equal(up([10, 9, 9.5, 9, 8]), 1); assert.equal(up([10, 11, 12, 11, 12]), 3);
      assert.equal(up([10, 10, 10, 10, 10]), 0, 'equal closes are not higher');
      assert.equal(up([10, 10, 11, 11, 12]), 2);
      const c = dailyContext(e, e + M, daily(D0, [10, 11, 10, 11, 10]));
      assert.deepEqual(c.closes!.map(x => x.day), [5, 4, 3, 2, 1].map(k => D0 - k * DAY)); assert.equal(c.day, D0); assert.equal(c.reason, 'ok');
      // Today's forming close is never read, whatever it says.
      const withToday = daily(D0, [10, 9, 8, 7, 6]); (withToday.value as { timestamp: number; close: number }[]).push({ timestamp: D0, close: 999 });
      assert.equal(dailyContext(e, e + M, withToday).count, 0);
    });

    await test('a bar ending at midnight belongs to the preceding day', () => {
      const closes = [10, 11, 12, 13, 14, 5]; // the last value is the close of the day that ends at D0
      const feed = daily(D0 + DAY, closes); // completed days up to D0 inclusive (as seen on D0 + 1 day)
      const midnight = dailyContext(D0 + DAY, D0 + DAY + M, { ...feed, at: D0 + DAY + 30_000 }); // bar 23:45-00:00 of day D0
      assert.equal(midnight.day, D0); assert.deepEqual(midnight.closes!.map(x => x.close), [10, 11, 12, 13, 14]); assert.equal(midnight.count, 4);
      const next = dailyContext(D0 + DAY + BAR, D0 + DAY + BAR + M, { ...feed, at: D0 + DAY + BAR + 30_000 }); // bar 00:00-00:15 of the next day
      assert.equal(next.day, D0 + DAY); assert.deepEqual(next.closes!.map(x => x.close), [11, 12, 13, 14, 5]); assert.equal(next.count, 3);
    });

    await test('late, missing, unhealthy or invalid daily data gives no count and therefore the base ticket', () => {
      const e = D0 + 6 * 3600_000 + BAR, ok = daily(D0, [10, 11, 10, 11, 10]);
      assert.equal(dailyContext(e, e + M, null).reason, 'daily_unavailable');
      assert.equal(dailyContext(e, e + M, { ...ok, healthy: false }).reason, 'daily_unavailable');
      assert.equal(dailyContext(e, e + M, { ...ok, at: e + M + 1 }).reason, 'daily_from_the_future');
      assert.equal(dailyContext(e, e + M, { ...ok, value: ok.value.filter(c => c.timestamp !== D0 - 3 * DAY) }).reason, 'daily_gap');
      assert.equal(dailyContext(e, e + M, { ...ok, value: ok.value.map(c => c.timestamp === D0 - DAY ? { ...c, close: NaN } : c) }).reason, 'daily_invalid');
      for (const bad of [null, { ...ok, healthy: false }, { ...ok, at: e + M + 1 }]) assert.equal(dailyContext(e, e + M, bad).count, null);
      assert.deepEqual(transferRequest(null, 3, B), { requested: B, change: 0, reason: 'context_unavailable_base' });
      assert.throws(() => dailyContext(e + 1000, e + M, ok), /signal clock/);
    });

    await test('request table at full precision', () => {
      near(B, 26000 / 3);
      assert.deepEqual(transferRequest(2, 0, B), { requested: B / 2, change: 1, reason: 'two_higher_half' });
      assert.deepEqual(transferRequest(2, 5, B), { requested: B / 2, change: 1, reason: 'two_higher_half' });
      for (const count of [0, 1]) {
        assert.deepEqual(transferRequest(count, 1, B), { requested: B * 1.5, change: -1, reason: 'falling_uses_half' });
        assert.deepEqual(transferRequest(count, 0, B), { requested: B, change: 0, reason: 'falling_no_half' });
      }
      for (const count of [3, 4]) assert.deepEqual(transferRequest(count, 9, B), { requested: B, change: 0, reason: 'rising_base' });
      near(B / 2, 4333.333333333333); near(B * 1.5, 13000);
      near(ticketNotional('CRSI', BASE_SIZING), 20000 / 3);
    });

    const e0 = D0 + 9 * 3600_000 + BAR;
    const step = (s: CrsiBudgetShadow, k: number, closes: number[], reason: Decision['reason'] = 'accepted') => {
      const sig = signalAt(e0 + k * DAY); // one signal a day, each with its own five closes
      return { sig, entry: s.propose({ signal: sig, decision: decided(sig, reason), sizingProfile: ADX_SIZING, daily: daily(D0 + k * DAY, closes, sig.eligibleAt) }) };
    };
    const TWO = [10, 11, 10, 11, 10], ONE = [10, 9, 9.5, 9, 8];

    await test('2, 1, 1 from zero, all filled: 0.5 B, 1.5 B, B', () => {
      const s = fresh(), orders: Order[] = [], sizes: number[] = [];
      for (const [k, closes] of [TWO, ONE, ONE].entries()) {
        const { sig, entry } = step(s, k, closes); sizes.push(entry.requested);
        orders.push(filled(sig.id)); s.reconcile(book(orders));
      }
      near(sizes[0], B / 2); near(sizes[1], B * 1.5); near(sizes[2], B);
      const v = s.snapshot, all = Object.values(v.entries);
      assert.equal(v.balance, 0); assert.deepEqual(all.map(x => x.status), ['applied', 'applied', 'applied']);
      assert.deepEqual(all.map(x => [x.balanceBefore, x.balanceAfter]), [[0, 1], [1, 0], [0, 0]]);
      near(sizes.reduce((a, b) => a + b, 0), 3 * B); // cumulative requested on filled entries never exceeds B per entry
      assert.deepEqual(s.summary().smaller, 1); assert.deepEqual(s.summary().larger, 1);
    });

    await test('a refused entry banks nothing; only a fill does', () => {
      const s = fresh();
      const first = step(s, 0, TWO, 'shared_capital').entry;
      near(first.requested, B / 2); assert.equal(first.status, 'not_admitted'); assert.equal(first.change, 0);
      assert.deepEqual(s.reconcile(book()), []);
      const second = step(s, 1, ONE).entry;
      near(second.requested, B); assert.equal(second.reason, 'falling_no_half'); assert.equal(s.snapshot.balance, 0);
    });

    await test('an acknowledgement earns nothing; a pending debit cannot be reused; a zero fill releases it', () => {
      const s = fresh();
      const a = step(s, 0, TWO); s.reconcile(book([filled(a.sig.id)])); assert.equal(s.snapshot.balance, 1);
      const b = step(s, 1, ONE); near(b.entry.requested, B * 1.5); assert.equal(b.entry.status, 'pending');
      const acked: Order = { link: 'pf_o_ack', kind: 'open', lotId: b.sig.id, appliedQty: 0, terminal: false };
      assert.deepEqual(s.reconcile(book([filled(a.sig.id), acked])), [], 'acknowledged, not filled: unknown outcome');
      assert.equal(s.snapshot.balance, 1); assert.equal(s.summary().available, 0, 'the half is held against reuse');
      const c = step(s, 2, ONE); near(c.entry.requested, B); assert.equal(c.entry.reason, 'falling_no_half');
      // The acknowledged order ends with nothing filled: the debit is released, nothing was spent.
      const out = s.reconcile(book([filled(a.sig.id), { ...acked, terminal: true }]));
      assert.deepEqual(out.map(x => [x.id, x.status, x.resolution]), [[b.sig.id, 'released', 'confirmed_zero_fill']]);
      assert.equal(s.snapshot.balance, 1); assert.equal(s.summary().available, 1);
      const d = step(s, 3, ONE); near(d.entry.requested, B * 1.5);
      // Released without ever being sent, or by a durable reservation cancel.
      assert.equal(s.reconcile(book([filled(a.sig.id), { ...acked, lotId: d.sig.id, terminal: true, unsentAt: 1 }]))[0].resolution, 'never_sent');
      const f = step(s, 4, ONE);
      assert.equal(s.reconcile(book([], { [f.sig.id]: { at: 1, reason: 'expired' } }))[0].resolution, 'reservation_expired');
      assert.equal(s.snapshot.balance, 1);
    });

    await test('split fills, duplicate receipts, repeated proposals and a restart in the middle count once', () => {
      let clock = T; const file = path.join(dir, 'restart.json');
      let s = new CrsiBudgetShadow(file, path.join(dir, 'restart.jsonl'), () => clock);
      const a = step(s, 0, TWO);
      assert.deepEqual(step(s, 0, ONE).entry, a.entry, 'the same signal proposed again returns the first record');
      const partial = filled(a.sig.id, 10, false);
      assert.equal(s.reconcile(book([partial]))[0].resolution, 'first_confirmed_fill'); assert.equal(s.snapshot.balance, 1);
      assert.deepEqual(s.reconcile(book([partial])), []); assert.deepEqual(s.reconcile(book([filled(a.sig.id, 43.33, true)])), []);
      const b = step(s, 1, ONE); near(b.entry.requested, B * 1.5);
      // Process restarts while that order's outcome is unknown.
      clock = T + 5000; s = new CrsiBudgetShadow(file, path.join(dir, 'restart.jsonl'), () => clock);
      assert.equal(s.snapshot.balance, 1); assert.equal(s.summary().pending, 1); assert.equal(s.summary().available, 0);
      assert.deepEqual(step(s, 1, ONE).entry, b.entry);
      assert.deepEqual(s.reconcile(book([filled(a.sig.id)], {}, [b.sig.id])), [], 'still reserved, nothing known');
      const done = s.reconcile(book([filled(a.sig.id), filled(b.sig.id, 5, false)]));
      assert.deepEqual(done.map(x => [x.status, x.balanceAfter, x.resolvedAt]), [['applied', 0, clock]]);
      assert.deepEqual(s.reconcile(book([filled(a.sig.id), filled(b.sig.id)])), []); assert.equal(s.snapshot.balance, 0);
      const rows = fs.readFileSync(path.join(dir, 'restart.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(rows.map(r => r.type), ['proposal', 'resolution', 'proposal', 'resolution']);
      const p = rows[0];
      for (const key of ['id', 'sourceStart', 'sourceEnd', 'knownAt', 'closes', 'dailyKnownAt', 'count', 'base', 'requested', 'balanceBefore', 'reason', 'liveReason'])
        assert(p[key] !== undefined, 'journal row lacks ' + key);
      assert.equal(p.profileMismatch, false); assert.equal(rows[1].balanceAfter, 1);
      // A corrupted balance is refused at load, not silently trusted.
      const bad = JSON.parse(fs.readFileSync(file, 'utf8')); bad.balance = 3; fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify(bad));
      assert.throws(() => new CrsiBudgetShadow(path.join(dir, 'bad.json')), /does not match/);
    });

    await test('a proposal the same capital check would refuse cannot move the balance; other profiles are flagged', () => {
      const s = fresh(), sig = signalAt(e0), d = decided(sig);
      const a = s.propose({ signal: sig, decision: d, sizingProfile: ADX_SIZING, daily: daily(D0, TWO, sig.eligibleAt),
        capital: { equity: 19000, heldMargin: 0, pending: [d.reservation!], feeRate: FEE } });
      assert.equal(a.candidateAdmitted, true); assert.equal(a.change, 1);
      s.reconcile(book([filled(sig.id)]));
      const next = signalAt(e0 + DAY), d2 = decided(next);
      // Enough for the live ticket B, not for 1.5 B.
      const need = (n: number) => n / 3 + n * .002 + 2 * FEE * n, equity = (need(B) + need(B * 1.5)) / 2;
      const b = s.propose({ signal: next, decision: d2, sizingProfile: ADX_SIZING, daily: daily(D0 + DAY, ONE, next.eligibleAt),
        capital: { equity, heldMargin: 0, pending: [d2.reservation!], feeRate: FEE } });
      near(b.requested, B * 1.5); assert.equal(b.candidateAdmitted, false); assert.equal(b.change, 0);
      s.reconcile(book([filled(sig.id), filled(next.id)])); assert.equal(s.snapshot.balance, 1, 'the half was not spent');
      const other = fresh(), sig2 = signalAt(e0 + 2 * DAY);
      const c = other.propose({ signal: sig2, decision: decided(sig2), sizingProfile: undefined, daily: daily(D0 + 2 * DAY, TWO, sig2.eligibleAt) });
      near(c.base, 20000 / 3); near(c.requested, 10000 / 3); assert.equal(c.sizingProfile, BASE_SIZING);
    });

    await test('invariants over 400 mixed outcomes match the frozen study rule', () => {
      const s = fresh(); let seed = 12345, balance = 0, used = 0, count = 0; const orders: Order[] = [];
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let k = 0; k < 400; k++) {
        const up = Math.floor(rnd() * 5), closes = [10]; for (let i = 0; i < 4; i++) closes.push(closes[i] + (i < up ? 1 : -1));
        const took = rnd() < .8, sig = signalAt(e0 + k * DAY);
        const entry = s.propose({ signal: sig, decision: decided(sig, took ? 'accepted' : 'source_occupied'), sizingProfile: ADX_SIZING, daily: daily(D0 + k * DAY, closes, sig.eligibleAt) });
        assert.equal(entry.count, up);
        // HCBR01's own choose(): half at exactly two; one and a half at 0 or 1 with a banked half; else the ticket.
        const expected = up === 2 ? B / 2 : up <= 1 && balance > 0 ? B * 1.5 : B;
        near(entry.requested, expected); assert.equal(entry.balanceBefore, balance);
        if (took) { orders.push(filled(sig.id)); balance += expected < B ? 1 : expected > B ? -1 : 0; used += expected; count++; }
        s.reconcile(book(orders));
        const v = s.snapshot; assert.equal(v.balance, balance); assert(v.balance >= 0);
        assert(used <= count * B + 1e-6); near(used + balance * B / 2, count * B);
      }
      const sum = s.summary(); assert.equal(sum.filled, count); near(sum.requestedOnFilled, used); near(sum.baseOnFilled, count * B);
    });

    await test('the owner sends identical orders with the shadow on, off, or failing', async () => {
      const run = async (mode: 'off' | 'on' | 'throws') => {
        const f = fixture(); let now = T + M + 1000;
        try {
          f.time(now);
          const snapshot = f.ex.snapshot.bind(f.ex);
          f.ex.snapshot = async () => ({ ...await snapshot(), decisionCash: { balance: 19047.16, observedAt: now, scope: 'USDT_ONLY_HYPE_OWNED' as const } });
          f.ex.onSubmit = c => { if (!c.protection) f.ex.fill(c.link, undefined, now); };
          const sig: PortfolioSignal = { id: 'I02:CRSI:' + T, source: 'CRSI', side: 1, decisionAt: T + M, eligibleAt: T + M, knownAt: T + 2000, expiresAt: T + M + 721 * M };
          const feed: SetupFeedPort = { request() {}, latest(at) {
            const windowAt = Math.floor(at / M) * M;
            const value: SetupFeedSnapshot = { at, poll: { windowAt, observedAt: at, sources: dueEntrySources(at).map(source =>
              source === 'CRSI' && windowAt === T + M ? { source, status: 'signal', signal: structuredClone(sig) } : { source, status: 'no_signal' }) },
              price: { price: 100, priceKnownAt: windowAt, markedThrough: windowAt }, macdExits: [],
              health: { error: null, policyError: null, gapAt: null }, loader: { error: null } };
            return { ready: true, value };
          } };
          const shadow = mode === 'on' ? new CrsiBudgetShadow(path.join(f.dir, 'shadow.json'), null, () => now) : null;
          let observed = 0;
          const setups = new PortfolioSetupRuntime(f.c, feed, { entriesAllowed: () => true, feeRate: FEE, clock: () => now, sizingProfile: ADX_SIZING,
            ...(mode === 'off' ? {} : { onSealed: e => { observed++; if (mode === 'throws') throw new Error('observer failure');
              shadow!.observeSeal(e, { sizingProfile: ADX_SIZING, daily: daily(T, [10, 11, 10, 11, 10], T + 1000) }); } }) });
          const report = await setups.tick();
          now += 5000; f.time(now); await setups.tick(); // receipts settle
          if (shadow) shadow.reconcile(f.c.store.snapshot);
          const s = f.c.store.snapshot;
          return { commands: f.ex.commands.map(c => ({ ...c, link: 'x', at: 0 })), decisions: report.decisions.map(d => [d.source, d.reason, d.reservation?.requestedNotional]),
            lots: Object.values(s.lots).map(p => [p.owner, p.qty, p.cost]), reservations: Object.keys(s.reservations).length, observed, shadow: shadow?.snapshot ?? null };
        } finally { f.cleanup(); }
      };
      const off = await run('off'), on = await run('on'), broken = await run('throws');
      assert.equal(off.commands.length, 1); near(Number(off.commands[0].qty), 86.66);
      assert.deepEqual(on.commands, off.commands); assert.deepEqual(on.lots, off.lots); assert.deepEqual(on.decisions, off.decisions);
      assert.deepEqual(broken.commands, off.commands); assert.deepEqual(broken.lots, off.lots); assert.equal(broken.observed, 1);
      assert.deepEqual(off.decisions, [['CRSI', 'accepted', B]]);
      const entry = Object.values(on.shadow!.entries)[0];
      near(entry.requested, B / 2); assert.equal(entry.liveNotional, B); assert.equal(entry.count, 2);
      assert.equal(entry.status, 'applied'); assert.equal(on.shadow!.balance, 1); assert.equal(entry.candidateAdmitted, true);
      assert.equal(entry.sourceEnd, T); assert.equal(entry.sourceStart, T - BAR); assert.equal(entry.day, T - DAY, 'a bar ending at midnight belongs to the day before');
    });
  } finally { tmp.cleanup(); }

  if (failures.length) {
    console.error(`portfolio CRSI budget shadow tests: ${failures.length} FAILED, ${cases.length} passed`);
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exitCode = 1; return;
  }
  console.log(`portfolio CRSI budget shadow tests passed (${cases.length} cases)`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
