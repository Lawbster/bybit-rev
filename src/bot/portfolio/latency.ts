import type { PortfolioLedger } from './ledger';

/** Pending deadlines plus newly received timed closes; a completed late exit
 * must not disappear from the measurement before health is written. */
export function exitLatenessMs(s: PortfolioLedger, now: number, since: number): number {
  let worst = 0;
  for (const lot of Object.values(s.lots)) {
    const plan = s.lifecycle?.exits[lot.id];
    if (plan) worst = Math.max(worst, now - plan.dueAt);
  }
  for (const e of Object.values(s.executions)) {
    if (e.at < since || e.at > now) continue;
    const order = s.orders[e.link], plan = s.lifecycle?.exits[order?.lotId];
    if (plan && order.kind === 'close' && ['timeout', 'indicator'].includes(order.reason))
      worst = Math.max(worst, e.at - plan.dueAt);
  }
  return Math.max(0, worst);
}

/** Alert telemetry only. No strategy gate or wider execution grace.
 * One stable incident: sustained >10s loops for 60s, or an exit >=30s late.
 * Clear only after 60s of healthy measurements: the 30s watchdog can observe
 * even a completed late exit twice, without active/clear chatter. */
export class PortfolioLatencyTracker {
  private slowSince: number | null = null;
  private healthySince: number | null = null;
  private activeSince: number | null = null;
  private severity: 'warning' | 'critical' = 'warning';
  private reason: 'slow_service_loop' | 'exit_overdue' = 'slow_service_loop';
  update(tickMs: number, overdueMs: number, now: number) {
    const slow = tickMs > 10000, overdue = overdueMs >= 30000;
    this.slowSince = slow ? this.slowSince ?? now - tickMs : null;
    const sustained = this.slowSince !== null && now - this.slowSince >= 60000;
    if (sustained || overdue) {
      this.activeSince ??= now; this.healthySince = null;
      this.reason = overdue ? 'exit_overdue' : 'slow_service_loop';
      if (overdueMs >= 60000 || slow && this.slowSince !== null && now - this.slowSince >= 300000 && tickMs > 30000)
        this.severity = 'critical';
    } else if (!slow && !overdue) {
      this.healthySince ??= now;
      if (now - this.healthySince >= 60000) { this.activeSince = null; this.severity = 'warning'; }
    } else this.healthySince = null;
    return { tickMs, maxExitLatenessMs: overdueMs, activeSince: this.activeSince,
      reason: this.activeSince === null ? null : this.reason,
      severity: this.activeSince === null ? null : this.severity };
  }
}

const ADD_EXPIRY_REASONS = ['main_approval_expired', 'main_capital_or_price_expired'];
/** Alert telemetry only; never a gate. An APPROVED main add refused because its
 * account evidence expired means the ladder cannot grow at the venue's current
 * latency, which a loop-time alert does not say. One incident once that has
 * lasted ten minutes over at least ten attempts. A submitted add, or ten
 * minutes without such a refusal, ends it. */
export class PortfolioAddExpiryTracker {
  private since: number | null = null;
  private lastAt = 0;
  private refusals = 0;
  private reason: string | null = null;
  update(add: { decision?: { approved?: boolean } | null; result?: { state?: string; reason?: string } | null } | null | undefined,
    now: number) {
    if (add?.result?.state === 'submitted' || this.since !== null && now - this.lastAt >= 600000) {
      this.since = null; this.refusals = 0; this.reason = null;
    }
    const reason = add?.result?.reason;
    if (add?.decision?.approved && add.result?.state === 'blocked' && reason && ADD_EXPIRY_REASONS.includes(reason)) {
      this.since ??= now; this.lastAt = now; this.refusals++; this.reason = reason;
    }
    const active = this.since !== null && now - this.since >= 600000 && this.refusals >= 10;
    return { activeSince: active ? this.since : null, reason: active ? this.reason : null, refusals: this.refusals };
  }
}

/** Single-flight notification delivery cannot block the trading loop or retry
 * a failed webhook every tick. Durable delivery markers remain with the caller. */
export class PortfolioNoticePump {
  private pending: Promise<void> | null = null;
  private nextAt = 0;
  constructor(private readonly clock = Date.now) {}
  request(send: () => Promise<boolean>): void {
    if (this.pending || this.clock() < this.nextAt) return;
    this.pending = Promise.resolve().then(send).then(ok => {
      this.nextAt = this.clock() + (ok ? 5000 : 60000);
    }).catch(() => { this.nextAt = this.clock() + 60000; })
      .finally(() => { this.pending = null; });
  }
  async drain(): Promise<void> { await this.pending; }
}
