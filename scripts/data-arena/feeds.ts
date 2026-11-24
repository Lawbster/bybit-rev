/** Public market-only adapters. Importing this file opens no connection and reads no environment/account state.
 * Protocol references (2026-10-11):
 * https://bybit-exchange.github.io/docs/v5/websocket/public/trade
 * https://bybit-exchange.github.io/docs/v5/websocket/public/orderbook
 * https://bybit-exchange.github.io/docs/v5/market/instrument
 * https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams
 * https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/ws-streams/public
 * https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/ws-streams/market
 * https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions
 * https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/spot
 */
import https from 'https';
import { randomUUID } from 'crypto';
import assert from 'assert/strict';
const WebSocket: any = require('ws');

export type Venue = 'bybit' | 'binance' | 'hyperliquid';
export interface Market {
  id: string; venue: Venue; market: 'spot' | 'perp'; nativeSymbol: string; base: string; quote: string;
  status?: string; nativeId?: string | number; tickSize?: string | null; quantityStep?: string | null;
  fundingIntervalHours?: number | null; metadata?: any;
}
export interface FeedClock { sessionId: string; receivedAt: number; monotonicNs: string }
export interface RawEnvelope extends FeedClock {
  marketId: string; venue: Venue; market: 'spot' | 'perp';
  channel: 'trades' | 'book' | 'metadata' | 'health'; exchangeAt: number | null; raw: any; kind?: string;
  connectionRole?: 'combined' | 'trades' | 'book';
}
export interface ParsedTrade extends FeedClock {
  marketId: string; exchangeAt: number; price: number; size: number; side: 'buy' | 'sell';
  id: string; aggregate: boolean; firstTradeId?: string; lastTradeId?: string;
}
export interface ParsedBook extends FeedClock {
  marketId: string; exchangeAt: number | null; bids: [number, number][]; asks: [number, number][];
  valid: boolean; depth: number; sequence?: any; quality?: Record<string, any>;
}
export interface FeedCallbacks {
  onEvent: (event: RawEnvelope) => void;
  onTrade: (trade: ParsedTrade) => void;
  onBook: (book: ParsedBook) => void;
  onMetadata?: (event: RawEnvelope) => void;
  onHealth?: (event: RawEnvelope) => void;
}
type R = Record<string, any>;
const num = (x: any): number | null => { if (x === null || x === undefined || x === '') return null; const n = Number(x); return Number.isFinite(n) ? n : null; };
const positive = (x: any): number | null => { const n = num(x); return n !== null && n > 0 ? n : null; };
const timestamp = (x: any): number | null => { const n = num(x); return n !== null && Number.isSafeInteger(n) && n >= 1577836800000 && n < 4102444800000 ? n : null; };
const nativeId = (x: any): string | null => typeof x === 'string' && x.length > 0 ? x
  : typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? String(x) : null;
const clock = (sessionId: string): FeedClock => ({ sessionId, receivedAt: Date.now(), monotonicNs: process.hrtime.bigint().toString() });
const PUB_HOSTS = new Set(['api.bybit.com', 'api.binance.com', 'fapi.binance.com', 'api.hyperliquid.xyz']);
const PUB_PATHS: Record<string, Set<string>> = {
  'api.bybit.com': new Set(['/v5/market/instruments-info', '/v5/market/tickers']),
  'api.binance.com': new Set(['/api/v3/exchangeInfo']),
  'fapi.binance.com': new Set(['/fapi/v1/exchangeInfo', '/fapi/v1/openInterest', '/fapi/v1/premiumIndex', '/fapi/v1/fundingInfo']),
  'api.hyperliquid.xyz': new Set(['/info']),
};

/** Hardcoded public hosts, no redirects/auth headers. Stop can abort every context poll. */
export function publicJson(urlString: string, body?: R, signal?: AbortSignal): Promise<any> {
  const url = new URL(urlString);
  assert(url.protocol === 'https:' && PUB_HOSTS.has(url.hostname) && !url.username && !url.password, 'public endpoint allowlist');
  assert(PUB_PATHS[url.hostname].has(url.pathname), 'public market path allowlist');
  assert(url.hostname === 'api.hyperliquid.xyz' ? body && ['meta', 'spotMeta', 'metaAndAssetCtxs'].includes(body.type)
    && Object.keys(body).every(k => k === 'type') : body === undefined, 'public metadata request shape');
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, data?: any) => { if (settled) return; settled = true; clearTimeout(deadline); error ? reject(error) : resolve(data); };
    const req = https.request(url, { method: payload ? 'POST' : 'GET', signal,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} }, res => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on('data', (c: Buffer) => { bytes += c.length; if (bytes > 5 * 1024 * 1024) { req.destroy(new Error('public response exceeds5MiB')); return; } chunks.push(c); });
      res.on('error', e => finish(e));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) return finish(new Error(`public HTTP ${res.statusCode}: ${text.slice(0, 180)}`));
        try { finish(undefined, JSON.parse(text)); } catch { finish(new Error('invalid public JSON')); }
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error('public request timeout8s')), 8000);
    req.on('error', e => finish(e)); if (payload) req.write(payload); req.end();
  });
}

function market(venue: Venue, kind: 'spot' | 'perp', symbol: string, base: string, quote: string, extra: R = {}): Market {
  return { id: `${venue}:${kind}:${symbol}`, venue, market: kind, nativeSymbol: symbol, base, quote, ...extra };
}
/** HYPE only. No substitute symbol, assumed spot listing, or account endpoint. */
export async function discoverPublicMarkets(): Promise<{ markets: Market[]; metadata: any[]; failures: any[] }> {
  const markets: Market[] = [], metadata: any[] = [], failures: any[] = [];
  const collect = async (venue: Venue, kind: 'spot' | 'perp', url: string, body: R | undefined, parse: (r: any) => Market | null) => {
    const requestedAt = Date.now();
    try {
      const raw = await publicJson(url, body), receivedAt = Date.now(), found = parse(raw);
      metadata.push({ venue, market: kind, requestedAt, receivedAt, url, requestBody: body ?? null, raw, resolvedMarketId: found?.id ?? null });
      if (found) markets.push(found); else failures.push({ venue, market: kind, reason: 'matching_active_native_HYPE_market_not_found', receivedAt });
    } catch (e: any) { failures.push({ venue, market: kind, reason: 'public_discovery_failed', error: String(e.message), requestedAt, receivedAt: Date.now(), url }); }
  };
  await Promise.all([
    ...(['perp', 'spot'] as const).map(kind => collect('bybit', kind,
      `https://api.bybit.com/v5/market/instruments-info?category=${kind === 'perp' ? 'linear' : 'spot'}&symbol=HYPEUSDT`, undefined, raw => {
        if (raw.retCode !== 0) throw new Error(`Bybit retCode ${raw.retCode}: ${raw.retMsg}`);
        const x = raw.result?.list?.find((x: R) => x.symbol === 'HYPEUSDT' && x.baseCoin === 'HYPE' && x.quoteCoin === 'USDT' && x.status === 'Trading'
          && (kind !== 'perp' || /Perpetual/.test(x.contractType ?? '')));
        return x ? market('bybit', kind, x.symbol, x.baseCoin, x.quoteCoin, { status: x.status,
          tickSize: x.priceFilter?.tickSize ?? null, quantityStep: x.lotSizeFilter?.qtyStep ?? x.lotSizeFilter?.basePrecision ?? null,
          fundingIntervalHours: kind === 'perp' && positive(x.fundingInterval) ? Number(x.fundingInterval) / 60 : null, metadata: x }) : null;
      })),
    ...(['perp', 'spot'] as const).map(kind => collect('binance', kind, kind === 'perp'
      ? 'https://fapi.binance.com/fapi/v1/exchangeInfo' : 'https://api.binance.com/api/v3/exchangeInfo?symbol=HYPEUSDT', undefined, raw => {
        if (raw.code !== undefined && raw.code !== 0) throw new Error(`Binance code ${raw.code}: ${raw.msg}`);
        const x = raw.symbols?.find((x: R) => x.symbol === 'HYPEUSDT' && x.baseAsset === 'HYPE' && x.quoteAsset === 'USDT' && x.status === 'TRADING'
          && (kind !== 'perp' || x.contractType === 'PERPETUAL'));
        return x ? market('binance', kind, x.symbol, x.baseAsset, x.quoteAsset, { status: x.status,
          tickSize: x.filters?.find((f: R) => f.filterType === 'PRICE_FILTER')?.tickSize ?? null,
          quantityStep: x.filters?.find((f: R) => f.filterType === 'LOT_SIZE')?.stepSize ?? null,
          fundingIntervalHours: null, metadata: x }) : null;
      })),
    collect('hyperliquid', 'perp', 'https://api.hyperliquid.xyz/info', { type: 'meta' }, raw => {
      const index = raw.universe?.findIndex((x: R) => x.name === 'HYPE' && !x.isDelisted);
      if (index === undefined || index < 0) return null; const x = raw.universe[index];
      return market('hyperliquid', 'perp', x.name, 'HYPE', 'USDC', { status: 'listed', nativeId: index,
        quantityStep: Number.isInteger(x.szDecimals) ? String(10 ** -x.szDecimals) : null, fundingIntervalHours: 1, metadata: x });
    }),
    collect('hyperliquid', 'spot', 'https://api.hyperliquid.xyz/info', { type: 'spotMeta' }, raw => {
      const tokens = new Map<number, R>((raw.tokens ?? []).map((x: R) => [x.index, x]));
      const matches = (raw.universe ?? []).filter((x: R) => tokens.get(x.tokens?.[0])?.name === 'HYPE' && tokens.get(x.tokens?.[1])?.name === 'USDC');
      if (matches.length !== 1) { if (matches.length > 1) throw new Error('ambiguous HL HYPE/USDC native spot identity'); return null; }
      const x = matches[0], base = tokens.get(x.tokens[0])!, quote = tokens.get(x.tokens[1])!;
      assert(typeof x.name === 'string' && Number.isInteger(x.index), 'HL spot native identity');
      return market('hyperliquid', 'spot', x.name, base.name, quote.name, { status: 'listed', nativeId: x.index,
        quantityStep: Number.isInteger(base.szDecimals) ? String(10 ** -base.szDecimals) : null,
        metadata: { universe: x, baseToken: base, quoteToken: quote } });
    }),
  ]);
  markets.sort((a, b) => a.id.localeCompare(b.id));
  return { markets, metadata, failures };
}

/** Raw message persists separately; malformed trades are rejected, never assigned a guessed side/ID. */
export function parseTrades(m: Market, raw: any, c: FeedClock): ParsedTrade[] {
  if (m.market !== 'perp') return [];
  const data = raw?.stream ? raw.data : raw;
  const out: ParsedTrade[] = [];
  const add = (t: { price: any; size: any; side: any; id: any; time: any; aggregate: boolean; first?: any; last?: any }) => {
    const price = positive(t.price), size = positive(t.size), exchangeAt = timestamp(t.time), id = nativeId(t.id);
    if (price === null || size === null || exchangeAt === null || id === null || !['buy', 'sell'].includes(t.side)) throw new Error('invalid public trade price/size/side/id/clock');
    out.push({ ...c, marketId: m.id, exchangeAt, price, size, side: t.side, id, aggregate: t.aggregate,
      ...(t.first === undefined ? {} : { firstTradeId: nativeId(t.first) ?? undefined }),
      ...(t.last === undefined ? {} : { lastTradeId: nativeId(t.last) ?? undefined }) });
  };
  if (m.venue === 'bybit' && data?.topic === `publicTrade.${m.nativeSymbol}`) {
    assert(Array.isArray(data.data), 'Bybit trade array');
    for (const t of data.data) { assert.equal(t.s, m.nativeSymbol); add({ price: t.p, size: t.v, side: t.S === 'Buy' ? 'buy' : t.S === 'Sell' ? 'sell' : null, id: t.i, time: t.T, aggregate: false }); }
  } else if (m.venue === 'binance' && data?.e === 'aggTrade') {
    assert.equal(data.s, m.nativeSymbol); add({ price: data.p, size: data.q, side: data.m === true ? 'sell' : data.m === false ? 'buy' : null,
      id: data.a, time: data.T, aggregate: true, first: data.f, last: data.l });
  } else if (m.venue === 'hyperliquid' && data?.channel === 'trades') {
    assert(Array.isArray(data.data), 'HL trade array');
    for (const t of data.data) {
      assert.equal(t.coin, m.nativeSymbol); const tid = nativeId(t.tid); assert(tid !== null && timestamp(t.time) !== null, 'HL trade identity');
      add({ price: t.px, size: t.sz, side: t.side === 'B' ? 'buy' : t.side === 'A' ? 'sell' : null,
        id: `${t.time}:${t.coin}:${tid}`, time: t.time, aggregate: false });
    }
  }
  return out;
}

const levels = (xs: any, allowZero = false): [number, number][] => {
  assert(Array.isArray(xs), 'book levels array');
  return xs.map(x => { const p = positive(Array.isArray(x) ? x[0] : x.px), q = num(Array.isArray(x) ? x[1] : x.sz);
    assert(p !== null && q !== null && (allowZero ? q >= 0 : q > 0), 'book level price/size'); return [p, q]; });
};
/** Bybit snapshot+delta state is scoped to one socket session. Other venues use
 * independently usable bounded snapshots; no full-depth/queue guarantee is claimed. */
export class BookDecoder {
  private bids = new Map<number, number>(); private asks = new Map<number, number>();
  private ready = false; private lastUpdate: number | null = null; private session: string | null = null;
  constructor(readonly market: Market) {}
  invalidate(c: FeedClock, reason = 'connection_not_snapshot_confirmed'): ParsedBook {
    this.bids.clear(); this.asks.clear(); this.ready = false; this.lastUpdate = null; this.session = c.sessionId;
    return { ...c, marketId: this.market.id, exchangeAt: null, bids: [], asks: [], valid: false, depth: 0,
      quality: { snapshotConfirmed: false, reason, fullDepth: false, connectionCoverageProven: false } };
  }
  apply(raw: any, c: FeedClock): ParsedBook | null {
    if (this.session !== c.sessionId) this.invalidate(c, 'new_session');
    const m = this.market, d = raw?.stream ? raw.data : raw;
    let bids: [number, number][], asks: [number, number][], exchangeAt: number | null = null, sequence: any;
    let depth: number, style: string;
    if (m.venue === 'bybit' && String(d?.topic ?? '').startsWith('orderbook.')) {
      assert.equal(d.data?.s, m.nativeSymbol); const x = d.data, u = num(x.u), snapshot = d.type === 'snapshot';
      assert(snapshot || d.type === 'delta', 'Bybit snapshot/delta');
      if (snapshot) { this.bids.clear(); this.asks.clear(); this.ready = true; }
      else if (!this.ready || u === 1 || u !== null && this.lastUpdate !== null && u < this.lastUpdate) return this.invalidate(c, 'delta_without_snapshot_or_update_regression');
      for (const [p, q] of levels(x.b, true)) q === 0 ? this.bids.delete(p) : this.bids.set(p, q);
      for (const [p, q] of levels(x.a, true)) q === 0 ? this.asks.delete(p) : this.asks.set(p, q);
      depth = m.market === 'spot' ? 1 : 50;
      if (this.bids.size > depth * 4 || this.asks.size > depth * 4) return this.invalidate(c, 'bounded_book_state_exceeded');
      bids = [...this.bids].sort((a, b) => b[0] - a[0]).slice(0, depth); asks = [...this.asks].sort((a, b) => a[0] - b[0]).slice(0, depth);
      this.lastUpdate = u; exchangeAt = timestamp(d.cts) ?? timestamp(d.ts); sequence = { updateId: x.u ?? null, crossSequence: x.seq ?? null };
      style = 'snapshot_then_deltas';
    } else if (m.venue === 'binance' && m.market === 'spot' && d?.s === m.nativeSymbol && d.b !== undefined && d.B !== undefined) {
      bids = levels([[d.b, d.B]]); asks = levels([[d.a, d.A]]); depth = 1; style = 'bbo_snapshot'; sequence = { updateId: d.u ?? null };
      exchangeAt = timestamp(d.E) ?? null; this.ready = true;
    } else if (m.venue === 'binance' && m.market === 'perp' && d?.e === 'depthUpdate') {
      assert.equal(d.s, m.nativeSymbol); bids = levels(d.b).sort((a, b) => b[0] - a[0]); asks = levels(d.a).sort((a, b) => a[0] - b[0]);
      depth = 20; assert(bids.length <= depth && asks.length <= depth, 'partial top20 book bound');
      exchangeAt = timestamp(d.T) ?? timestamp(d.E); sequence = { firstUpdateId: d.U ?? null, finalUpdateId: d.u ?? null, previousFinalUpdateId: d.pu ?? null };
      style = 'independent_partial_top20_snapshot'; this.ready = true;
    } else if (m.venue === 'hyperliquid' && d?.channel === 'l2Book') {
      assert.equal(d.data?.coin, m.nativeSymbol); bids = levels(d.data.levels?.[0]).sort((a, b) => b[0] - a[0]); asks = levels(d.data.levels?.[1]).sort((a, b) => a[0] - b[0]);
      depth = 20; assert(bids.length <= depth && asks.length <= depth, 'HL slow book top20 bound');
      exchangeAt = timestamp(d.data.time); style = 'unaggregated_top20_snapshot'; this.ready = true;
    } else return null;
    const valid = this.ready && bids.length > 0 && asks.length > 0 && bids[0][0] <= asks[0][0];
    return { ...c, marketId: m.id, exchangeAt, bids, asks, valid, depth, sequence,
      quality: { snapshotConfirmed: this.ready, style, fullDepth: false, maximumObservedLevels: Math.min(bids.length, asks.length),
        nativePriceAggregation: false, sequenceContinuityProven: false, connectionCoverageProven: false,
        ...(exchangeAt === null ? { exchangeTimestampMissing: true } : {}), ...(valid ? {} : { reason: 'empty_or_crossed_book' }) } };
  }
}

export interface PublicSocketSpec {
  role: 'combined' | 'trades' | 'book'; url: string; subscriptions: R[]; nativeChannels: string[];
  channels: ('trades' | 'book')[]; pollMetadata: boolean;
}
/** Binance USD-M separates market trades from public books. An acknowledgement
 * on the legacy /ws route does not prove the requested trade channel is served. */
export function publicSocketSpecs(m: Market): PublicSocketSpec[] {
  if (m.venue === 'bybit') {
    const args = m.market === 'perp' ? [`publicTrade.${m.nativeSymbol}`, `orderbook.50.${m.nativeSymbol}`] : [`orderbook.1.${m.nativeSymbol}`];
    return [{ role: m.market === 'perp' ? 'combined' : 'book', channels: m.market === 'perp' ? ['trades', 'book'] : ['book'], pollMetadata: m.market === 'perp',
      url: `wss://stream.bybit.com/v5/public/${m.market === 'perp' ? 'linear' : 'spot'}`,
      subscriptions: [{ op: 'subscribe', req_id: 'arena-public', args }], nativeChannels: args }];
  }
  if (m.venue === 'binance') {
    const symbol = m.nativeSymbol.toLowerCase();
    const spec = (role: 'trades' | 'book', url: string, streams: string[], pollMetadata: boolean): PublicSocketSpec => ({
      role, url, channels: [role], pollMetadata, subscriptions: [{ method: 'SUBSCRIBE', params: streams, id: 1 }], nativeChannels: streams,
    });
    return m.market === 'perp' ? [
      spec('trades', 'wss://fstream.binance.com/market/stream', [`${symbol}@aggTrade`], true),
      spec('book', 'wss://fstream.binance.com/public/stream', [`${symbol}@depth20@100ms`], false),
    ] : [spec('book', 'wss://stream.binance.com:9443/ws', [`${symbol}@bookTicker`], false)];
  }
  const subscriptions = [...(m.market === 'perp' ? [{ type: 'trades', coin: m.nativeSymbol }] : []), { type: 'l2Book', coin: m.nativeSymbol }];
  return [{ role: m.market === 'perp' ? 'combined' : 'book', channels: m.market === 'perp' ? ['trades', 'book'] : ['book'], pollMetadata: m.market === 'perp',
    url: 'wss://api.hyperliquid.xyz/ws', subscriptions: subscriptions.map(subscription => ({ method: 'subscribe', subscription })), nativeChannels: subscriptions.map(s => s.type) }];
}

function messageChannel(m: Market, raw: any): RawEnvelope['channel'] {
  const d = raw?.stream ? raw.data : raw;
  if (m.venue === 'bybit') return String(d?.topic ?? '').startsWith('publicTrade.') ? 'trades' : String(d?.topic ?? '').startsWith('orderbook.') ? 'book' : 'health';
  if (m.venue === 'binance') return d?.e === 'aggTrade' ? 'trades' : d?.e === 'depthUpdate' || d?.s === m.nativeSymbol && d?.b !== undefined ? 'book' : 'health';
  return d?.channel === 'trades' ? 'trades' : d?.channel === 'l2Book' ? 'book' : 'health';
}
function messageExchangeAt(raw: any): number | null {
  const d = raw?.stream ? raw.data : raw;
  return timestamp(d?.ts) ?? timestamp(d?.E) ?? timestamp(d?.data?.time) ?? (Array.isArray(d?.data) && d.data.length ? timestamp(d.data.at(-1).T ?? d.data.at(-1).time) : null);
}

/** Six markets / seven independent public sessions at most. Root owns durable storage, caps,
 * deduplication of trades across reconnects, derived windows and termination. */
export function startPublicFeeds(markets: Market[], callbacks: FeedCallbacks): { stop(): Promise<void>; stats(): any[] } {
  assert(markets.length <= 6 && new Set(markets.map(m => m.id)).size === markets.length, 'bounded unique public markets');
  for (const m of markets) assert(m.base === 'HYPE' && ['spot', 'perp'].includes(m.market) && ['bybit', 'binance', 'hyperliquid'].includes(m.venue), 'HYPE public market only');
  let stopped = false;
  const controllers = new Set<AbortController>();
  const states = markets.flatMap(m => publicSocketSpecs(m).map(spec => ({ m, spec, socket: null as any, sessionId: '', decoder: new BookDecoder(m), reconnect: null as NodeJS.Timeout | null,
    timer: null as NodeJS.Timeout | null, pollTimer: null as NodeJS.Timeout | null, polling: false,
    attempts: 0, openedAt: 0, lastTransportAt: 0, lastHeartbeatAt: 0, lastBookAt: 0, lastTradeAt: 0, messages: 0, trades: 0, books: 0,
    subscriptionAcknowledged: false, acknowledgedChannels: new Set<string>(), observedChannels: new Set<string>(), connections: 0 })));
  type State = typeof states[number];
  const stop = async () => {
    if (stopped) return; stopped = true;
    for (const controller of controllers) controller.abort(); controllers.clear();
    let callbackError: unknown;
    for (const s of states) {
      if (s.reconnect) clearTimeout(s.reconnect); if (s.timer) clearInterval(s.timer); if (s.pollTimer) clearInterval(s.pollTimer);
      if (s.socket) { s.socket.removeAllListeners(); s.socket.on('error', () => {}); s.socket.terminate(); s.socket = null; }
      if (s.sessionId) { const c = clock(s.sessionId); try { if (s.spec.channels.includes('book')) callbacks.onBook(s.decoder.invalidate(c, 'collector_stopped')); emitHealth(s, 'collector_stopped', {}, c); }
        catch (e) { callbackError ??= e; } }
    }
    if (callbackError) throw callbackError;
  };
  const emit = (s: State, channel: RawEnvelope['channel'], raw: any, c: FeedClock, exchangeAt: number | null, kind?: string) => {
    const e: RawEnvelope = { ...c, marketId: s.m.id, venue: s.m.venue, market: s.m.market, connectionRole: s.spec.role, channel, exchangeAt, raw, ...(kind ? { kind } : {}) };
    callbacks.onEvent(e); if (channel === 'health') callbacks.onHealth?.(e); if (channel === 'metadata') callbacks.onMetadata?.(e);
  };
  function emitHealth(s: State, event: string, extra: R = {}, c = clock(s.sessionId)) {
    emit(s, 'health', { event, connectionRole: s.spec.role, requiredChannels: s.spec.channels, expectedChannels: s.spec.channels, subscriptionAcknowledged: s.subscriptionAcknowledged, acknowledgedChannels: [...s.acknowledgedChannels], observedChannels: [...s.observedChannels],
      lastTransportAt: s.lastTransportAt || null, lastTradeAt: s.lastTradeAt || null, lastBookAt: s.lastBookAt || null,
      transportOpen: s.socket?.readyState === WebSocket.OPEN, connectionCoverageProven: false, ...extra }, c, null, event);
  }
  const poll = async (s: State) => {
    if (stopped || s.polling || !s.spec.pollMetadata) return;
    s.polling = true; const controller = new AbortController(); controllers.add(controller);
    const sessionId = s.sessionId, requestedAt = Date.now();
    try {
      let data: any;
      if (s.m.venue === 'bybit') data = { ticker: await publicJson(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(s.m.nativeSymbol)}`, undefined, controller.signal), instrument: s.m.metadata };
      else if (s.m.venue === 'binance') {
        const results = await Promise.allSettled([
          publicJson(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(s.m.nativeSymbol)}`, undefined, controller.signal),
          publicJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(s.m.nativeSymbol)}`, undefined, controller.signal),
          publicJson('https://fapi.binance.com/fapi/v1/fundingInfo', undefined, controller.signal),
        ]);
        const values = results.map(r => r.status === 'fulfilled' ? r.value : null), [oi, premium, interval] = values;
        data = { oi, premium, explicitIntervalInfo: Array.isArray(interval) ? interval.find(x => x.symbol === s.m.nativeSymbol) ?? null : interval,
          requestErrors: results.flatMap((r, index) => r.status === 'rejected' ? [{ endpoint: ['openInterest', 'premiumIndex', 'fundingInfo'][index], error: String(r.reason?.message ?? r.reason) }] : []) };
      } else {
        const raw = await publicJson('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs' }, controller.signal), index = raw?.[0]?.universe?.findIndex((x: R) => x.name === s.m.nativeSymbol);
        assert(Number.isInteger(index) && index >= 0 && raw[1]?.[index], 'HL context identity');
        data = { instrument: raw[0].universe[index], context: raw[1][index], fundingIntervalHours: 1 };
      }
      if (!stopped && s.sessionId === sessionId) emit(s, 'metadata', { requestedAt, source: 'public_REST', data,
        fundingKind: s.m.venue === 'binance' ? 'reported_lastFundingRate_snapshot_not_settlement_receipt' : 'current_funding_quote_not_settlement_receipt' }, clock(sessionId), null, 'perp_context');
    } catch (e: any) { if (!stopped && s.sessionId === sessionId) emitHealth(s, 'metadata_error', { error: String(e.message), requestedAt }); }
    finally { controllers.delete(controller); s.polling = false; }
  };
  const connect = (s: State) => {
    if (stopped) return;
    s.sessionId = randomUUID(); s.subscriptionAcknowledged = false; s.acknowledgedChannels.clear(); s.observedChannels.clear();
    s.lastBookAt = 0; s.lastTradeAt = 0; s.lastTransportAt = 0;
    const sessionId = s.sessionId, spec = s.spec, c = clock(sessionId);
    if (spec.channels.includes('book')) callbacks.onBook(s.decoder.invalidate(c, 'connecting_requires_new_snapshot'));
    emitHealth(s, 'connecting', { url: spec.url, nativeChannels: spec.nativeChannels }, c);
    const ws = new WebSocket(spec.url, { handshakeTimeout: 8000, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false }); s.socket = ws;
    ws.on('open', () => {
      if (stopped || s.sessionId !== sessionId) return;
      s.openedAt = s.lastTransportAt = s.lastHeartbeatAt = Date.now(); s.connections++; s.attempts = 0;
      emitHealth(s, 'connected'); for (const sub of spec.subscriptions) ws.send(JSON.stringify(sub));
      emitHealth(s, 'subscription_requested', { requests: spec.subscriptions });
      s.timer = setInterval(() => {
        if (stopped || s.sessionId !== sessionId) return;
        if (Date.now() - s.lastTransportAt > 30000) { emitHealth(s, 'transport_stale', { thresholdMs: 30000 }); ws.terminate(); return; }
        if (ws.readyState === WebSocket.OPEN && Date.now() - s.lastHeartbeatAt >= 20000) {
          s.lastHeartbeatAt = Date.now(); emitHealth(s, 'heartbeat');
          if (s.m.venue === 'bybit') ws.send(JSON.stringify({ op: 'ping' }));
          else if (s.m.venue === 'hyperliquid') ws.send(JSON.stringify({ method: 'ping' }));
          else ws.ping();
        }
      }, 5000);
      if (spec.pollMetadata) { void poll(s); if (!s.pollTimer) s.pollTimer = setInterval(() => { void poll(s); }, 60000); }
    });
    ws.on('pong', () => { if (!stopped && s.sessionId === sessionId) { s.lastTransportAt = Date.now(); emitHealth(s, 'transport_pong'); } });
    ws.on('message', (bytes: Buffer) => {
      if (stopped || s.sessionId !== sessionId) return;
      const received = clock(sessionId); s.lastTransportAt = received.receivedAt; s.messages++;
      let raw: any; try { raw = JSON.parse(bytes.toString('utf8')); }
      catch { emit(s, 'health', { event: 'invalid_json', rawText: bytes.toString('utf8').slice(0, 2048), byteLength: bytes.length }, received, null, 'invalid_json'); return; }
      const channel = messageChannel(s.m, raw);
      emit(s, channel, raw, received, messageExchangeAt(raw));
      if (channel === 'health') {
        const ack = s.m.venue === 'bybit' ? raw.op === 'subscribe' && raw.success === true
          : s.m.venue === 'binance' ? raw.id === 1 && raw.result === null : raw.channel === 'subscriptionResponse';
        if (ack) {
          if (s.m.venue === 'hyperliquid') {
            const subscription = raw.data?.subscription ?? raw.data;
            if (subscription?.coin === s.m.nativeSymbol && spec.nativeChannels.includes(subscription.type)) s.acknowledgedChannels.add(subscription.type);
          } else for (const channel of spec.nativeChannels) s.acknowledgedChannels.add(channel);
          s.subscriptionAcknowledged = spec.nativeChannels.every(channel => s.acknowledgedChannels.has(channel));
          emitHealth(s, 'subscription_ack', { acknowledgement: raw }, received);
        }
        if (raw.success === false || raw.error || raw.code !== undefined && raw.code !== 0) emitHealth(s, 'subscription_or_protocol_error', { response: raw }, received);
        return;
      }
      if (!spec.channels.includes(channel as 'trades' | 'book')) {
        emitHealth(s, 'unexpected_channel', { channel, expectedChannels: spec.channels }, received); return;
      }
      let trades: ParsedTrade[] = [], book: ParsedBook | null = null;
      try { if (channel === 'trades') trades = parseTrades(s.m, raw, received); else if (channel === 'book') book = s.decoder.apply(raw, received); }
      catch (e: any) {
        if (channel === 'book') callbacks.onBook(s.decoder.invalidate(received, 'decode_error'));
        emitHealth(s, 'decode_error', { channel, error: String(e.message) }, received);
        return;
      }
      // Sink exceptions are never mislabeled as malformed exchange data.
      if (channel === 'trades') {
        s.trades += trades.length; s.lastTradeAt = received.receivedAt;
        if (trades.length && !s.observedChannels.has(channel)) { s.observedChannels.add(channel); emitHealth(s, 'first_data', { confirmedChannel: channel }, received); }
        for (const trade of trades) callbacks.onTrade(trade);
      } else if (book) {
        s.books++; s.lastBookAt = received.receivedAt; callbacks.onBook(book);
        if (book.valid && !s.observedChannels.has(channel)) { s.observedChannels.add(channel); emitHealth(s, 'first_data', { confirmedChannel: channel, snapshotConfirmed: true }, received); }
        if (!book.valid) {
          emitHealth(s, 'book_invalid', { quality: book.quality }, received);
          if (s.m.venue === 'bybit' && !book.quality?.snapshotConfirmed) { emitHealth(s, 'book_resync_requested', { reason: book.quality?.reason }, received); ws.terminate(); }
        }
      }
    });
    ws.on('error', (e: Error) => { if (!stopped && s.sessionId === sessionId) emitHealth(s, 'connection_error', { error: e.message }); });
    ws.on('close', (code: number, reason: Buffer) => {
      if (stopped || s.sessionId !== sessionId) return;
      if (s.timer) { clearInterval(s.timer); s.timer = null; }
      const received = clock(sessionId); if (spec.channels.includes('book')) callbacks.onBook(s.decoder.invalidate(received, 'disconnected'));
      emitHealth(s, 'disconnected', { code, reason: reason.toString().slice(0, 200) }, received);
      const delayMs = Math.min(30000, 2000 * 2 ** Math.min(4, s.attempts++));
      emitHealth(s, 'reconnect_scheduled', { delayMs }); s.reconnect = setTimeout(() => connect(s), delayMs);
    });
  };
  for (const s of states) connect(s);
  return { stop, stats: () => states.map(s => ({ marketId: s.m.id, role: s.spec.role, requiredChannels: s.spec.channels, expectedChannels: s.spec.channels, url: s.spec.url,
    sessionId: s.sessionId, connected: s.socket?.readyState === WebSocket.OPEN,
    connections: s.connections, messages: s.messages, trades: s.trades, books: s.books, subscriptionAcknowledged: s.subscriptionAcknowledged,
    acknowledgedChannels: [...s.acknowledgedChannels], observedChannels: [...s.observedChannels], lastTransportAt: s.lastTransportAt || null, lastBookAt: s.lastBookAt || null, lastTradeAt: s.lastTradeAt || null })) };
}
