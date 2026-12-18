/** Offline regressions for the December 18 operator decision: ladder first buy
 * $350 for new cycles (an open cycle keeps the first buy it opened with) and
 * new R3 entries switched off with exits unchanged. Real coordinator, main
 * runtime, driver, setup runtime and serial owner loop on the simulated
 * exchange. No exchange calls.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadBotConfig } from '../src/bot/bot-config';
import { StateManager } from '../src/bot/state';
import { calcAddSize } from '../src/bot/strategy';
import { installMainControl } from '../src/bot/portfolio/main-control-state';
import { mainInventoryKey, reserveApprovedMainAdd, type ApprovedMainAdd } from '../src/bot/portfolio/main-bridge';
import { mainCycleBase } from '../src/bot/portfolio/main-inventory';
import { validateMainPolicyConfig } from '../src/bot/portfolio/main-policy';
import { emptyLedger, ownerPosition, type PortfolioLedger } from '../src/bot/portfolio/ledger';
import { sealEntryPoll } from '../src/bot/portfolio/lifecycle';
import { PortfolioMainRuntime } from '../src/bot/portfolio/main-runtime';
import { PortfolioMainDriver } from '../src/bot/portfolio/main-driver';
import { PortfolioSetupRuntime } from '../src/bot/portfolio/setup-runtime';
import { PortfolioRuntime } from '../src/bot/portfolio/runtime';
import { MAIN_BASES, effectiveMainBase, effectiveR3Entry, ticketNotional, ADX_SIZING, type SizingProfile } from '../src/bot/portfolio/sizing';
import { assertMainConfigPinned, loadPortfolioConfig } from '../src/bot/portfolio/live-config';
import { portfolioHealth } from '../src/bot/portfolio/health';
import { formatPortfolioStatus } from '../src/bot/portfolio/status';
import type { SetupSource } from '../src/bot/portfolio/contract';
import { fixture } from './portfolio-bracket-tests';
import { policyInputs } from './portfolio-main-policy-tests';
import { seed, T } from './portfolio-execution-tests';

const config = loadBotConfig('bot-config.json'), M = 60000, CASH = 19047.16;
const noFeed = { request() {}, latest(): never { throw Error('no setup feed in this regression'); } };

/** A flat ladder on the simulated exchange. owner(base) is "start the owner
 * with this configured first buy"; it can be called again after a restart. */
async function book() {
  // Forty minutes after installation, so the unchanged 30-minute time gate is open.
  const START = T + 40 * M + 1000;
  const f = fixture(); let now = START;
  const time = (t: number) => { now = t; f.time(t); };
  time(now);
  const legacy = new StateManager(path.join(f.dir, 'legacy-unused.json')).get();
  f.c.store.transaction(s => installMainControl(s, legacy, T));
  const h = { bid: 100, quote: { at: now, bid: 100 } };
  const snapshot = f.ex.snapshot.bind(f.ex);
  f.ex.snapshot = async () => {
    h.quote = { at: now, bid: h.bid };
    return { ...await snapshot(), bid: h.bid, ask: h.bid,
      decisionCash: { balance: CASH, observedAt: now, scope: 'USDT_ONLY_HYPE_OWNED' as const } };
  };
  f.ex.onCancel = c => f.ex.terminal(c.link, 'Cancelled');
  f.ex.onSubmit = c => { if (!c.protection) f.ex.fill(c.link, undefined, now, h.bid); };
  const feed = { request() {}, latest: () => { const x = policyInputs(now, h.quote.bid); x.quote!.at = h.quote.at; return x; },
    decisionMark: () => ({ price: h.bid, priceKnownAt: now, markedThrough: Math.floor(now / M) * M }) };
  const owner = (base: number) => {
    const c = { ...config, basePositionUsdt: base };
    const main = new PortfolioMainRuntime(f.c, c, () => now);
    const driver = new PortfolioMainDriver(main, c, feed, { entriesAllowed: () => true, clock: () => now });
    const setups = new PortfolioSetupRuntime(f.c, noFeed, { entriesAllowed: () => false, feeRate: .00055, clock: () => now });
    return new PortfolioRuntime(f.c, driver, setups, () => now);
  };
  /** Reserved size of every ladder entry ever sent, oldest first. */
  const rungs = () => Object.values(f.c.store.snapshot.orders).filter(i => i.owner === 'main' && i.kind === 'open')
    .sort((a, b) => a.at - b.at).map(i => Number(i.reservation!.requestedNotional.toFixed(6)));
  return { f, h, owner, rungs, START, advance: (ms: number) => time(now + ms), cleanup: () => f.cleanup(),
    held: () => ownerPosition(f.c.store.snapshot, 'main').qty };
}
const approval = (s: PortfolioLedger, level: number, notional: number, at: number): ApprovedMainAdd => ({ id: `t:${at}:${level}`, at,
  price: 100, priceKnownAt: at, equity: CASH, equityKnownAt: at, feeRate: .00055, expectedInventory: mainInventoryKey(s), level, notional,
  gatesApproved: true, entriesPaused: false });

const cases: string[] = [], failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); cases.push(name); }
  catch (e) { failures.push(`${name}\n    ${(e as Error).stack?.split('\n').slice(0, 9).join('\n    ')}`); }
}

async function main() {
  await test('a new cycle is sized from the configured first buy: $350, then $472.50', async () => {
    const x = await book();
    try {
      const run = x.owner(350);
      await run.tick();
      assert.deepEqual(x.rungs(), [350]); assert.equal(x.held(), 3.5);
      x.advance(31 * M); await run.tick();
      assert.deepEqual(x.rungs(), [350, 472.5]);
      assert.equal(mainCycleBase(x.f.c.store.snapshot), 350);
      const s = x.f.c.store.snapshot, tp = Object.values(s.orders).filter(i => i.owner === 'main' && !i.terminal);
      assert.equal(tp.length, 1, 'both rungs share one TP'); assert.equal(tp[0].qty, x.held());
    } finally { x.cleanup(); }
  });

  await test('the full $350 schedule is the frozen 1.35 ladder: eleven rungs, $26,143.85', () => {
    const total = Array.from({ length: 11 }, (_, level) => calcAddSize(level, 350, 1.35)).reduce((a, b) => a + b, 0);
    assert.equal(Number(total.toFixed(2)), 26143.85);
    assert.deepEqual([...MAIN_BASES].sort((a, b) => a - b), [350, 800]);
  });

  await test('an open cycle keeps the first buy it opened with, across a restart, until it is flat', async () => {
    const paths: number[][] = [];
    for (const restart of [false, true]) {
      const x = await book();
      try {
        await x.owner(800).tick();
        assert.deepEqual(x.rungs(), [800]);
        // The operator changes the first buy to $350 while this cycle is open.
        if (restart) x.f.restart();
        let run = x.owner(350);
        x.advance(31 * M); await run.tick();
        assert.deepEqual(x.rungs(), [800, 1080], 'the open cycle stays on its $800 schedule');
        assert.equal(mainCycleBase(x.f.c.store.snapshot), 800);
        // A restart in the middle of the cycle reads the same answer from the ledger.
        if (restart) { x.f.restart(); run = x.owner(350); }
        x.advance(31 * M); await run.tick();
        assert.deepEqual(x.rungs(), [800, 1080, 1458]);
        // The cycle takes its profit and goes flat; the next cycle opens at $350.
        x.h.bid = 105;
        for (let i = 0; i < 4 && x.rungs().length === 3; i++) { x.advance(6000); await run.tick(); }
        const s = x.f.c.store.snapshot;
        assert(s.realizedBeforeFunding > 0, 'the $800 cycle closed in profit');
        assert.deepEqual(x.rungs(), [800, 1080, 1458, 350], 'the next cycle starts at the new first buy');
        assert.equal(mainCycleBase(s), 350); assert.equal(Object.values(s.lots).filter(p => p.owner === 'main').length, 1);
        paths.push(x.rungs());
      } finally { x.cleanup(); }
    }
    assert.deepEqual(paths[0], paths[1], 'restart reconciliation gives the same sizes as an uninterrupted run');
  });

  await test('rollback: a cycle opened at $350 keeps $350 after the first buy is set back to $800', async () => {
    const x = await book();
    try {
      await x.owner(350).tick();
      x.f.restart(); const run = x.owner(800);
      x.advance(31 * M); await run.tick();
      assert.deepEqual(x.rungs(), [350, 472.5]);
    } finally { x.cleanup(); }
  });

  await test('the bridge refuses a rung that is off its cycle\'s schedule, and any unknown first buy', async () => {
    const x = await book();
    try {
      let s = x.f.c.store.snapshot;
      assert.throws(() => reserveApprovedMainAdd(s, approval(s, 0, 500, x.START)), /frozen contract/);
      assert.throws(() => reserveApprovedMainAdd(s, approval(s, 0, 472.5, x.START)), /frozen contract/, 'a second-rung size cannot open a cycle');
      for (const base of [800, 350]) { const flat = x.f.c.store.snapshot; assert(reserveApprovedMainAdd(flat, approval(flat, 0, base, x.START))); }
      await x.owner(800).tick();
      s = x.f.c.store.snapshot;
      const at = x.START + 31 * M;
      assert.throws(() => reserveApprovedMainAdd(s, approval(s, 1, 472.5, at)), /frozen contract/, 'no $350 rung inside an $800 cycle');
      // The resting TP still blocks a reservation, as before; sizing alone is accepted.
      assert.equal(reserveApprovedMainAdd(s, approval(s, 1, 1080, at)), null);
    } finally { x.cleanup(); }
  });

  await test('owner-local settings: absent keeps today, unknown values block new risk', () => {
    assert.equal(effectiveMainBase(undefined, 800), 800); assert.equal(effectiveMainBase(350, 800), 350);
    assert.equal(effectiveMainBase(800, 800), 800);
    for (const bad of [500, 0, -350, '350', null, NaN, 350.5]) assert.equal(effectiveMainBase(bad, 800), null, String(bad));
    assert.equal(effectiveMainBase(undefined, 500), null, 'an unknown pinned value is not trusted either');
    assert.equal(effectiveR3Entry(undefined), true); assert.equal(effectiveR3Entry(true), true); assert.equal(effectiveR3Entry(false), false);
    for (const bad of ['false', 0, 1, null]) assert.equal(effectiveR3Entry(bad), null, String(bad));
    validateMainPolicyConfig({ ...config, basePositionUsdt: 350 }); validateMainPolicyConfig({ ...config, basePositionUsdt: 800 });
    assert.throws(() => validateMainPolicyConfig({ ...config, basePositionUsdt: 500 }), /unsupported main policy/);
    assert.throws(() => validateMainPolicyConfig({ ...config, addScaleFactor: 1.2 }), /unsupported main policy/);
  });

  await test('the pinned ladder config still refuses to arm on a wrong hash', () => {
    const repo = loadPortfolioConfig('portfolio-live-config.json');
    assertMainConfigPinned(repo); // bot-config.json is unchanged by this release
    assert.equal(config.basePositionUsdt, 800, 'the pinned file keeps the original first buy; $350 is an owner-local setting');
    assert.throws(() => assertMainConfigPinned({ ...repo, mainConfigSha256: '0'.repeat(64) }), /main config changed/);
    assert.equal(repo.mainBaseUsdt, undefined); assert.equal(repo.r3EntryEnabled, undefined);
  });

  const r3Poll = (at: number) => ({ windowAt: at, observedAt: at, sources: [{ source: 'R3' as const, status: 'signal',
    signal: { id: `R3:${at}`, source: 'R3' as const, side: -1 as const, decisionAt: at, eligibleAt: at + M, knownAt: at, expiresAt: at + 720 * M } }] });
  const mark = (at: number, disabledSources?: SetupSource[]) => ({ price: 100, priceKnownAt: at, equity: CASH, equityKnownAt: at,
    markedThrough: at, feeRate: .00055, sizingProfile: ADX_SIZING as SizingProfile, ...(disabledSources ? { disabledSources } : {}) });

  await test('R3 switched off: its signal is observed and sealed, never reserved, never retried', () => {
    const s = emptyLedger('555249668');
    const first = sealEntryPoll(s, r3Poll(T), mark(T, ['R3']));
    assert.equal(first.status, 'sealed');
    assert.deepEqual(first.decisions.map(d => [d.source, d.reason, !!d.reservation]), [['R3', 'source_disabled', false]]);
    assert.equal(Object.keys(s.reservations).length, 0);
    assert.equal(s.lifecycle!.entries.R3!.status, 'signal', 'the observation itself is recorded unchanged');
    assert.equal(sealEntryPoll(s, r3Poll(T), mark(T)).status, 'already_sealed', 're-enabling never submits a missed signal');
    assert.equal(Object.keys(s.reservations).length, 0);
  });

  await test('R3 flag absent or true behaves as today; other sources are unaffected by the R3 switch', () => {
    for (const disabled of [undefined, [] as SetupSource[]]) {
      const s = emptyLedger('555249668');
      const r = sealEntryPoll(s, r3Poll(T), mark(T, disabled));
      assert.deepEqual(r.decisions.map(d => [d.source, d.reason]), [['R3', 'accepted']]);
      assert.equal(r.decisions[0].reservation!.requestedNotional, ticketNotional('R3', ADX_SIZING));
      assert.equal(r.decisions[0].reservation!.owner, 'R3');
    }
    const f = fixture();
    try {
      seed(f.c.store, 'CRSI', T);
      const s = f.c.store.snapshot;
      assert.equal(Object.values(s.reservations)[0].source, 'CRSI');
    } finally { f.cleanup(); }
  });

  await test('an R3 position already open keeps its timeout exit while R3 entries are off', async () => {
    const f = fixture(); let now = T; const time = (t: number) => { now = t; f.time(t); };
    try {
      await f.entry('R3');
      assert(ownerPosition(f.c.store.snapshot, 'R3').qty > 0);
      f.ex.onSubmit = c => { if (!c.protection) f.ex.fill(c.link, undefined, now); };
      const setups = new PortfolioSetupRuntime(f.c, noFeed, { entriesAllowed: () => true, feeRate: .00055, clock: () => now,
        disabledSources: ['R3'] });
      time(T + 700 * M); await setups.serviceDueExits();
      assert(ownerPosition(f.c.store.snapshot, 'R3').qty > 0, 'not before the 12-hour timeout');
      const due = f.c.store.snapshot.lifecycle!.exits[Object.keys(f.c.store.snapshot.lots)[0]];
      assert.equal(due.reason, 'timeout'); assert.equal(due.dueAt - due.entryAt <= 721 * M, true);
      time(due.dueAt + 1000); await setups.serviceDueExits();
      assert.equal(ownerPosition(f.c.store.snapshot, 'R3').qty, 0, 'the timeout exit is unchanged');
    } finally { f.cleanup(); }
  });

  await test('an R3 entry reserved before the switch is released if unsubmitted; with the switch absent it is sent', async () => {
    for (const off of [true, false]) {
      const f = fixture(); const now = T;
      try {
        seed(f.c.store, 'R3', T);
        f.ex.onSubmit = c => { if (!c.protection) f.ex.fill(c.link, undefined, now); };
        const setups = new PortfolioSetupRuntime(f.c, noFeed, { entriesAllowed: () => true, feeRate: .00055, clock: () => now,
          ...(off ? { disabledSources: ['R3' as const] } : {}) });
        await setups.tick();
        const s = f.c.store.snapshot;
        if (off) {
          assert.equal(Object.keys(s.reservations).length, 0); assert.equal(f.ex.commands.length, 0);
          assert.equal(s.cancelledReservations.R3.reason, 'source_disabled'); assert.equal(ownerPosition(s, 'R3').qty, 0);
        } else {
          assert.equal(f.ex.commands.length, 1); assert(ownerPosition(s, 'R3').qty > 0);
        }
      } finally { f.cleanup(); }
    }
  });

  await test('status and the watchdog show the effective settings and a config edit that is not loaded', () => {
    const text = formatPortfolioStatus({ writtenAt: T, sizingProfile: ADX_SIZING, tickets: { PA07: 20000, L2: 13333.33, R5: 13333.33, SF08: 8666.67, CRSI: 8666.67, R3: 13000 },
      mainBaseUsdt: 350, mainCycleBaseUsdt: 800, r3EntryEnabled: false } as never, T);
    assert.match(text, /R3 OFF \(no new entries\)/); assert.match(text, /Ladder first buy: \$350\.00 for new cycles \| open cycle keeps \$800\.00 until flat/);
    const now = Date.UTC(2026, 11, 18, 18), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-feed-health-'));
    try {
      const base = { ...JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8')), enabled: true, mode: 'live', entryEnabled: true };
      fs.mkdirSync(path.join(dir, 'data'));
      const keys = (c: Record<string, unknown>, extra: Record<string, unknown>) => {
        fs.writeFileSync(path.join(dir, 'portfolio-live-config.json'), JSON.stringify(c));
        fs.writeFileSync(path.join(dir, base.healthFile), JSON.stringify({ writtenAt: now, uid: base.expectedAccountUid, policy: base.policy,
          enabled: true, mode: 'live', configuredEntryEnabled: true, pending: [], recovery: null, status: 'healthy', error: null, ...extra }));
        return portfolioHealth(dir, now).observations.map(o => o.key);
      };
      assert.deepEqual(keys(base, {}), [], 'a health file from before these fields means the defaults');
      const edited = { ...base, mainBaseUsdt: 350, r3EntryEnabled: false };
      assert.deepEqual(keys(edited, {}), ['portfolio_config_restart_required'], 'edited config, owner not restarted');
      assert.deepEqual(keys(edited, { mainBaseUsdt: 350, mainBaseOverride: 350, r3EntryEnabled: false }), []);
      assert.deepEqual(keys(edited, { mainBaseUsdt: 350, mainBaseOverride: 350, r3EntryEnabled: true }), ['portfolio_config_restart_required']);
      assert.deepEqual(keys(base, { mainBaseUsdt: 350, mainBaseOverride: 350, r3EntryEnabled: false }), ['portfolio_config_restart_required'], 'rollback not yet loaded');
    } finally {
      assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'portfolio-feed-health-'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (failures.length) {
    console.error(`portfolio ladder size / R3 tests: ${failures.length} FAILED, ${cases.length} passed`);
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exitCode = 1; return;
  }
  console.log(`portfolio ladder size / R3 tests passed (${cases.length} cases)`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
