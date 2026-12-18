/** Offline regressions for the December 18 execution review: a failed TP
 * cancellation, a write refused before it was sent, a profit target reached
 * while an add is in flight, and a capital refusal that used to disturb the
 * resting TP. Real coordinator, main runtime, driver and serial owner loop on
 * the simulated exchange. No exchange calls. The ladder's quote is taken from
 * the last account read, as in the live owner, so a book that stops reading the
 * account also loses its quote.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadBotConfig } from '../src/bot/bot-config';
import { StateManager } from '../src/bot/state';
import { calcAddSize } from '../src/bot/strategy';
import { installMainControl } from '../src/bot/portfolio/main-control-state';
import { mainInventoryKey } from '../src/bot/portfolio/main-bridge';
import { ownerPosition, voidUnsentOrder } from '../src/bot/portfolio/ledger';
import { PortfolioMainRuntime } from '../src/bot/portfolio/main-runtime';
import { PortfolioMainDriver } from '../src/bot/portfolio/main-driver';
import { PortfolioSetupRuntime } from '../src/bot/portfolio/setup-runtime';
import { PortfolioRuntime } from '../src/bot/portfolio/runtime';
import { BybitPortfolioOrders, type BybitOrderClient } from '../src/bot/portfolio/bybit-orders';
import { PortfolioWriteNotSentError, type PortfolioOrderCommand } from '../src/bot/portfolio/order-command';
import { fixture } from './portfolio-bracket-tests';
import { policyInputs } from './portfolio-main-policy-tests';
import { seed, T, UID } from './portfolio-execution-tests';

const config = loadBotConfig('bot-config.json'), M = 60000, H = 60 * M, CASH = 19047.16;
const REFUSED = 'exchange_write_refused_locally';

/** One filled rung at 100 with its maker TP resting, two hours later, so the
 * unchanged time gate approves the next add. Optionally an R3 short beside it. */
async function ladder(o: { other?: boolean } = {}) {
  const f = fixture(); let now = T;
  const time = (t: number) => { now = t; f.time(t); };
  const legacy = new StateManager(path.join(f.dir, 'legacy-unused.json')).get();
  f.c.store.transaction(s => installMainControl(s, legacy, T));
  const main = new PortfolioMainRuntime(f.c, config, () => now);
  const first = await main.openApproved({ id: 'r0', at: now, price: 100, priceKnownAt: now, equity: CASH, equityKnownAt: now,
    feeRate: .00055, expectedInventory: mainInventoryKey(f.c.store.snapshot), level: 0, notional: calcAddSize(0, 800, 1.35),
    gatesApproved: true, entriesPaused: false });
  assert.equal(first.state, 'submitted'); f.ex.fill(first.link!); await main.maintain();
  if (o.other) { time(T + M); await f.entry('R3'); }
  time(T + 2 * H + 1000);
  const tp = await main.maintainTarget({ bid: 100, at: now, tick: .01 });
  assert(tp.link, 'main TP must be resting first');
  const h = { reads: 0, cancelAttempts: 0, cancels: 0, bid: 100, cash: CASH, quote: { at: now, bid: 100 },
    onRead: undefined as undefined | (() => void) };
  const snapshot = f.ex.snapshot.bind(f.ex), cancel = f.ex.cancel.bind(f.ex);
  f.ex.snapshot = async () => {
    h.reads++; h.onRead?.(); h.quote = { at: now, bid: h.bid };
    return { ...await snapshot(), bid: h.bid, ask: h.bid,
      decisionCash: { balance: h.cash, observedAt: now, scope: 'USDT_ONLY_HYPE_OWNED' as const } };
  };
  f.ex.cancel = async c => { h.cancelAttempts++; return cancel(c); };
  f.ex.onCancel = c => { h.cancels++; f.ex.terminal(c.link, 'Cancelled'); };
  // Market orders fill at once; resting protection does not.
  f.ex.onSubmit = c => { if (!c.protection) f.ex.fill(c.link, undefined, now, h.bid); };
  const feed = { request() {}, latest: () => { const x = policyInputs(now, h.quote.bid); x.quote!.at = h.quote.at; return x; },
    decisionMark: () => ({ price: 100, priceKnownAt: now, markedThrough: Math.floor(now / M) * M }) };
  const driver = new PortfolioMainDriver(main, config, feed, { entriesAllowed: () => true, clock: () => now });
  const setups = new PortfolioSetupRuntime(f.c, { request() {}, latest() { throw Error('no setup feed in main regression'); } },
    { entriesAllowed: () => false, feeRate: .00055, clock: () => now });
  const runtime = new PortfolioRuntime(f.c, driver, setups, () => now);
  const sent = f.ex.commands.length;
  return { f, h, main, tp: tp.link!, time, now: () => now, advance: (ms: number) => time(now + ms), cleanup: () => f.cleanup(),
    async tick() {
      try { return { report: await runtime.tick(), error: null as Error | null }; }
      catch (e) { return { report: null, error: e as Error }; }
    },
    state() {
      const s = f.c.store.snapshot;
      return { s, rungs: s.mainControl!.memory.positions.length,
        live: Object.values(s.orders).filter(i => i.owner === 'main' && !i.terminal),
        buys: f.ex.commands.slice(sent).filter(c => !c.reduceOnly).length };
    } };
}

const cases: string[] = [], failures: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); cases.push(name); }
  catch (e) { failures.push(`${name}\n    ${(e as Error).stack?.split('\n').slice(0, 9).join('\n    ')}`); }
}

async function main() {
  await test('a failed TP cancellation is completed on a later pass; exits and the ladder resume', async () => {
    const x = await ladder({ other: true });
    try {
      x.f.ex.failCancel = true;
      const failed = await x.tick();
      assert.match(failed.error?.message ?? '', /simulated cancel transport failure/);
      let s = x.state();
      assert.equal(s.live.length, 1); assert.equal(s.live[0].link, x.tp);
      assert(s.live[0].cancelRequestedAt !== undefined, 'the cancellation intent is durable');
      // One failed request, then a healthy venue. R3's timed exit falls due meanwhile.
      x.f.ex.failCancel = false;
      await x.f.c.requestExit('R3', 'timeout');
      const reads = x.h.reads, attempts = x.h.cancelAttempts;
      const errors: string[] = [];
      for (let i = 0; i < 4; i++) { x.advance(6000); const r = await x.tick(); if (r.error) errors.push(r.error.message); }
      s = x.state();
      assert(x.h.cancelAttempts > attempts, 'the outstanding cancellation was retried');
      assert(s.s.orders[x.tp].terminal, 'the outstanding cancellation completed');
      assert(x.h.reads > reads, 'account reads resume');
      assert.equal(ownerPosition(s.s, 'R3').qty, 0, 'another owner\'s due exit is no longer blocked');
      assert.deepEqual(errors, []);
      assert.equal(s.live.length, 1, 'the ladder is protected by exactly one TP again');
      assert(s.live[0].command?.protection && s.live[0].cancelRequestedAt === undefined);
      assert.equal(s.s.recovery, null);
    } finally { x.cleanup(); }
  });

  await test('cancellation retry is paced, keeps the exact order, settles a racing fill and survives restart', async () => {
    const f = fixture(); let now = T; const time = (t: number) => { now = t; f.time(t); };
    try {
      await f.entry('CRSI');
      const placed = await f.c.protect({ owner: 'setup0', kind: 'maker_tp', price: 110 });
      assert.equal(placed.state, 'submitted'); assert.equal((await f.c.maintain()).issue, null);
      let attempts = 0; const cancel = f.ex.cancel.bind(f.ex), links: string[] = [];
      f.ex.cancel = async c => { attempts++; links.push(c.link); return cancel(c); };
      f.ex.failCancel = true;
      await assert.rejects(f.c.quiesce('setup0'), /simulated cancel transport failure/);
      assert.equal(attempts, 1);
      time(now + 1000);
      const held = await f.c.maintain();
      assert.equal(attempts, 1, 'no second request inside the retry interval');
      assert.equal(held.pending, 1); assert.equal(held.issue, 'order_evidence_pending');
      time(now + 5000);
      await assert.rejects(f.c.maintain(), /simulated cancel transport failure/, 'a failing retry stays visible');
      assert.equal(attempts, 2);
      f.restart();
      await assert.rejects(f.c.maintain(), /simulated cancel transport failure/, 'a restart resumes the same cancellation');
      assert.equal(attempts, 3);
      // The venue answers again, and the order fills while the retry is in flight.
      f.ex.failCancel = false; f.ex.onCancel = c => f.ex.fill(c.link, undefined, now, 110);
      time(now + 5000);
      const done = await f.c.maintain();
      assert.equal(attempts, 4); assert.deepEqual([...new Set(links)], [placed.link]);
      assert.equal(done.pending, 0); assert.equal(done.issue, null);
      const s = f.c.store.snapshot;
      assert.equal(ownerPosition(s, 'setup0').qty, 0, 'the racing fill is accounted from its receipts');
      assert(s.realizedBeforeFunding > 0);
      time(now + 6000); await f.c.maintain();
      assert.equal(attempts, 4, 'nothing is cancelled once the order is terminal');
    } finally { f.cleanup(); }
  });

  await test('a write refused before it was sent is closed locally and does not hold the book', async () => {
    const f = fixture(); let now = T; const time = (t: number) => { now = t; f.time(t); };
    try {
      let reads = 0; const snapshot = f.ex.snapshot.bind(f.ex);
      f.ex.snapshot = async () => { reads++; return snapshot(); };
      seed(f.c.store, 'CRSI', T, 'refused'); time(T + 50000);
      f.ex.refuseSubmit = true;
      const r = await f.c.open('refused');
      assert.equal(r.state, 'blocked'); assert.equal(r.reason, REFUSED);
      let s = f.c.store.snapshot; const i = s.orders[r.link!];
      assert(i.terminal && i.unsentAt === now && i.appliedQty === 0 && i.orderId === undefined);
      assert.equal(Object.keys(s.reservations).length, 0, 'its reservation is released');
      assert.equal(Object.keys(s.lots).length, 0); assert.equal(f.ex.commands.length, 0);
      reads = 0;
      const m = await f.c.maintain();
      assert.equal(reads, 1, 'the account is still read: no receipt is awaited for an order that was never sent');
      assert.equal(m.pending, 0); assert.equal(m.issue, REFUSED, 'the local fault stays visible while it lasts');
      // While the local fault may persist, no further intent is written.
      f.ex.refuseSubmit = false; time(T + M); seed(f.c.store, 'L2', T + M, 'next');
      const orders = Object.keys(f.c.store.snapshot.orders).length;
      const early = await f.c.open('next');
      assert.equal(early.state, 'blocked'); assert.equal(early.reason, REFUSED);
      assert.equal(Object.keys(f.c.store.snapshot.orders).length, orders);
      time(T + M + 6000);
      const later = await f.c.open('next');
      assert.equal(later.state, 'submitted'); f.ex.fill(later.link!);
      assert.equal((await f.c.maintain()).issue, null);
      // A refused exit order is closed the same way; the exit itself stays owed.
      const owner = f.c.store.snapshot.orders[later.link!].owner;
      await f.c.requestExit(owner, 'timeout'); f.ex.refuseSubmit = true;
      await f.c.maintain();
      s = f.c.store.snapshot;
      assert.equal(s.exitRequests![owner]!.completedAt, undefined); assert(ownerPosition(s, owner).qty > 0);
      const voided = Object.values(s.orders).filter(o => o.unsentAt !== undefined && o.kind === 'close');
      assert.equal(voided.length, 1); assert(voided[0].terminal);
      time(now + 1000); await f.c.maintain();
      assert.equal(Object.values(f.c.store.snapshot.orders).filter(o => o.unsentAt !== undefined).length, 2, 'one attempt per back-off');
      f.ex.refuseSubmit = false; time(now + 15000);
      await f.c.maintain(); f.ex.fill(f.ex.commands.at(-1)!.link); await f.c.maintain(); await f.c.maintain();
      s = f.c.store.snapshot;
      assert.equal(ownerPosition(s, owner).qty, 0); assert(s.exitRequests![owner]!.completedAt !== undefined);
      // An attached entry leaves no bracket waiting for children that cannot exist.
      time(T + 2 * M); seed(f.c.store, 'PA07', T + 2 * M, 'bracketed'); f.ex.refuseSubmit = true;
      const b = await f.c.open('bracketed');
      assert.equal(b.reason, REFUSED);
      assert(f.c.store.snapshot.brackets![b.link!].completedAt !== undefined);
      f.ex.refuseSubmit = false; time(now + 15000);
      const clear = await f.c.maintain();
      assert.equal(clear.pending, 0); assert.equal(clear.issue, null);
    } finally { f.cleanup(); }
  });

  await test('an ambiguous submission is still held until exchange evidence', async () => {
    const f = fixture();
    try {
      seed(f.c.store, 'CRSI', T, 'unknown'); f.ex.failSubmit = true;
      const r = await f.c.open('unknown');
      assert.equal(r.state, 'pending'); assert.equal(r.reason, 'submission_outcome_unknown');
      let i = f.c.store.snapshot.orders[r.link!];
      assert(!i.terminal && i.unsentAt === undefined);
      assert.equal(Object.keys(f.c.store.snapshot.reservations).length, 1, 'its budget stays reserved');
      await f.c.maintain(); i = f.c.store.snapshot.orders[r.link!];
      assert(i.orderId, 'the venue did receive it');
      assert.throws(() => f.c.store.transaction(s => voidUnsentOrder(s, r.link!, T)), /observed or submitted/);
    } finally { f.cleanup(); }
  });

  await test('the Bybit order boundary separates a local refusal from a failed request', async () => {
    const command: PortfolioOrderCommand = { version: 1, uid: UID, symbol: 'HYPEUSDT', link: 'pf_o_1_abcd1234', at: T,
      orderType: 'Market', side: 'Buy', positionIdx: 1, qty: '1.00', reduceOnly: false };
    let requests = 0;
    const client = { submitOrder: async () => { requests++; throw new Error('socket hang up'); } } as unknown as BybitOrderClient;
    const refusing = new BybitPortfolioOrders(client, UID, () => { throw new Error('portfolio: cannot verify stopped legacy owners'); }, () => T);
    await assert.rejects(refusing.submit(command), e => e instanceof PortfolioWriteNotSentError && /cannot verify stopped legacy owners/.test((e as Error).message));
    assert.equal(requests, 0, 'nothing left the process');
    const sending = new BybitPortfolioOrders(client, UID, () => true, () => T);
    await assert.rejects(sending.submit(command), e => !(e instanceof PortfolioWriteNotSentError) && /submission_unknown/.test((e as Error).message));
    assert.equal(requests, 1);
  });

  await test('a TP whose placement was refused locally is placed again as a maker order', async () => {
    const f = fixture(); let now = T; const time = (t: number) => { now = t; f.time(t); };
    try {
      const legacy = new StateManager(path.join(f.dir, 'legacy-unused.json')).get();
      f.c.store.transaction(s => installMainControl(s, legacy, T));
      const main = new PortfolioMainRuntime(f.c, config, () => now);
      const first = await main.openApproved({ id: 'r0', at: now, price: 100, priceKnownAt: now, equity: CASH, equityKnownAt: now,
        feeRate: .00055, expectedInventory: mainInventoryKey(f.c.store.snapshot), level: 0, notional: calcAddSize(0, 800, 1.35),
        gatesApproved: true, entriesPaused: false });
      f.ex.fill(first.link!); await main.maintain();
      f.ex.refuseSubmit = true;
      const refused = await main.maintainTarget({ bid: 100, at: now, tick: .01 });
      assert.equal(refused.state, 'blocked'); assert.equal(refused.reason, REFUSED);
      f.ex.refuseSubmit = false; time(now + 1000);
      const orders = Object.keys(f.c.store.snapshot.orders).length;
      assert.equal((await main.maintainTarget({ bid: 100, at: now, tick: .01 })).reason, REFUSED);
      assert.equal(Object.keys(f.c.store.snapshot.orders).length, orders, 'no intent is written during the back-off');
      time(now + 15000);
      const placed = await main.maintainTarget({ bid: 100, at: now, tick: .01 });
      assert.equal(placed.state, 'submitted');
      assert.equal(f.c.store.snapshot.orders[placed.link!].command!.protection!.kind, 'maker_tp',
        'a local refusal is not a failed PostOnly attempt');
    } finally { f.cleanup(); }
  });

  await test('a target reached after the TP was cancelled stops the add and takes the profit', async () => {
    const x = await ladder();
    try {
      // Price runs through the 101.40 target while the TP is off the book.
      x.h.onRead = () => { if (x.h.cancels > 0) x.h.bid = 105; };
      const r = await x.tick();
      assert.equal(r.error, null, r.error?.message);
      assert.equal(r.report!.add.result.state, 'blocked'); assert.equal(r.report!.add.result.reason, 'main_target_preempts_add');
      const s = x.state();
      assert.equal(s.buys, 0, 'no rung is bought above the target'); assert.equal(x.h.cancels, 1);
      assert.equal(ownerPosition(s.s, 'main').qty, 0, 'the ladder is closed on the same pass');
      assert(s.s.realizedBeforeFunding > 0); assert.equal(Object.keys(s.s.reservations).length, 0);
    } finally { x.cleanup(); }
  });

  await test('a target reached before any cancellation stops the add without touching the TP', async () => {
    const x = await ladder();
    try {
      x.h.onRead = () => { if (x.h.reads >= 2) x.h.bid = 105; }; // the admission read, before any cancel
      const r = await x.tick();
      assert.equal(r.error, null, r.error?.message);
      assert.equal(r.report!.add.result.reason, 'main_target_preempts_add');
      let s = x.state();
      assert.equal(x.h.cancels, 0); assert.equal(s.buys, 0); assert.equal(s.live.length, 1); assert.equal(s.live[0].link, x.tp);
      assert(s.s.exitRequests?.main, 'the touched target is serviced as an owned exit');
      x.advance(6000); await x.tick(); s = x.state();
      // The profit is taken. A flat ladder may then start again, as it always could.
      assert.equal(s.s.lots.r0, undefined, 'the rung that reached its target is closed');
      assert(s.s.realizedBeforeFunding > 0); assert(s.s.orders[x.tp].terminal);
    } finally { x.cleanup(); }
  });

  await test('an add that shared capital will refuse leaves the resting TP alone', async () => {
    const x = await ladder();
    try {
      x.h.cash = 20; // decision cash far below what the next rung needs
      const r = await x.tick();
      assert.equal(r.error, null, r.error?.message);
      assert.equal(r.report!.add.decision?.approved, true);
      assert.equal(r.report!.add.result.state, 'blocked'); assert.equal(r.report!.add.result.reason, 'main_shared_capital');
      const s = x.state();
      assert.equal(x.h.cancels, 0, 'protection is not disturbed for an add that cannot be admitted');
      assert.equal(s.live.length, 1); assert.equal(s.live[0].link, x.tp); assert.equal(s.live[0].cancelRequestedAt, undefined);
      assert.equal(s.rungs, 1); assert.equal(s.buys, 0); assert.equal(Object.keys(s.s.reservations).length, 0);
    } finally { x.cleanup(); }
  });

  if (failures.length) {
    console.error(`portfolio write recovery tests: ${failures.length} FAILED, ${cases.length} passed`);
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exitCode = 1; return;
  }
  console.log(`portfolio write recovery tests passed (${cases.length} cases)`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
