/** HCBR01 transfer sizing on REAL CRSI orders: the ticket the owner reserves and
 * sends, the balance of unused halves derived from the ledger, restart, the
 * capital refusal, and the switch. Real setup runtime and coordinator on the
 * simulated exchange, with the feed snapshot older than the owner's clock as in
 * production. No exchange calls.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CrsiBudgetShadow, crsiBudgetFromLedger, crsiSizeRule, transferFactor, type DailyInput } from '../src/bot/portfolio/crsi-budget-shadow';
import { PortfolioSetupRuntime, type SetupFeedPort, type SetupFeedSnapshot } from '../src/bot/portfolio/setup-runtime';
import { dueEntrySources } from '../src/bot/portfolio/lifecycle';
import { allocateGroup, CRSI_SIZE_RULE, type PortfolioSignal, type SizeRule } from '../src/bot/portfolio/allocation';
import { ownerPosition } from '../src/bot/portfolio/ledger';
import { portfolioFillFields, portfolioFillSummaries } from '../src/bot/portfolio/fill-summary';
import { portfolioHealth } from '../src/bot/portfolio/health';
import { formatPortfolioStatus } from '../src/bot/portfolio/status';
import { ADX_SIZING, ticketNotional } from '../src/bot/portfolio/sizing';
import { MINUTE as M } from '../src/bot/portfolio/contract';
import { fixture } from './portfolio-bracket-tests';
import { T } from './portfolio-execution-tests';

const DAY = 86_400_000, B = ticketNotional('CRSI', ADX_SIZING), FEE = .00055;
const TWO = [10, 11, 10, 11, 10], ONE = [10, 9, 9.5, 9, 8], THREE = [10, 11, 12, 11, 12];
const near = (a: number, b: number) => assert(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const cases: string[] = [], failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); cases.push(name); }
  catch (e) { failures.push(`${name}\n    ${(e as Error).stack?.split('\n').slice(0, 8).join('\n    ')}`); }
}
/** The owner with CRSI signals supplied by the test. `closes` are the five daily
 * closes before the signal bar's day; null means the daily source is not usable. */
function world(o: { live?: boolean; log?: boolean; broken?: boolean } = { live: true }) {
  const f = fixture(); let now = T + M + 1000, cash = 19047.16, closes: number[] | null = TWO, fills = true;
  const time = (t: number) => { now = t; f.time(t); };
  time(now);
  const snapshot = f.ex.snapshot.bind(f.ex);
  f.ex.snapshot = async () => ({ ...await snapshot(), decisionCash: { balance: cash, observedAt: now, scope: 'USDT_ONLY_HYPE_OWNED' as const } });
  f.ex.onSubmit = c => { if (fills && !c.protection) f.ex.fill(c.link, undefined, now); };
  const signals = new Map<number, PortfolioSignal>();
  const feed: SetupFeedPort = { request() {}, latest(at) {
    // As in production, the worker's snapshot is a little older than the owner's clock.
    const observedAt = at - 400, windowAt = Math.floor(observedAt / M) * M, signal = signals.get(windowAt);
    const value: SetupFeedSnapshot = { at: observedAt, poll: { windowAt, observedAt, sources: dueEntrySources(observedAt).map(source =>
      source === 'CRSI' && signal ? { source, status: 'signal', signal: structuredClone(signal) } : { source, status: 'no_signal' }) },
      price: { price: 100, priceKnownAt: windowAt, markedThrough: windowAt }, macdExits: [],
      health: { error: null, policyError: null, gapAt: null }, loader: { error: null } };
    return { ready: true, value };
  } };
  const daily = (signal: PortfolioSignal, at: number): DailyInput | null => {
    if (!closes) return null;
    const day = Math.floor((signal.eligibleAt - M - 15 * M) / DAY) * DAY;
    const value = Array.from({ length: 30 }, (_, i) => ({ timestamp: day - (30 - i) * DAY, close: 50 + i }));
    closes.forEach((close, i) => { value[25 + i].close = close; });
    return { at, healthy: true, value };
  };
  const log = o.log ? new CrsiBudgetShadow(path.join(f.dir, 'side-log.json'), null, () => now) : null;
  let current: PortfolioSignal | null = null;
  const start = () => new PortfolioSetupRuntime(f.c, feed, { entriesAllowed: () => true, feeRate: FEE, clock: () => now, sizingProfile: ADX_SIZING,
    ...(o.live ? { sizeRule: (signal, ledger, at) => { if (o.broken) throw new Error('size rule failure');
      return signal.source === 'CRSI' ? crsiSizeRule(signal, at, ledger, daily(signal, at)) : undefined; } } : {}),
    ...(log ? { onSealed: e => { log.observeSeal(e, { sizingProfile: ADX_SIZING, daily: current ? daily(current, e.at) : null }); } } : {}) });
  let setups = start();
  /** Offer one CRSI signal `minutes` after T (a 15-minute bar end) and let the owner act on it. */
  const offer = async (minutes: number, five: number[] | null) => {
    closes = five; const end = T + minutes * M, window = end + M;
    const signal: PortfolioSignal = { id: 'I02:CRSI:' + end, source: 'CRSI', side: 1, decisionAt: window, eligibleAt: window, knownAt: end + 2000, expiresAt: window + 721 * M };
    signals.set(window, signal); current = signal; time(window + 1000);
    const report = await setups.tick(); time(now + 5000); await setups.tick();
    if (log) log.reconcile(f.c.store.snapshot);
    const s = f.c.store.snapshot, order = Object.values(s.orders).find(i => i.kind === 'open' && i.lotId === signal.id);
    return { signal, report, order, decision: report.decisions.find(d => d.source === 'CRSI'), qty: order ? order.qty : null, budget: crsiBudgetFromLedger(s) };
  };
  /** Let the open CRSI position reach its unchanged 12-hour exit. */
  const exit = async () => {
    const lot = Object.values(f.c.store.snapshot.lots).find(p => p.source === 'CRSI')!;
    time(lot.openedAt + 721 * M + 2000); await setups.tick(); time(now + 5000); await setups.tick(); time(now + 5000); await setups.tick();
    assert.equal(Object.values(f.c.store.snapshot.lots).filter(p => p.source === 'CRSI').length, 0, 'CRSI position closed by its timed exit');
  };
  return { f, offer, exit, log, cleanup: () => f.cleanup(), setCash: (v: number) => { cash = v; }, setFills: (v: boolean) => { fills = v; },
    restart: () => { f.restart(); setups = start(); }, now: () => now, time, tick: () => setups.tick() };
}

async function main() {
  await test('real orders follow the rule: 2, 1, 1 from zero gives half, one and a half, normal', async () => {
    const w = world({ live: true, log: true });
    try {
      const a = await w.offer(0, TWO);
      assert.equal(a.decision!.reason, 'accepted'); near(a.decision!.reservation!.requestedNotional, B / 2);
      assert.deepEqual(a.decision!.reservation!.sizeRule, { id: CRSI_SIZE_RULE, factor: 0.5, count: 2 });
      assert.equal(a.qty, 43.33, 'the order sent is half the ticket'); assert.deepEqual(a.budget, { balance: 1, pendingDebits: 0, available: 1 });
      await w.exit();
      const b = await w.offer(750, ONE);
      near(b.decision!.reservation!.requestedNotional, B + B / 2); assert.equal(b.qty, 130);
      assert.deepEqual(b.decision!.reservation!.sizeRule, { id: CRSI_SIZE_RULE, factor: 1.5, count: 1 });
      assert.deepEqual(b.budget, { balance: 0, pendingDebits: 0, available: 0 });
      await w.exit();
      const c = await w.offer(1500, ONE);
      near(c.decision!.reservation!.requestedNotional, B); assert.equal(c.qty, 86.66);
      assert.deepEqual(c.decision!.reservation!.sizeRule, { id: CRSI_SIZE_RULE, factor: 1, count: 1 });
      assert.deepEqual(c.budget, { balance: 0, pendingDebits: 0, available: 0 });
      // Cumulative requested on the three filled entries equals three plain tickets.
      const s = w.f.c.store.snapshot;
      const requested = Object.values(s.orders).filter(i => i.kind === 'open' && i.source === 'CRSI').reduce((n, i) => n + i.reservation!.requestedNotional, 0);
      near(requested, 3 * B);
      // The side log saw the same three sizes the owner used.
      const view = w.log!.summary();
      assert.equal(view.sizedByRule, 3); assert.equal(view.disagreements, 0); assert.equal(view.balance, 0);
      assert.deepEqual(Object.values(w.log!.snapshot.entries).map(e => [e.count, e.liveFactor, e.status]), [[2, 0.5, 'applied'], [1, 1.5, 'applied'], [1, 1, 'applied']]);
      // Discord says what was done and why.
      const notes = portfolioFillSummaries(s).filter(x => x.kind === 'open').map(x => portfolioFillFields(x).find(v => v.name === 'Four-day sizing')!.value);
      assert.deepEqual(notes, ['Half ticket · 2 higher closes of 4', 'One and a half tickets · 1 higher close of 4', 'Normal ticket · 1 higher close of 4']);
    } finally { w.cleanup(); }
  });

  await test('three or four higher closes, or no usable daily closes, keep the normal ticket and never block the entry', async () => {
    const w = world({ live: true });
    try {
      const a = await w.offer(0, THREE); assert.equal(a.qty, 86.66);
      assert.deepEqual(a.decision!.reservation!.sizeRule, { id: CRSI_SIZE_RULE, factor: 1, count: 3 });
      await w.exit();
      const b = await w.offer(750, null); assert.equal(b.decision!.reason, 'accepted'); assert.equal(b.qty, 86.66);
      assert.deepEqual(b.decision!.reservation!.sizeRule, { id: CRSI_SIZE_RULE, factor: 1, count: null });
    } finally { w.cleanup(); }
    const broken = world({ live: true, broken: true });
    try {
      const a = await broken.offer(0, TWO);
      assert.equal(a.decision!.reason, 'accepted'); assert.equal(a.qty, 86.66, 'a failing rule means the plain ticket');
      assert.equal(a.decision!.reservation!.sizeRule, undefined);
    } finally { broken.cleanup(); }
  });

  await test('the larger ticket is admitted or refused by the same capital check, with no fallback to another size', async () => {
    const w = world({ live: true });
    try {
      await w.offer(0, TWO); await w.exit();
      // Enough decision cash for the plain ticket, not for one and a half.
      const need = (n: number) => n / 3 + n * .002 + 2 * FEE * n;
      w.setCash((need(B) + need(B * 1.5)) / 2);
      const b = await w.offer(750, ONE);
      assert.equal(b.decision!.reason, 'shared_capital'); assert.equal(b.order, undefined); assert.equal(b.decision!.reservation, undefined);
      assert.deepEqual(b.budget, { balance: 1, pendingDebits: 0, available: 1 }, 'a refused entry spends nothing');
      w.setCash(19047.16);
      const c = await w.offer(1500, ONE); assert.equal(c.qty, 130, 'the half is still there for the next falling signal');
    } finally { w.cleanup(); }
  });

  await test('a larger entry that is sent but unresolved holds its half across a restart; its first fill spends it once', async () => {
    const w = world({ live: true });
    try {
      await w.offer(0, TWO); await w.exit();
      w.setFills(false);
      const b = await w.offer(750, ONE);
      assert.equal(b.qty, 130); assert(b.order && !b.order.terminal && b.order.appliedQty === 0, 'acknowledged, nothing filled');
      assert.deepEqual(b.budget, { balance: 1, pendingDebits: 1, available: 0 });
      w.restart();
      assert.deepEqual(crsiBudgetFromLedger(w.f.c.store.snapshot), { balance: 1, pendingDebits: 1, available: 0 }, 'the same answer from the ledger after restart');
      w.f.ex.fill(b.order!.link, 50, w.now()); await w.tick();
      assert.deepEqual(crsiBudgetFromLedger(w.f.c.store.snapshot), { balance: 0, pendingDebits: 0, available: 0 });
      w.f.ex.fill(b.order!.link, undefined, w.now()); w.time(w.now() + 5000); await w.tick();
      assert.deepEqual(crsiBudgetFromLedger(w.f.c.store.snapshot), { balance: 0, pendingDebits: 0, available: 0 }, 'later fills of the same order change nothing');
      assert.equal(ownerPosition(w.f.c.store.snapshot, b.order!.owner).qty, 130);
    } finally { w.cleanup(); }
  });

  await test('switch off: the plain ticket again, and a ledger holding sized entries still loads', async () => {
    const on = world({ live: true });
    try {
      const a = await on.offer(0, TWO); assert.equal(a.qty, 43.33); await on.exit();
    } finally { on.cleanup(); }
    const w = world({ live: true });
    try {
      await w.offer(0, TWO); await w.exit();
      w.f.restart(); // reload and validate the ledger with its sized entry
      const off = new PortfolioSetupRuntime(w.f.c, { request() {}, latest: () => ({ ready: false as const, reason: 'no feed' }) }, { entriesAllowed: () => true, feeRate: FEE, clock: () => w.now() });
      await off.serviceDueExits();
      assert.equal(crsiBudgetFromLedger(w.f.c.store.snapshot).balance, 1, 'the banked half stays on record while the rule is off');
    } finally { w.cleanup(); }
    const plain = world({ live: false });
    try {
      const a = await plain.offer(0, TWO);
      assert.equal(a.qty, 86.66); assert.equal(a.decision!.reservation!.sizeRule, undefined);
      assert.deepEqual(a.budget, { balance: 0, pendingDebits: 0, available: 0 });
    } finally { plain.cleanup(); }
  });

  await test('the allocator refuses a size rule that is malformed or attached to another setup', () => {
    const at = T + M, signal = (source: 'CRSI' | 'L2'): PortfolioSignal => ({ id: `x:${source}`, source, side: 1, decisionAt: at, eligibleAt: at, knownAt: at, expiresAt: at + 721 * M });
    const run = (source: 'CRSI' | 'L2', rule: unknown) => allocateGroup({ at, price: 100, priceKnownAt: at, equity: 19047.16, heldMargin: 0, feeRate: FEE,
      occupied: [], pending: [], signals: [signal(source)], sizingProfile: ADX_SIZING, sizeRules: { [`x:${source}`]: rule as SizeRule } })[0];
    near(run('CRSI', { id: CRSI_SIZE_RULE, factor: 1.5, count: 0 }).reservation!.requestedNotional, 13000);
    near(run('CRSI', { id: CRSI_SIZE_RULE, factor: 0.5, count: 2 }).reservation!.requestedNotional, B / 2);
    for (const bad of [{ id: CRSI_SIZE_RULE, factor: 2, count: 1 }, { id: CRSI_SIZE_RULE, factor: 0.5, count: 3 }, { id: CRSI_SIZE_RULE, factor: 1.5, count: 2 },
      { id: 'other', factor: 1, count: 2 }, { id: CRSI_SIZE_RULE, factor: 1.5, count: null }])
      assert.throws(() => run('CRSI', bad), /invalid size rule/, JSON.stringify(bad));
    assert.throws(() => run('L2', { id: CRSI_SIZE_RULE, factor: 0.5, count: 2 }), /invalid size rule/);
  });

  await test('the ledger-derived balance equals the study rule over 400 mixed outcomes and never goes negative', () => {
    let seed = 777, balance = 0, used = 0, n = 0;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const ledger: { orders: Record<string, unknown>; reservations: Record<string, unknown> } = { orders: {}, reservations: {} };
    for (let k = 0; k < 400; k++) {
      const count = Math.floor(rnd() * 5), took = rnd() < .8, derived = crsiBudgetFromLedger(ledger as never);
      assert.equal(derived.balance, balance); assert.equal(derived.available, balance);
      const { factor } = transferFactor(count, derived.available);
      const expected = count === 2 ? 0.5 : count <= 1 && balance > 0 ? 1.5 : 1; // HCBR01's own choose()
      assert.equal(factor, expected);
      if (!took) continue;
      ledger.orders['o' + k] = { kind: 'open', lotId: 's' + k, appliedQty: 1, terminal: true, reservation: { sizeRule: { id: CRSI_SIZE_RULE, factor, count } } };
      balance += factor === 0.5 ? 1 : factor === 1.5 ? -1 : 0; used += factor; n++;
      assert(balance >= 0); assert(used <= n + 1e-9); near(used + balance / 2, n);
    }
    assert.equal(crsiBudgetFromLedger(ledger as never).balance, balance);
  });

  await test('status and the watchdog show the switch and a config edit that is not loaded', () => {
    const text = formatPortfolioStatus({ writtenAt: T, crsiBudgetLive: true, crsiBudget: { balance: 2, pendingDebits: 1, available: 1 } } as never, T);
    assert.match(text, /CRSI four-day sizing: LIVE .* banked halves 2, available 1/);
    assert.doesNotMatch(formatPortfolioStatus({ writtenAt: T } as never, T), /four-day sizing/);
    const now = Date.UTC(2026, 11, 18, 22), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-feed-health-'));
    try {
      const base = { ...JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8')), enabled: true, mode: 'live', entryEnabled: true };
      fs.mkdirSync(path.join(dir, 'data'));
      const keys = (c: Record<string, unknown>, extra: Record<string, unknown>) => {
        fs.writeFileSync(path.join(dir, 'portfolio-live-config.json'), JSON.stringify(c));
        fs.writeFileSync(path.join(dir, base.healthFile), JSON.stringify({ writtenAt: now, uid: base.expectedAccountUid, policy: base.policy,
          enabled: true, mode: 'live', configuredEntryEnabled: true, pending: [], recovery: null, status: 'healthy', error: null, ...extra }));
        return portfolioHealth(dir, now).observations.map(o => o.key);
      };
      assert.deepEqual(keys(base, {}), []);
      assert.deepEqual(keys({ ...base, crsiBudgetLive: true }, {}), ['portfolio_config_restart_required'], 'switched on, owner not restarted');
      assert.deepEqual(keys({ ...base, crsiBudgetLive: true }, { crsiBudgetLive: true }), []);
      assert.deepEqual(keys(base, { crsiBudgetLive: true }), ['portfolio_config_restart_required'], 'switched off, owner not restarted');
      assert.deepEqual(keys({ ...base, crsiBudgetLive: 'yes' }, { crsiBudgetLive: false }), [], 'only exactly true switches it on');
    } finally {
      assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'portfolio-feed-health-'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (failures.length) {
    console.error(`portfolio CRSI size rule tests: ${failures.length} FAILED, ${cases.length} passed`);
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exitCode = 1; return;
  }
  console.log(`portfolio CRSI size rule tests passed (${cases.length} cases)`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
