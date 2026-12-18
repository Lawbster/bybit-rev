/** Offline fault/latency classification; no venue clients or production file writes. */
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { describeFeed, classifyPortfolioIssue, PortfolioIssueTracker } from '../src/bot/portfolio/feed-health';
import { PortfolioFeedPump } from '../src/bot/portfolio/feed-pump';
import { portfolioHealth, portfolioPendingRows } from '../src/bot/portfolio/health';
import { PortfolioFeedWorker } from '../src/bot/portfolio/feed-worker';
import { Aggressive10Context } from '../src/bot/aggressive10-context';
import { emptyOperationalWatchdogState, advanceOperationalIncidentState,
  markOperationalNotificationDelivered } from '../src/bot/operational-watchdog-state';

const now = Date.UTC(2026, 9, 11, 12, 34, 20), windowAt = Math.floor(now / 60000) * 60000;
let cases = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); cases++; } catch (e) { throw new Error(name, { cause: e }); }
}
function snapshot(at = now) {
  return { at, poll: { windowAt: Math.floor(at / 60000) * 60000, observedAt: at, sources: [] },
    health: { through: Math.floor(at / 60000) * 60000, gapAt: null, error: null, policyError: null }, loader: { error: null } } as unknown as NonNullable<Parameters<typeof describeFeed>[0]>;
}
const base = () => ({ feed: describeFeed(snapshot(), null, false, now, now), missingMain: [] as string[],
  error: null as string | null, recovery: null as string | null, executionIssue: null as string | null, indicatorError: null as string | null });
function highFixture() {
  const rows = Array.from({ length: 2880 }, (_, i) => ({ timestamp: windowAt - (2881 - i) * 60000,
    open: 80, high: 82, low: 79, close: 81, volume: 1 }));
  const high = new Aggressive10Context({ getCandles: async () => { throw Error('no fixture I/O'); } }, 'HYPEUSDT');
  Object.assign(high, { candles: rows });
  return { high, rows };
}
async function main() {
  await test('high rollover is bounded diagnostics, never permission or a gap/error exemption', () => {
    const { high, rows } = highFixture(), at = windowAt + 3000;
    const d = high.diagnostics(at);
    assert.equal(d.transport, 'minute_rollover'); assert.equal(d.bars, 2879);
    assert.equal(d.healthy, false); assert.equal(d.decisionReady, false);
    assert.equal(d.through, windowAt - 60000);
    const x = { ...base(), high: d, missingMain: ['high'] };
    assert.deepEqual(classifyPortfolioIssue(x), { kind: 'feed_delay', reason: 'high_minute_rollover' });
    assert.equal(high.diagnostics(windowAt + 9999).transport, 'minute_rollover');
    assert.equal(high.diagnostics(windowAt + 10000).transport, 'unavailable');
    assert.equal(high.diagnostics(windowAt + 60000).transport, 'unavailable');
    assert.equal(classifyPortfolioIssue({ ...x, high: high.diagnostics(windowAt + 10000) }).kind, 'fault');
    assert.equal(classifyPortfolioIssue({ ...x, missingMain: ['high', 'btc1h'] }).kind, 'fault');
    for (const k of ['error', 'recovery', 'executionIssue', 'indicatorError'] as const)
      assert.equal(classifyPortfolioIssue({ ...x, [k]: 'real_fault' }).kind, 'fault');
    assert.equal(classifyPortfolioIssue({ ...x, feed: { ...x.feed, fault: 'minute_feed_gap' } }).kind, 'fault');
    high.lastError = 'public_candles_rejected'; assert.equal(high.diagnostics(at).transport, 'unavailable');
    high.lastError = null;
    rows[100].high = 70; assert.equal(high.diagnostics(at).transport, 'unavailable'); rows[100].high = 82;
    rows[100].timestamp += 60000; assert.equal(high.diagnostics(at).transport, 'unavailable'); rows[100].timestamp -= 60000;
    Object.assign(high, { candles: rows.slice(1) }); assert.equal(high.diagnostics(at).transport, 'unavailable');
    Object.assign(high, { candles: [...rows.slice(1), { ...rows.at(-1)!, timestamp: windowAt - 60000 }] });
    assert.equal(high.diagnostics(at).transport, 'ready'); assert(high.snapshot(at).decisionReady);
    assert(high.snapshot(windowAt + 31000).healthy); assert(!high.snapshot(windowAt + 31000).decisionReady);
  });
  await test('same strict 5s and minute window, with distinct diagnoses', () => {
    assert.equal(describeFeed(snapshot(), null, false, now, now + 5000).transport, 'ready');
    assert.equal(describeFeed(snapshot(), null, false, now, now + 5001).transport, 'refresh_delayed');
    assert.equal(describeFeed(snapshot(windowAt + 59999), null, false, now, windowAt + 60000).transport, 'window_rollover');
    assert.equal(describeFeed(snapshot(now + 1), null, false, now, now).transport, 'clock_invalid');
    assert.equal(describeFeed(null, null, false, null, now).transport, 'bootstrapping');
    assert.equal(describeFeed(snapshot(), 'bad', false, now, now).transport, 'worker_error');
    assert.equal(describeFeed(snapshot(), null, true, now, now).fault, 'feed_worker_stopped');
  });
  await test('latest never turns diagnostic snapshots into permission or rewrites source time', () => {
    const w = Object.create(PortfolioFeedWorker.prototype);
    Object.assign(w, { value: snapshot(), failed: null, stopped: false, receivedAt: now });
    const r = w.latest(now + 4000); assert(r.ready); assert.equal(r.value.at, now);
    assert.equal(w.latest(now + 5001).ready, false);
    Object.assign(w, { value: snapshot(windowAt + 59999) });
    assert.equal(w.latest(windowAt + 60000).reason, 'window_rollover');
    Object.assign(w, { value: snapshot(now + 1) }); assert.equal(w.latest(now).ready, false);
  });
  await test('five-second settlement is a bounded wait, not an exemption for gaps or other faults', () => {
    const at = windowAt + 3000, v = snapshot(at);
    v.health.through = windowAt - 60000; v.health.gapAt = v.health.through;
    v.loader.settlement = { graceMs: 5000, pending: 1, error: null, nextMinute: windowAt - 60000,
      releaseAt: windowAt + 5000, revisions: 0, lastRevision: null };
    const d = describeFeed(v, null, false, at, at);
    assert.equal(d.transport, 'candle_settling'); assert.equal(d.fault, null);
    assert.equal(classifyPortfolioIssue({ ...base(), feed: d, missingMain: ['indicators'] }).kind, 'feed_delay');
    const w = Object.create(PortfolioFeedWorker.prototype);
    Object.assign(w, { value: v, failed: null, stopped: false, receivedAt: at });
    assert.equal(w.latest(at).ready, false, 'settlement must not enable trading');
    assert.equal(describeFeed(v, null, false, at, windowAt + 5000).fault, 'minute_feed_gap');
    v.health.error = 'conflicting finalized candle';
    assert.equal(describeFeed(v, null, false, at, at).fault, 'conflicting finalized candle');
    v.health.error = null; v.loader.error = 'journal_read_failed';
    assert.equal(describeFeed(v, null, false, at, at).fault, 'journal_read_failed');
    v.loader.error = null; v.health.through -= 60000; v.health.gapAt = v.health.through;
    assert.equal(describeFeed(v, null, false, at, at).fault, 'minute_feed_gap');
  });
  await test('timing does not mask retained candle/loader/policy faults', () => {
    for (const fault of ['candle', 'loader', 'policy', 'gap']) {
      const v = snapshot(now - 10000);
      if (fault === 'candle') v.health.error = 'conflicting_final_candle';
      if (fault === 'loader') v.loader.error = 'read_failed';
      if (fault === 'policy') v.health.policyError = 'policy_failed';
      if (fault === 'gap') v.health.gapAt = windowAt - 60000;
      const x = { ...base(), feed: describeFeed(v, null, false, now, now) };
      assert.equal(x.feed.transport, 'refresh_delayed'); assert.equal(classifyPortfolioIssue(x).kind, 'fault');
    }
  });
  await test('independent fault takes priority over delayed worker-derived indicators', () => {
    const x = { ...base(), feed: describeFeed(snapshot(now - 6000), null, false, now, now), missingMain: ['indicators'] };
    assert.equal(classifyPortfolioIssue(x).kind, 'feed_delay');
    for (const k of ['error', 'recovery', 'executionIssue', 'indicatorError'] as const)
      assert.deepEqual(classifyPortfolioIssue({ ...x, [k]: 'actual_fault' }), { kind: 'fault', reason: 'actual_fault' });
    assert.equal(classifyPortfolioIssue({ ...x, missingMain: ['hype4h', 'indicators'] }).kind, 'fault');
    assert.equal(classifyPortfolioIssue({ ...base(), missingMain: ['indicators'] }).kind, 'fault');
  });
  await test('fault and delay clocks are distinct and healthy resets them', () => {
    const t = new PortfolioIssueTracker();
    assert.equal(t.update({ kind: 'feed_delay', reason: 'refresh_delayed' }, now).feedDelaySince, now);
    const fault = t.update({ kind: 'fault', reason: 'read_failed' }, now + 100000);
    assert.equal(fault.faultSince, now + 100000); assert.equal(fault.feedDelaySince, null); assert.equal(fault.degradedSince, now);
    assert.equal(t.update({ kind: 'fault', reason: 'other_fault' }, now + 100001).faultSince, now + 100000);
    assert.equal(t.update({ kind: null, reason: null }, now + 100002).degradedSince, null);
  });
  await test('pump is single-flight, retries errors and stops cleanly', async () => {
    let calls = 0, errors = 0, release: () => void = () => {};
    const pump = new PortfolioFeedPump(async () => { calls++; await new Promise<void>(r => { release = r; }); throw new Error('fixture'); }, () => { errors++; });
    try {
      pump.request(); pump.request(); pump.request(); assert.equal(calls, 1);
      release(); await new Promise(r => setTimeout(r, 1150)); assert.equal(errors, 1); assert.equal(calls, 2);
      pump.stop(); release(); await new Promise(r => setTimeout(r, 20)); pump.request(); assert.equal(calls, 2);
    } finally { pump.stop(); release(); }
  });
  await test('watchdog delay warning/escalation never downgrades real faults or old health', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-feed-health-'));
    try {
      const c = { ...JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8')), enabled: true, mode: 'live', entryEnabled: true };
      fs.mkdirSync(path.join(dir, 'data'));
      fs.writeFileSync(path.join(dir, 'portfolio-live-config.json'), JSON.stringify(c));
      const d = describeFeed(snapshot(now - 10000), null, false, now - 10000, now);
      const h: any = { writtenAt: now, uid: c.expectedAccountUid, policy: c.policy, enabled: true, mode: c.mode,
        configuredEntryEnabled: true, pending: [], recovery: null, status: 'degraded', error: d.transport,
        degradedSince: now - 61000, tickMs: 11700, feed: { diagnostics: d },
        degradation: { kind: 'feed_delay', feedDelaySince: now - 61000, faultSince: null } };
      const read = () => { fs.writeFileSync(path.join(dir, c.healthFile), JSON.stringify(h)); return portfolioHealth(dir, now).observations; };
      let r = read(); assert.equal(r.length, 1); assert.equal(r[0].key, 'portfolio_feed_delayed'); assert.equal(r[0].severity, 'warning');
      assert.equal(r[0].evidence.snapshotAgeMs, 10000);
      h.degradation.feedDelaySince = now - 300000; assert.equal(read()[0].severity, 'critical');
      h.degradation.feedDelaySince = now - 59000; assert.equal(read().length, 0);
      h.feed.diagnostics = describeFeed(snapshot(), null, false, now, now);
      h.mainContext = { high: highFixture().high.diagnostics(windowAt + 3000) };
      h.error = 'high_minute_rollover'; assert.equal(read().length, 0);
      h.degradation.feedDelaySince = now - 61000;
      assert.equal(read()[0].key, 'portfolio_feed_delayed'); // stale timing report still escalates
      h.mainContext.high.transport = 'unavailable'; h.error = 'main_inputs_unavailable:high';
      h.degradation = { kind: 'fault', faultSince: now - 61000, feedDelaySince: null };
      assert.equal(read()[0].key, 'portfolio_degraded');
      h.feed.diagnostics = d; h.error = d.transport;
      h.degradation = { kind: 'feed_delay', feedDelaySince: now - 59000, faultSince: null };
      h.recovery = 'ownership_unknown'; assert.equal(read()[0].key, 'portfolio_degraded'); assert.equal(read()[0].severity, 'critical');
      h.recovery = null; h.feed.diagnostics.fault = 'conflicting_final_candle'; h.error = 'conflicting_final_candle';
      assert.equal(read()[0].key, 'portfolio_degraded');
      h.feed.diagnostics.transport = 'worker_stopped'; h.degradedSince = now; assert.equal(read()[0].severity, 'critical');
      h.feed = {}; delete h.degradation; h.error = 'snapshot_stale_or_outside_window'; h.degradedSince = now - 61000;
      assert.equal(read()[0].key, 'portfolio_degraded'); assert.equal(read()[0].severity, 'critical');
      h.writtenAt = now - 61000; assert(read().some(r => r.key === 'portfolio_owner_unavailable'));
      h.writtenAt = now; h.uid = 'wrong'; assert(read().some(r => r.key === 'portfolio_owner_unavailable'));
    } finally {
      assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'portfolio-feed-health-'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await test('execution delay has one debounced incident; real faults neither downgrade nor falsely clear it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-feed-health-'));
    try {
      const c = { ...JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8')), enabled: true, mode: 'live', entryEnabled: true };
      fs.mkdirSync(path.join(dir, 'data')); fs.writeFileSync(path.join(dir, 'portfolio-live-config.json'), JSON.stringify(c));
      const h: any = { writtenAt: now, uid: c.expectedAccountUid, policy: c.policy, enabled: true, mode: c.mode,
        configuredEntryEnabled: true, pending: [], recovery: null, status: 'healthy', error: null, tickMs: 15000,
        performance: { activeSince: now - 60000, reason: 'slow_service_loop', severity: 'warning',
          maxExitLatenessMs: 0, service: { refreshes: 1, accountMs: 2000, protectionMs: 1000 } } };
      let at = now;
      const read = () => {
        h.writtenAt = at; fs.writeFileSync(path.join(dir, c.healthFile), JSON.stringify(h));
        return portfolioHealth(dir, at);
      };
      const state = emptyOperationalWatchdogState(at);
      const poll = () => {
        const p = read(), result = advanceOperationalIncidentState({ now: at, state, ...p });
        for (const n of result.notifications) markOperationalNotificationDelivered(state, n, at);
        at += 30000; return result.notifications;
      };
      assert.equal(read().observations[0].key, 'portfolio_execution_delayed');
      assert.equal(poll().length, 0); // warning requires two watchdog observations
      assert.deepEqual(poll().map(n => n.lifecycle), ['active']);
      h.tickMs = 16000; assert.equal(poll().length, 0); // changing measurements are not new alerts
      h.recovery = 'ownership_unknown';
      assert(read().clearBlockedKeys.has('portfolio_execution_delayed'));
      assert.deepEqual(poll().map(n => [n.key, n.severity]), [['portfolio_degraded', 'critical']]);
      assert(!poll().some(n => n.key === 'portfolio_execution_delayed'));
      assert(state.incidents.portfolio_execution_delayed.active);
      h.recovery = null;
      assert(!poll().some(n => n.key === 'portfolio_execution_delayed'));
      h.performance.reason = 'exit_overdue'; h.performance.severity = 'critical';
      assert.deepEqual(poll().filter(n => n.key === 'portfolio_execution_delayed').map(n => n.lifecycle), ['escalated']);
      h.performance.activeSince = null; h.performance.reason = null; h.performance.severity = null;
      assert(!poll().some(n => n.key === 'portfolio_execution_delayed'));
      assert.deepEqual(poll().filter(n => n.key === 'portfolio_execution_delayed').map(n => n.lifecycle), ['cleared']);
      // Sustained expired-evidence add refusals are their own warning, with or
      // without a slow loop, and never replace or hide the latency incident.
      h.performance.addExpiry = { activeSince: null, reason: null, refusals: 9 };
      assert.equal(read().observations.length, 0);
      h.performance.addExpiry = { activeSince: at - 600000, reason: 'main_approval_expired', refusals: 40 };
      h.performance.reads = { account: { durationMs: 2425 } }; h.performance.service.lastRefreshMs = 4799;
      const refused = read().observations;
      assert.deepEqual(refused.map(r => [r.key, r.severity]), [['portfolio_main_add_expired', 'warning']]);
      assert.deepEqual(refused[0].evidence, { reason: 'main_approval_expired', refusals: 40, accountReadMs: 2425, lastRefreshMs: 4799 });
      h.performance.activeSince = at - 60000; h.performance.reason = 'slow_service_loop'; h.performance.severity = 'warning';
      assert.deepEqual(read().observations.map(r => r.key), ['portfolio_execution_delayed', 'portfolio_main_add_expired']);
      h.performance.addExpiry.reason = 'timing'; assert.deepEqual(read().observations.map(r => r.key), ['portfolio_execution_delayed']);
      fs.writeFileSync(path.join(dir, c.healthFile), '{');
      assert(portfolioHealth(dir, at).clearBlockedKeys.has('portfolio_main_add_expired'), 'unreadable health never clears it');
      delete h.performance; assert.equal(read().observations.length, 0); // existing schema unaffected
    } finally {
      assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'portfolio-feed-health-'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await test('unreadable health is never announced as recovery; a TP being cancelled is pending, not resting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-feed-health-'));
    try {
      const c = { ...JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8')), enabled: true, mode: 'live', entryEnabled: true };
      fs.mkdirSync(path.join(dir, 'data')); fs.writeFileSync(path.join(dir, 'portfolio-live-config.json'), JSON.stringify(c));
      const order = (o: Record<string, unknown>) => ({ owner: 'main', reason: 'TP', terminal: false,
        command: { protection: { kind: 'maker_tp' } }, ...o });
      const rows = portfolioPendingRows({ orders: {
        a: order({ link: 'a', at: now - 7200000, restingConfirmedAt: now - 7190000 }),
        b: order({ link: 'b', at: now - 7200000, restingConfirmedAt: now - 7190000, cancelRequestedAt: now - 90000 }),
        c: order({ link: 'c', at: now - 1000 }),
        d: order({ link: 'd', at: now - 7200000, terminal: true }) } } as never);
      assert.deepEqual(rows.map(r => [r.link, r.resting, r.at]),
        [['a', true, now - 7200000], ['b', false, now - 90000], ['c', false, now - 1000]]);
      const h: any = { writtenAt: now, uid: c.expectedAccountUid, policy: c.policy, enabled: true, mode: c.mode,
        configuredEntryEnabled: true, pending: [rows[0]], recovery: null, status: 'healthy', error: null, tickMs: 5000 };
      let at = now, readable = true;
      const read = () => {
        h.writtenAt = at; fs.writeFileSync(path.join(dir, c.healthFile), readable ? JSON.stringify(h) : '{');
        return portfolioHealth(dir, at);
      };
      assert.equal(read().observations.length, 0, 'verified resting protection is not a pending order');
      h.pending = [rows[2]]; assert.equal(read().observations.length, 0, 'a TP placed a second ago is not overdue');
      // A cancellation requested 90s ago and still unresolved, plus a recovery fault.
      h.pending = [rows[1]]; h.recovery = 'ownership_unknown';
      const state = emptyOperationalWatchdogState(at);
      const poll = () => {
        const p = read(), result = advanceOperationalIncidentState({ now: at, state, ...p });
        for (const n of result.notifications) markOperationalNotificationDelivered(state, n, at);
        at += 30000; return result.notifications.map(n => `${n.key}:${n.lifecycle}`);
      };
      assert.deepEqual(poll().sort(), ['portfolio_degraded:active', 'portfolio_order_pending:active']);
      readable = false;
      assert.deepEqual([...poll(), ...poll(), ...poll()], ['portfolio_health_unreadable:active']);
      assert(state.incidents.portfolio_degraded.active && state.incidents.portfolio_order_pending.active,
        'no reading is not a healthy reading');
      for (const key of ['portfolio_owner_unavailable', 'portfolio_feed_delayed', 'portfolio_degraded', 'portfolio_config_restart_required',
        'portfolio_order_pending', 'portfolio_execution_delayed', 'portfolio_main_add_expired'])
        assert(read().clearBlockedKeys.has(key), key);
      assert(!read().clearBlockedKeys.has('portfolio_health_unreadable'));
      // Readable and still faulty: nothing clears. Readable and healthy: everything does.
      readable = true;
      assert.deepEqual(poll(), []); assert.deepEqual(poll(), ['portfolio_health_unreadable:cleared']);
      h.pending = []; h.recovery = null;
      assert.deepEqual([...poll(), ...poll()].sort(), ['portfolio_degraded:cleared', 'portfolio_order_pending:cleared']);
    } finally {
      assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'portfolio-feed-health-'));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  console.log(`Portfolio feed health: ${cases} groups passed; no exchange calls`);
}
void main().catch(e => { console.error(e); process.exitCode = 1; });
