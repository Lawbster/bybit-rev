import assert from 'assert/strict';
import { emptyLedger, reserveGroup, prepareOpen, prepareClose, applyExecution, finishOrder } from '../src/bot/portfolio/ledger';
import { portfolioFillSummaries, portfolioFillFields, portfolioFillTitle } from '../src/bot/portfolio/fill-summary';
const at = Date.UTC(2026, 9, 13);
function example(side: 1 | -1, closePrices: number[]) {
  const s = emptyLedger('123'), source = side === 1 ? 'CRSI' : 'R5';
  const r = reserveGroup(s, { at, price: 100, priceKnownAt: at, equity: 19000, feeRate: .00055,
    signals: [{ id: 'lot', source, side, decisionAt: at, eligibleAt: at, knownAt: at, expiresAt: at + 86400000 }] })[0].reservation!;
  prepareOpen(s, r, 2, 'entry', at);
  applyExecution(s, { id: 'e', link: 'entry', orderId: 'openVenue', at, side: side === 1 ? 'Buy' : 'Sell',
    positionIdx: side === 1 ? 1 : 2, qty: 2, price: 100, fee: 1 }, at);
  finishOrder(s, 'entry', 'Filled', 2, at);
  for (const [n, price] of closePrices.entries()) {
    const link = `exit${n}`, time = at + n + 1;
    prepareClose(s, { owner: r.owner, link, at: time, reason: 'target', allocations: [{ lotId: 'lot', qty: 1 }] });
    applyExecution(s, { id: link, link, orderId: 'oneChildOrder', at: time, side: side === 1 ? 'Sell' : 'Buy',
      positionIdx: side === 1 ? 1 : 2, qty: 1, price, fee: .5 }, time);
    finishOrder(s, link, 'Filled', 1, time);
  }
  return s;
}
const long = example(1, [110]), before = JSON.stringify(long), rows = portfolioFillSummaries(long);
assert.equal(JSON.stringify(long), before, 'report must not mutate state');
assert.equal(rows[1].net, 9, 'partial closes allocate entry fee, not all entry fees');
assert.equal(rows[0].net, 0);
assert(portfolioFillFields(rows[0]).some(f => f.value.includes('Not realized')));
const both = portfolioFillSummaries(example(1, [110, 90]));
assert.equal(both.length, 2, 'child receipt intents consolidate by exchange order');
assert.equal(both[1].links.length, 2); assert.equal(both[1].net, -2);
assert(portfolioFillFields(both[1]).some(f => f.value.startsWith('-$2.00')));
assert.equal(portfolioFillSummaries(example(-1, [90, 90]))[1].net, 18);
assert.equal(portfolioFillSummaries(example(-1, [110, 110]))[1].net, -22);
const corrupt = example(1, [110]); corrupt.realizedBeforeFunding += 1;
assert.throws(() => portfolioFillSummaries(corrupt), /accounting mismatch/);
// A ladder entry reports which rung it opened; setup fills and exits are unchanged.
assert.equal(portfolioFillTitle(rows[0]), 'open: signal'); assert.equal(portfolioFillTitle(rows[1]), 'close: target');
assert(!portfolioFillFields(rows[0]).some(f => f.name === 'Ladder rung'));
const ladder = emptyLedger('123');
for (const [level, link] of ['rung1', 'rung2', 'rung3'].entries()) {
  const time = at + level * 60000, notional = 800 * 1.35 ** level;
  const r = { id: link, owner: 'main' as const, source: 'main' as const, side: 1 as const, mainLevel: level,
    requestedNotional: notional, decisionPrice: 100, decisionAt: time, eligibleAt: time, expiresAt: time + 60000 };
  ladder.reservations[link] = r; prepareOpen(ladder, r, notional / 100, link, time);
  applyExecution(ladder, { id: link, link, orderId: `venue${level}`, at: time, side: 'Buy', positionIdx: 1, qty: notional / 100, price: 100, fee: .1 }, time);
  finishOrder(ladder, link, 'Filled', notional / 100, time);
}
const rungs = portfolioFillSummaries(ladder);
assert.deepEqual(rungs.map(r => r.rung), [1, 2, 3]);
assert.deepEqual(rungs.map(portfolioFillTitle), ['open: rung 1/11', 'open: rung 2/11', 'open: rung 3/11']);
assert.deepEqual(portfolioFillFields(rungs[2]).find(f => f.name === 'Ladder rung'), { name: 'Ladder rung', value: '3/11' });
assert(portfolioFillFields(rungs[2]).some(f => f.name === 'Filled HYPE'), 'position size is still reported');
console.log('portfolio fill summaries: long/short, partial fees, grouped fills, ladder rung, immutable state and mismatch rejection passed');
