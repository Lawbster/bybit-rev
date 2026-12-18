/** Offline regression for the December 18 ladder-add incident: an approved add
 * with a resting main TP, at the signed-request latency measured that day.
 * Real coordinator, main runtime, driver and serial owner loop on a virtual
 * network. No exchange calls. Order and bracket evidence is stamped at
 * completion and the account snapshot at its start, as the live readers do.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadBotConfig } from '../src/bot/bot-config';
import { StateManager } from '../src/bot/state';
import { calcAddSize } from '../src/bot/strategy';
import { installMainControl } from '../src/bot/portfolio/main-control-state';
import { mainInventoryKey } from '../src/bot/portfolio/main-bridge';
import { PortfolioMainRuntime } from '../src/bot/portfolio/main-runtime';
import { PortfolioMainDriver } from '../src/bot/portfolio/main-driver';
import { PortfolioSetupRuntime } from '../src/bot/portfolio/setup-runtime';
import { PortfolioRuntime } from '../src/bot/portfolio/runtime';
import { fixture } from './portfolio-bracket-tests';
import { policyInputs } from './portfolio-main-policy-tests';
import { seed, T } from './portfolio-execution-tests';

const config = loadBotConfig('bot-config.json'), M = 60000, H = 60 * M;
// December 18 health trace at about 400ms per signed request: account read
// 2.4s (six sequential rounds), main TP read 1.0s, bracket read 1.0s.
const ACCOUNT = 6, ORDER = 2.5, BRACKET = 2.5, CANCEL = 1, SUBMIT = 1;
type Final = 'ok' | 'gate' | 'pause' | 'stale_cash';
interface Options { requestMs: number; bracket: boolean; approved?: boolean; final?: Final }

async function pass(o: Options) {
  const f = fixture(); let now = T;
  const time = (t: number) => { now = t; f.time(t); };
  try {
    const legacy = new StateManager(path.join(f.dir, 'legacy-unused.json')).get();
    f.c.store.transaction(s => installMainControl(s, legacy, T));
    const main = new PortfolioMainRuntime(f.c, config, () => now);
    const first = await main.openApproved({ id: 'r0', at: now, price: 100, priceKnownAt: now, equity: 19047.16, equityKnownAt: now,
      feeRate: .00055, expectedInventory: mainInventoryKey(f.c.store.snapshot), level: 0, notional: calcAddSize(0, 800, 1.35),
      gatesApproved: true, entriesPaused: false });
    assert.equal(first.state, 'submitted'); f.ex.fill(first.link!); await main.maintain();
    if (o.bracket) { time(T + M); await f.entry('PA07'); }
    // Thirty minutes after the last rung the unchanged time gate approves; five
    // minutes after it, the add is refused for timing before any account read.
    time(T + (o.approved === false ? 5 * M : 2 * H) + 1000);
    const tp = await main.maintainTarget({ bid: 100, at: now, tick: .01 });
    assert(tp.link, 'main TP must be resting before the measured pass');

    let reads = 0, postCancelReads = 0, cancels = 0, cancelled = false, allowed = true, quoteAt = now;
    const delay = async (ms: number) => { const end = now + ms; await Promise.resolve(); time(Math.max(now, end)); };
    const observe = f.ex.observe.bind(f.ex), attached = f.ex.attached.observe, snapshot = f.ex.snapshot.bind(f.ex);
    f.ex.observe = async c => { await delay(ORDER * o.requestMs); return observe(c); };
    f.ex.attached.observe = async (...args) => { await delay(BRACKET * o.requestMs); return attached(...args); };
    f.ex.snapshot = async () => {
      const at = now; reads++; if (cancelled) postCancelReads++;
      const last = cancelled && postCancelReads === 2; // the read inside open()
      await delay(ACCOUNT * o.requestMs);
      if (last && o.final === 'pause') allowed = false;
      quoteAt = at;
      return { ...await snapshot(), observedAt: at, decisionCash: { balance: 19047.16,
        observedAt: last && o.final === 'stale_cash' ? at - 5001 : at, scope: 'USDT_ONLY_HYPE_OWNED' as const } };
    };
    f.ex.onCancel = c => { cancels++; time(now + CANCEL * o.requestMs); cancelled = true; f.ex.terminal(c.link, 'Cancelled'); };
    f.ex.onSubmit = c => { time(now + SUBMIT * o.requestMs); if (!c.reduceOnly) f.ex.fill(c.link, undefined, now); };
    const feed = { request() {}, latest: () => {
      const x = policyInputs(now); x.quote!.at = quoteAt;
      if (o.final === 'gate' && cancelled && postCancelReads >= 2) x.btc1h = null;
      return x;
    }, decisionMark: () => ({ price: 100, priceKnownAt: now, markedThrough: Math.floor(now / M) * M }) };
    const driver = new PortfolioMainDriver(main, config, feed, { entriesAllowed: () => allowed, clock: () => now });
    const setups = new PortfolioSetupRuntime(f.c, { request() {}, latest() { throw Error('no setup feed in main regression'); } },
      { entriesAllowed: () => false, feeRate: .00055, clock: () => now });
    const runtime = new PortfolioRuntime(f.c, driver, setups, () => now);
    const start = now, commands = f.ex.commands.length;
    let error: unknown = null, report: Awaited<ReturnType<PortfolioRuntime['tick']>> | null = null;
    try { report = await runtime.tick(); } catch (e) { error = e; }
    const s = f.c.store.snapshot;
    const resting = Object.values(s.orders).filter(i => i.owner === 'main' && !i.terminal && i.command?.protection);
    return { o, report, error, elapsed: now - start, reads, cancels, tp: tp.link!,
      result: report?.add.result ?? null, refreshes: f.c.serviceTiming.refreshes,
      opens: f.ex.commands.slice(commands).filter(c => !c.reduceOnly).length,
      rungs: s.mainControl!.memory.positions.length, resting,
      reservations: Object.keys(s.reservations).length, childCancels: f.ex.cancelled.length,
      bracketsOpen: Object.values(s.brackets ?? {}).filter(b => b.completedAt === undefined).length };
  } finally { f.cleanup(); }
}
type Result = Awaited<ReturnType<typeof pass>>;
const label = (r: Result) => `${JSON.stringify(r.o)} -> ${JSON.stringify(r.result)} reads=${r.reads} elapsed=${r.elapsed}`
  + (r.error ? ` error=${(r.error as Error).message}` : '');
function added(r: Result) {
  assert.equal(r.error, null, label(r));
  assert.equal(r.result?.state, 'submitted', label(r));
  assert.equal(r.opens, 1, label(r)); assert.equal(r.rungs, 2, label(r)); assert.equal(r.cancels, 1, label(r));
  assert.equal(r.reservations, 0, label(r));
  assert.equal(r.resting.length, 1, 'both rungs get exactly one TP on the same pass');
  assert.notEqual(r.resting[0].link, r.tp); assert.equal(r.resting[0].qty, 18.8);
  assert.equal(r.childCancels, 0, 'another owner\'s bracket is never touched');
  assert.equal(r.bracketsOpen, r.o.bracket ? 1 : 0);
}
/** Refused after the TP was cancelled: nothing sent, nothing left reserved, and
 * the remaining rung is protected again before the pass ends. */
function refused(r: Result, reason: string) {
  assert.equal(r.error, null, label(r));
  assert.equal(r.result?.state, 'blocked', label(r)); assert.equal(r.result?.reason, reason, label(r));
  assert.equal(r.opens, 0, label(r)); assert.equal(r.rungs, 1); assert.equal(r.reservations, 0);
  assert.equal(r.cancels, 1, 'the refusal under test happens at the final read, after cancellation');
  assert.equal(r.resting.length, 1); assert.notEqual(r.resting[0].link, r.tp); assert.equal(r.resting[0].qty, 8);
  assert.equal(r.childCancels, 0);
}
const cases: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); cases.push(name); } catch (e) { throw new Error(name, { cause: e }); }
}
async function main() {
  const timings: Record<string, { requestMs: number; elapsedMs: number; accountReads: number }> = {};
  let today!: Result;
  await test('December 18 case: resting main TP plus one bracket at 400ms per request adds the rung', async () => {
    today = await pass({ requestMs: 400, bracket: true }); added(today);
    timings.addWithBracket400 = { requestMs: 400, elapsedMs: today.elapsed, accountReads: today.reads };
  });
  await test('ladder-only add at 400ms per request', async () => {
    const r = await pass({ requestMs: 400, bracket: false }); added(r);
    timings.addLadderOnly400 = { requestMs: 400, elapsedMs: r.elapsed, accountReads: r.reads };
  });
  await test('doubling request latency doubles the pass and still adds', async () => {
    const r = await pass({ requestMs: 800, bracket: true }); added(r);
    assert.equal(r.reads, today.reads); assert.equal(r.elapsed, 2 * today.elapsed);
    timings.addWithBracket800 = { requestMs: 800, elapsedMs: r.elapsed, accountReads: r.reads };
  });
  await test('an account read slower than five seconds fails closed before any cancellation', async () => {
    const r = await pass({ requestMs: 900, bracket: true });
    assert.match((r.error as Error)?.message ?? '', /stale or future exchange evidence/, label(r));
    assert.equal(r.cancels, 0); assert.equal(r.opens, 0); assert.equal(r.rungs, 1); assert.equal(r.reservations, 0);
    assert.equal(r.resting.length, 1); assert.equal(r.resting[0].link, r.tp);
  });
  await test('a pass with no approved add performs one refresh', async () => {
    const r = await pass({ requestMs: 400, bracket: true, approved: false });
    assert.equal(r.error, null, label(r)); assert.equal(r.result?.reason, 'timing', label(r));
    assert.equal(r.reads, 1, label(r)); assert.equal(r.refreshes, 1);
    assert.equal(r.elapsed, (ORDER + BRACKET + ACCOUNT) * 400);
    assert.equal(r.cancels, 0); assert.equal(r.resting[0].link, r.tp);
    timings.noAdd400 = { requestMs: 400, elapsedMs: r.elapsed, accountReads: r.reads };
  });
  await test('a gate withdrawn by the final read refuses the add and restores the TP', async () => {
    refused(await pass({ requestMs: 400, bracket: true, final: 'gate' }), 'btc1h_unavailable');
  });
  await test('a pause arriving by the final read refuses the add and restores the TP', async () => {
    refused(await pass({ requestMs: 400, bracket: true, final: 'pause' }), 'paused');
  });
  await test('capital evidence older than five seconds at the final read is still refused', async () => {
    refused(await pass({ requestMs: 400, bracket: true, final: 'stale_cash' }), 'main_capital_or_price_expired');
  });
  await test('admission proof serves maintenance only: unchanged book, same cycle, never an order', async () => {
    const f = fixture();
    try {
      await f.entry('SF08'); f.time(T + M);
      let reads = 0; const snapshot = f.ex.snapshot.bind(f.ex);
      f.ex.snapshot = async () => { reads++; return { ...await snapshot(),
        decisionCash: { balance: 19047.16, observedAt: T + M, scope: 'USDT_ONLY_HYPE_OWNED' as const } }; };
      assert(await f.c.admissionEvidence()); assert.equal((await f.c.maintain()).issue, null);
      assert.equal(reads, 2, 'no reuse outside the serial owner cycle');
      reads = 0;
      await f.c.withServiceCycle(async () => {
        assert(await f.c.admissionEvidence()); assert.equal(reads, 1);
        assert.equal((await f.c.maintain()).issue, null); assert.equal(reads, 1);
        assert.equal(f.c.serviceTiming.reusedMaintenance, 1);
        assert(await f.c.admissionEvidence()); assert.equal(reads, 2, 'admission itself is never served from the proof');
        seed(f.c.store, 'CRSI', T + M, 'fresh-open');
        const opened = await f.c.open('fresh-open');
        assert.equal(opened.state, 'submitted'); assert.equal(reads, 3, 'submission takes its own read');
        f.ex.fill(opened.link!); assert.equal((await f.c.maintain()).issue, null);
        assert.equal(reads, 4, 'a changed book is read again');
      });
      reads = 0;
      await f.c.requestExit('setup0', 'timeout'); f.ex.autoCancel = true;
      await f.c.withServiceCycle(async () => {
        const sent = f.ex.commands.length;
        await f.c.admissionEvidence(); const afterAdmission = reads;
        await f.c.maintain();
        assert(reads > afterAdmission, 'a pending exit is advanced on fresh evidence, never skipped by reuse');
        assert(f.ex.cancelled.length > 0 && f.ex.commands.length > sent, 'the pending exit progressed');
      });
    } finally { f.cleanup(); }
  });
  const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
  const files = ['scripts/portfolio-add-latency-tests.ts', 'scripts/portfolio-bracket-tests.ts', 'scripts/portfolio-execution-tests.ts',
    'scripts/portfolio-main-policy-tests.ts', 'bot-config.json', 'src/bot/portfolio/execution-coordinator.ts',
    'src/bot/portfolio/main-runtime.ts', 'src/bot/portfolio/main-driver.ts', 'src/bot/portfolio/main-policy.ts',
    'src/bot/portfolio/main-bridge.ts', 'src/bot/portfolio/runtime.ts', 'src/bot/portfolio/setup-runtime.ts'];
  const code = Object.fromEntries(files.map(file => [file, hash(fs.readFileSync(file))]));
  const out = `backtests/portfolio-add-latency-verification/${hash(JSON.stringify(code)).slice(0, 16)}`;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(`${out}/verification.json`, JSON.stringify({ code, cases, checks: cases.length, timings,
    latencyModel: { accountRounds: ACCOUNT, orderRounds: ORDER, bracketRounds: BRACKET, cancelRounds: CANCEL, submitRounds: SUBMIT },
    realExchangeCalls: 0, economicReplays: 0,
    scope: 'ladder add path on a virtual network; simulated timings, not predicted VPS timings; no live transport' }, null, 2) + '\n');
  console.log(`portfolio add latency tests passed (${cases.length} cases)\n${JSON.stringify(timings)}\n${out}/verification.json`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
