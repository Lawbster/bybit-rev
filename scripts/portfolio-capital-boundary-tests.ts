/** Capital boundary regressions for HCBR01 item 1.
 *
 * Part I reads the sealed audit of the November 11 fill on the October stress
 * account (scripts/portfolio-hype-crsi-capital-boundary.cjs) and pins the exact
 * numbers, both sides of the boundary and the separately tested correction.
 * Part II runs the REAL coordinator on the simulated exchange and shows the live
 * form of the same weakness: an entry admitted before submission can fail the
 * owner's standing limit right after it fills. No exchange calls.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { admission, decisionReserves, fillReserves, type ExecutedRequest } from '../src/bot/portfolio/capital';
import { prospectiveFillLimit } from '../src/bot/portfolio/fill-safety';
import { ownedTotals, ownerPosition, type PortfolioLedger } from '../src/bot/portfolio/ledger';
import { orderQuantity } from '../src/bot/portfolio/order-command';
import { MINUTE as M } from '../src/bot/portfolio/contract';
import { fixture } from './portfolio-bracket-tests';
import { seed, rules, T } from './portfolio-execution-tests';

const FEE = .00055, near = (a: number, b: number, eps = 1e-6) => assert(Math.abs(a - b) <= eps, `${a} != ${b}`);
const cases: string[] = [], failures: string[] = [], notes: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); cases.push(name); }
  catch (e) { failures.push(`${name}\n    ${(e as Error).stack?.split('\n').slice(0, 8).join('\n    ')}`); }
}
/** Every owned lot as the coordinator's standing limit lists it. */
function opens(s: PortfolioLedger): ExecutedRequest[] {
  return Object.values(s.lots).map(p => {
    const i = Object.values(s.orders).find(o => o.kind === 'open' && o.lotId === p.id)!;
    return { ...i.reservation!, ...(i.command?.bracket ? { stop: Number(i.command.bracket.stop) } : {}), qty: p.qty, price: p.cost / p.qty };
  });
}

async function main() {
  const dir = 'backtests/portfolio-opportunity-discovery/hcbr01-capital-boundary-20261218';
  await test('sealed audit: the November 11 fill, both sides of the boundary, and the separately tested correction', () => {
    if (!fs.existsSync(`${dir}/complete.json`)) { notes.push('research audit not on this machine; Part I skipped'); return; }
    const sha = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    const seal = JSON.parse(fs.readFileSync(`${dir}/complete.json`, 'utf8'));
    assert.equal(JSON.stringify(seal).includes(sha(`${dir}/result.json`)), true, 'audit output changed after sealing');
    const r = JSON.parse(fs.readFileSync(`${dir}/result.json`, 'utf8')), t = r.trace;
    assert.equal(t.utc, '2026-11-11T23:02:00.000Z'); assert.equal(t.source, 'PA07'); assert.equal(t.side, -1);
    // The simulator accepted with $5.04 to spare; the independent proof found a $5.29 shortfall.
    near(t.sealedBroker.headroom, 5.043855602300027, 1e-5); near(t.independentProof.headroom, -5.292198660510621, 1e-5);
    // Exactly three differences, nothing else: the new position's closing fee, and
    // marking the new and the existing positions at the minute open instead of the fill price.
    near(t.bridge.closingFeeOfNewPosition, -t.qty * t.fillPrice * FEE, 1e-6);
    near(t.bridge.closingFeeOfNewPosition + t.bridge.newPositionMarkedAtOpen + t.bridge.otherPositionsMarkedAtOpen, t.bridge.total, 1e-6);
    near(t.sealedBroker.headroom + t.bridge.total, t.independentProof.headroom, 1e-5);
    // The decision one minute earlier had thirty cents to spare in BOTH checks.
    assert(t.decisionPhase.passedBoth); near(t.decisionPhase.brokerHeadroom, t.decisionPhase.proofHeadroom, 1e-9);
    assert(t.decisionPhase.brokerHeadroom > 0 && t.decisionPhase.brokerHeadroom < 1);
    // Either side of the boundary, equity shifted and nothing else.
    const verdict = (extra: number) => r.boundary.find((b: { extraEquity: number }) => b.extraEquity === extra);
    assert.deepEqual([verdict(-5.05).sealedBrokerAccepts, verdict(-5.03).sealedBrokerAccepts], [false, true]);
    assert.deepEqual([verdict(5.28).proofAccepts, verdict(5.30).proofAccepts], [false, true]);
    assert.deepEqual([verdict(0).sealedBrokerAccepts, verdict(0).proofAccepts], [true, false], 'the original failure stands');
    // Correction tested separately on the same parent and candidate: reserves unchanged.
    assert.equal(r.sealedStudyUntouched, true); assert.equal(r.seed, 18055.6);
    assert.deepEqual(r.parentChanges, { decisions: [], fillsRemoved: [], fillsAdded: [] }, 'the parent is identical under the consistent check');
    assert.equal(r.fillChecks.parentSealedPassConsistentFail, 0);
    assert.equal(r.sealed.candidate.proofPassed, false); assert.equal(r.consistent.candidate.proofPassed, true);
    assert.deepEqual(r.candidateChanges.decisions.map((d: { source: string; was: string; now: string }) => [d.source, d.was, d.now]),
      [['PA07', 'accepted', 'fill_capital'], ['CRSI', 'shared_capital', 'accepted']]);
    assert.equal(r.fillChecks.candidateSealedPassConsistentFail.length, 1);
    near(r.candidateMinusParent.sealed, 1751.140303500113, 1e-4); near(r.candidateMinusParent.consistent, 1943.1593004413826, 1e-4);
    assert(r.consistent.candidate.minimumFillHeadroom > 0 && r.consistent.candidate.minimumDecisionHeadroom > 0);
  });

  /** One auxiliary long already open, then a bracketed PA07 short admitted at `equityOf`. */
  async function live(equityOf: (pre: number, post: number) => number) {
    const f = fixture();
    try {
      await f.entry('CRSI'); f.time(T + M); seed(f.c.store, 'PA07', T + M);
      const s = f.c.store.snapshot, r = s.reservations.PA07, held = ownedTotals(s).heldMargin, price = 100;
      const qty = Number(orderQuantity(r.requestedNotional / price, price, rules, false));
      // Lowest equity admission accepts, and lowest equity that still meets the standing limit after the fill.
      const d = decisionReserves(held, [r]), pre = Math.max(d.required, d.reserve) + 2 * FEE * r.requestedNotional;
      const entry: ExecutedRequest = { ...r, qty, price }, lots = opens(s);
      const limit = fillReserves(held + qty * price / 3, [...lots, entry]), entryFee = FEE * qty * price;
      const post = Math.max(limit.fillRequired, limit.fillReserve) + entryFee;
      const equity = equityOf(pre, post);
      assert.equal(admission(equity, held, [r], FEE).pass, equity >= pre);
      const preview = prospectiveFillLimit({ equity, heldMargin: held, lots, entry, feeRate: FEE });
      f.ex.extra = { equity, availableBalance: equity };
      const opened = await f.c.open('PA07');
      if (opened.state === 'submitted') {
        f.ex.fill(opened.link!); f.ex.createPair(opened.link!);
        f.ex.extra = { equity: equity - entryFee, availableBalance: equity - entryFee }; // the venue has charged the entry fee
        await f.c.maintain();
      }
      return { f, pre, post, equity, preview, opened, entryFee, owner: r.owner, addOnOfExistingLot: lots[0].qty * lots[0].price * .002 };
    } catch (e) { f.cleanup(); throw e; }
  }

  await test('live: admission ignores the add-on of lots already open, so a band of equity is admitted and then latches recovery', async () => {
    const x = await live((pre, post) => (pre + post) / 2);
    try {
      // The band: the existing lot's 0.2% add-on less the unspent closing-fee allowance (to within lot rounding).
      near(x.post - x.pre, x.addOnOfExistingLot - x.entryFee, .5);
      assert(x.post - x.pre > 5);
      assert.equal(x.opened.state, 'submitted', 'admitted before submission');
      const s = x.f.c.store.snapshot;
      assert.equal(s.recovery, 'filled_capital_limit', 'and the standing limit fails as soon as it has filled');
      assert(ownerPosition(s, x.owner).qty > 0, 'the executed fill stays owned');
      assert.equal(Object.values(s.brackets!).filter(b => b.completedAt === undefined).length, 1, 'with its attached protection');
      // Reconciled, still serviced: the owned exit goes through while recovery blocks new risk.
      x.f.time(T + 2 * M); seed(x.f.c.store, 'L2', T + 2 * M);
      const blocked = x.f.c.store.snapshot;
      assert.equal(blocked.decisions.at(-1)!.reason, 'entries_blocked'); assert.equal(blocked.reservations.L2, undefined);
      await x.f.c.requestExit(x.owner, 'timeout'); x.f.ex.autoCancel = true; await x.f.c.maintain();
      const close = x.f.ex.commands.at(-1)!; assert(close.reduceOnly && close.orderType === 'Market');
      // The same shortfall, seen BEFORE submission from values known then.
      assert.equal(x.preview.pass, false); near(x.preview.headroom, x.equity - x.post, 1e-6);
    } finally { x.f.cleanup(); }
  });

  await test('live: either side of the band behaves as intended', async () => {
    const below = await live(pre => pre - .01);
    try {
      assert.equal(below.opened.state, 'blocked'); assert.equal(below.opened.reason, 'execution_capital');
      assert.equal(below.f.ex.commands.filter(c => c.bracket).length, 0); assert.equal(below.f.c.store.snapshot.recovery, null);
    } finally { below.f.cleanup(); }
    const edge = await live((_, post) => post - .01);
    try {
      assert.equal(edge.opened.state, 'submitted'); assert.equal(edge.f.c.store.snapshot.recovery, 'filled_capital_limit');
      assert.equal(edge.preview.pass, false);
    } finally { edge.f.cleanup(); }
    const above = await live((_, post) => post + .01);
    try {
      assert.equal(above.opened.state, 'submitted'); assert.equal(above.f.c.store.snapshot.recovery, null);
      assert.equal(above.preview.pass, true); assert(above.preview.headroom > 0 && above.preview.headroom < .02);
    } finally { above.f.cleanup(); }
  });

  await test('pre-submission view: exact at the boundary, stricter with an adverse-fill allowance, never looser', () => {
    const lot: ExecutedRequest = { owner: 'setup0', side: 1, requestedNotional: 13333.33, decisionPrice: 100, qty: 133.33, price: 100 };
    const entry: ExecutedRequest = { owner: 'setup1', side: -1, requestedNotional: 20000, decisionPrice: 100, stop: 102.2, qty: 200, price: 100 };
    const held = lot.qty * lot.price / 3, base = { heldMargin: held, lots: [lot], entry, feeRate: FEE };
    const limit = fillReserves(held + entry.qty * entry.price / 3, [lot, entry]);
    const need = Math.max(limit.fillRequired, limit.fillReserve), edge = need + FEE * 20000;
    assert.equal(prospectiveFillLimit({ ...base, equity: edge }).pass, true); near(prospectiveFillLimit({ ...base, equity: edge }).headroom, 0, 1e-9);
    assert.equal(prospectiveFillLimit({ ...base, equity: edge - .01 }).pass, false);
    // Five basis points worse on $20,000: equity falls $10 at once; margin and the
    // 0.2% reserve are taken on the slightly smaller notional, giving back about $3.36.
    const stressed = prospectiveFillLimit({ ...base, equity: edge, adverseBps: 5 });
    assert.equal(stressed.pass, false); near(stressed.headroom, -10 + FEE * 10 + 10 / 3 + 10 * .002, 1e-6);
    for (const equity of [edge - 50, edge, edge + 50])
      assert(prospectiveFillLimit({ ...base, equity, adverseBps: 5 }).headroom <= prospectiveFillLimit({ ...base, equity }).headroom);
    // What admission alone accepts at real sizes: the band is the existing lot's add-on less the unspent closing fee.
    const d = decisionReserves(held, [entry]), pre = Math.max(d.required, d.reserve) + 2 * FEE * entry.requestedNotional;
    near(edge - pre, lot.qty * lot.price * .002 - FEE * 20000, 1e-6);
    assert(admission(pre, held, [entry], FEE).pass && !prospectiveFillLimit({ ...base, equity: pre }).pass);
  });

  if (failures.length) {
    console.error(`portfolio capital boundary tests: ${failures.length} FAILED, ${cases.length} passed`);
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exitCode = 1; return;
  }
  console.log(`portfolio capital boundary tests passed (${cases.length} cases)${notes.length ? '; ' + notes.join('; ') : ''}`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
