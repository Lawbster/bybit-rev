/** Settle confirmed WS publications BEFORE the immutable policy feed sees them.
 * A bounded close grace is not permission to rewrite a published candle. */
import type { CollectorMinute } from './candle-feed';
import { PortfolioCandleFeed, FEED_LIMITS } from './candle-feed';
import { MINUTE } from './contract';

export const CANDLE_SETTLE_MS = 5000;
const fields = ['open', 'high', 'low', 'close', 'volume', 'turnover'] as const;
type Candidate = CollectorMinute & { firstReceiptAt: number; releaseAt: number };

export class CandleSettlement {
  private readonly pending = new Map<number, Candidate>();
  private revisions = 0;
  private fault: string | null = null;
  private lastRevision: { minute: number; firstReceiptAt: number; receiptAt: number; fields: string[] } | null = null;
  constructor(private readonly feed: PortfolioCandleFeed) {}
  private reject(message: string): never { this.fault = message; throw new Error(message); }

  /** Called in journal order. The source watermark allows bounded historical
   * catch-up without using the current wall clock to seal an earlier row before
   * a following revision in the same journal has been read. */
  accept(value: CollectorMinute, observedAt: number): void {
    if (this.fault) throw new Error(this.fault);
    this.flush(value.receiptAt - 1, observedAt);
    const c = value.candle, releaseAt = c.timestamp + MINUTE + CANDLE_SETTLE_MS;
    // Delayed first receipts/repairs do not get another arbitrary waiting period.
    // Early historical rows are grouped even on reread/rotation: compare their
    // settled value with the immutable feed, not an intermediate first version.
    if (value.receiptAt > releaseAt) {
      this.feed.ingest(c, value.receiptAt, observedAt); return;
    }
    const old = this.pending.get(c.timestamp);
    if (old) {
      const changed = fields.filter(k => old.candle[k] !== c[k]);
      if (!changed.length) return;
      // Both publications must be inside the close grace, in receipt order,
      // with an unchanged open and a cumulative range/volume. Never last-wins.
      if (value.receiptAt <= old.receiptAt || c.open !== old.candle.open
        || c.high < old.candle.high || c.low > old.candle.low
        || c.volume < old.candle.volume || c.turnover < old.candle.turnover)
        this.reject(`conflicting settling candle: minute=${c.timestamp} fields=${changed.join(',')}`);
      this.revisions++;
      this.lastRevision = { minute: c.timestamp, firstReceiptAt: old.firstReceiptAt,
        receiptAt: value.receiptAt, fields: changed };
    } else if (this.pending.size >= FEED_LIMITS.pending) this.reject('candle settlement capacity exceeded');
    this.pending.set(c.timestamp, { candle: { ...c }, receiptAt: value.receiptAt,
      firstReceiptAt: old?.firstReceiptAt ?? value.receiptAt, releaseAt });
  }

  /** Wall-clock flush is permitted only after the complete journal prefix has
   * been consumed (not mid-pass, mid-record or before a future publication). */
  flush(through: number, observedAt: number): void {
    if (this.fault) throw new Error(this.fault);
    for (const [ts, p] of this.pending) if (p.releaseAt <= through) {
      this.feed.ingest(p.candle, Math.max(p.receiptAt, p.releaseAt), observedAt);
      this.pending.delete(ts);
    }
  }
  diagnostics() {
    const next = this.pending.get(this.feed.nextTs);
    return { graceMs: CANDLE_SETTLE_MS, pending: this.pending.size, error: this.fault,
      nextMinute: next?.candle.timestamp ?? null, releaseAt: next?.releaseAt ?? null,
      revisions: this.revisions, lastRevision: this.lastRevision };
  }
}
