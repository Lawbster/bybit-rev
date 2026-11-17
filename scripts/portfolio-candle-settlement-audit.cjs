// Offline catch-up against the existing sealed seed and synced journals.
// Run after the VPS build, through research-storage.py. No exchange/client/state writes.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { createInterface } = require('readline');
const { createHash } = require('crypto');
const { loadPortfolioBootstrap, PortfolioFeedReader } = require('../dist/bot/portfolio/feed-loader');
const { collectorMinute } = require('../dist/bot/portfolio/candle-feed');
const { STRUCTURAL_SEED } = require('../dist/bot/portfolio/structural-signals');
const { CANDLE_SETTLE_MS } = require('../dist/bot/portfolio/candle-settlement');
const M = 60000, keys = ['open', 'high', 'low', 'close', 'volume', 'turnover'];
async function digest(file) {
  const h = createHash('sha256'); for await (const b of fs.createReadStream(file)) h.update(b); return h.digest('hex');
}
async function main() {
  const config = JSON.parse(fs.readFileSync('portfolio-live-config.json', 'utf8'));
  const journals = ['data/HYPEUSDT_1m.jsonl', 'data/candle-repairs/HYPEUSDT_1m.jsonl'];
  const code = ['src/bot/portfolio/candle-settlement.ts', 'src/bot/portfolio/candle-feed.ts',
    'src/bot/portfolio/feed-loader.ts', 'src/bot/portfolio/feed-health.ts', __filename];
  const pins = {};
  for (const file of [...journals, ...code]) pins[path.relative(process.cwd(), path.resolve(file)).replaceAll('\\', '/')] = await digest(file);
  const expected = new Map(), revisions = []; let observation = 0, latestMinute = 0;
  for (const file of journals) {
    for await (const line of createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (!Number.isSafeInteger(row.availableAt)) continue;
      const v = collectorMinute(row, row.availableAt); if (!v) continue;
      observation = Math.max(observation, row.availableAt);
      latestMinute = Math.max(latestMinute, v.candle.timestamp);
      const old = expected.get(v.candle.timestamp);
      if (old && keys.some(k => old[k] !== v.candle[k])) {
        revisions.push({ old, row, v });
      }
      expected.set(v.candle.timestamp, v.candle);
    }
  }
  observation = Math.max(observation, latestMinute + M + CANDLE_SETTLE_MS);
  const feed = await loadPortfolioBootstrap(config.bootstrap, config.bootstrapSha256, () => observation);
  const from = feed.nextTs, reader = new PortfolioFeedReader(feed, 'data', () => observation);
  let changes = 0;
  for (const { old, row, v } of revisions.filter(r => r.v.candle.timestamp >= from)) {
    // Independent incident constraints, not a generic last-row-wins oracle.
    assert.equal(row.source, 'websocket_confirmed');
    assert(row.availableAt <= v.candle.timestamp + M + CANDLE_SETTLE_MS);
    assert.equal(v.candle.open, old.open); assert(v.candle.high >= old.high && v.candle.low <= old.low);
    assert(v.candle.volume >= old.volume && v.candle.turnover >= old.turnover); changes++;
  }
  let snapshot, passes = 0;
  do {
    await reader.refresh(); snapshot = reader.snapshot(); passes++;
    assert.equal(snapshot.loader.error, null); assert.equal(snapshot.health.error, null);
    assert(passes < 100, 'catch-up did not finish');
  } while (snapshot.loader.unreadBytes);
  let compared = 0;
  for (let ts = from; ts < feed.nextTs; ts += M) {
    const e = expected.get(ts); assert(e, `missing reference ${ts}`);
    const actual = feed.minute((ts - STRUCTURAL_SEED) / M);
    for (const k of keys) assert.equal(actual[k], e[k], `${ts}:${k}`);
    assert.equal(actual.availableAt, observation, 'startup must not backdate observation'); compared++;
  }
  const expectedThrough = latestMinute + M;
  assert.equal(feed.nextTs, expectedThrough); assert.equal(snapshot.health.gapAt, null);
  assert.equal(snapshot.health.policyError, null); assert.equal(snapshot.loader.settlement.pending, 0);
  assert.equal(snapshot.price.markedThrough, expectedThrough);
  assert.equal(snapshot.price.priceKnownAt, observation);
  assert.equal(feed.decisionPrice(observation - 1), null);
  for (const [file, hash] of Object.entries(pins)) assert.equal(await digest(file), hash, `input changed: ${file}`);
  const result = { passed: true, readOnly: true, exchangeCalls: 0, economics: false, asOf: observation,
    bootstrapSha256: config.bootstrapSha256, from, through: feed.nextTs, throughUtc: new Date(feed.nextTs).toISOString(),
    minutesCompared: compared, changedSourceMinutes: changes, passes, gapAt: snapshot.health.gapAt,
    settlement: snapshot.loader.settlement, pins };
  const id = createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 16);
  const out = `backtests/portfolio-candle-settlement/${id}`; fs.mkdirSync(out, { recursive: true });
  const report = path.join(out, 'verification.json'), body = JSON.stringify(result, null, 2) + '\n';
  if (fs.existsSync(report)) assert.equal(fs.readFileSync(report, 'utf8'), body);
  else fs.writeFileSync(report, body, { flag: 'wx' });
  console.log(JSON.stringify({ ...result, pins: undefined, report }));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
