/** HCBR01 "transfer" sizing for the native CRSI long, SHADOW ONLY.
 *
 * Records what size the four-day rule would have requested for each CRSI signal
 * the owner seals, and keeps the rule's running balance of unused half tickets.
 * It never creates, sizes, delays or blocks an order: the owner's reservations,
 * intents and quantities are identical with this module on or off. Its state
 * lives in its own file, apart from the ledger.
 *
 * Rule (frozen in research-inputs/portfolio-hype-crsi-budget-2026-12-18.json):
 * take the UTC day containing the START of the 15-minute signal bar and the
 * five completed daily closes before that day; count the strictly higher
 * close-to-close changes among the four.
 *   exactly 2                      -> request 0.5 B; a fill banks one half
 *   0 or 1, with a half available  -> request 1.5 B; a fill spends one half
 *   anything else, or no context   -> request B
 * B is the CRSI ticket of the effective sizing profile, at full precision.
 * Only a confirmed positive fill moves the balance, once per logical entry.
 */
import fs from 'fs';
import type { Candle } from '../../fetch-candles';
import { atomicSfpJson } from '../sfp-state';
import { admission, type CapitalRequest } from './capital';
import { MINUTE, epoch } from './contract';
import { CRSI_SIZE_RULE, ruleNotional, type Decision, type PortfolioSignal, type Reservation, type SizeRule } from './allocation';
import type { PortfolioLedger } from './ledger';
import { ADX_SIZING, sizingProfile, ticketNotional } from './sizing';

export const CRSI_BUDGET_RULE = CRSI_SIZE_RULE;
const DAY = 86_400_000, BAR = 15 * MINUTE;

export interface DailyInput { at: number; healthy: boolean; value: readonly Pick<Candle, 'timestamp' | 'close'>[] }
export interface DailyContext {
  /** Start of the UTC day that contains the start of the signal bar. */
  day: number;
  /** The five completed daily closes before `day`, oldest first. */
  closes: { day: number; close: number }[] | null;
  /** When the daily closes used were published to the owner. */
  knownAt: number | null;
  /** Strictly higher changes among the four. Null: no usable context. */
  count: number | null;
  reason: 'ok' | 'daily_unavailable' | 'daily_from_the_future' | 'daily_gap' | 'daily_invalid';
}
/** `signalBarEnd` is the end of the 15-minute bar that produced the signal. A
 * bar ending exactly at midnight started the day before and belongs to it.
 * Only days completed before that day are read: never today's forming close.
 */
export function dailyContext(signalBarEnd: number, decisionAt: number, daily: DailyInput | null): DailyContext {
  epoch(signalBarEnd); epoch(decisionAt);
  if (signalBarEnd % BAR || decisionAt < signalBarEnd) throw new Error('invalid CRSI signal clock');
  const day = Math.floor((signalBarEnd - BAR) / DAY) * DAY, none = { day, closes: null, knownAt: null, count: null };
  if (!daily || !daily.healthy || !Number.isSafeInteger(daily.at)) return { ...none, reason: 'daily_unavailable' };
  if (daily.at > decisionAt) return { ...none, reason: 'daily_from_the_future' };
  const by = new Map(daily.value.map(c => [c.timestamp, c.close]));
  const closes = [5, 4, 3, 2, 1].map(k => ({ day: day - k * DAY, close: by.get(day - k * DAY) }));
  if (closes.some(c => c.close === undefined)) return { ...none, knownAt: daily.at, reason: 'daily_gap' };
  if (closes.some(c => !(Number.isFinite(c.close) && c.close! > 0))) return { ...none, knownAt: daily.at, reason: 'daily_invalid' };
  const rows = closes as { day: number; close: number }[];
  return { day, closes: rows, knownAt: daily.at, count: rows.slice(1).filter((c, i) => c.close > rows[i].close).length, reason: 'ok' };
}

export type TransferReason = 'two_higher_half' | 'falling_uses_half' | 'falling_no_half' | 'rising_base' | 'context_unavailable_base';
/** `available` is the confirmed balance less debits still awaiting their fill. */
export function transferFactor(count: number | null, available: number): { factor: SizeRule['factor']; change: 1 | 0 | -1; reason: TransferReason } {
  if (!Number.isInteger(available) || (count !== null && (!Number.isInteger(count) || count < 0 || count > 4)))
    throw new Error('invalid transfer sizing input');
  if (count === null) return { factor: 1, change: 0, reason: 'context_unavailable_base' };
  if (count === 2) return { factor: 0.5, change: 1, reason: 'two_higher_half' };
  if (count <= 1) return available > 0 ? { factor: 1.5, change: -1, reason: 'falling_uses_half' }
    : { factor: 1, change: 0, reason: 'falling_no_half' };
  return { factor: 1, change: 0, reason: 'rising_base' };
}
export function transferRequest(count: number | null, available: number, base: number): { requested: number; change: 1 | 0 | -1; reason: TransferReason } {
  if (!(base > 0)) throw new Error('invalid transfer sizing input');
  const t = transferFactor(count, available);
  return { requested: ruleNotional(base, t.factor), change: t.change, reason: t.reason };
}

/** The rule's balance for LIVE sizing, derived from the ledger alone, so a
 * restart or a lost side file cannot change it. A banked half is a CRSI entry
 * reserved at half the ticket with a confirmed positive fill; a spent half is
 * one reserved at one and a half with a confirmed fill. A larger entry that is
 * reserved or sent but not yet resolved holds one half against reuse. An
 * acknowledgement, a zero fill or a released reservation moves nothing.
 */
export function crsiBudgetFromLedger(s: Pick<PortfolioLedger, 'orders' | 'reservations'>): { balance: number; pendingDebits: number; available: number } {
  let balance = 0, pendingDebits = 0;
  const sent = new Set<string>();
  for (const o of Object.values(s.orders)) {
    if (o.kind !== 'open') continue;
    sent.add(o.lotId);
    const rule = o.reservation?.sizeRule;
    if (rule?.id !== CRSI_SIZE_RULE) continue;
    if (o.appliedQty > 0) balance += rule.factor === 0.5 ? 1 : rule.factor === 1.5 ? -1 : 0;
    else if (!o.terminal && rule.factor === 1.5) pendingDebits++;
  }
  for (const r of Object.values(s.reservations))
    if (!sent.has(r.id) && r.sizeRule?.id === CRSI_SIZE_RULE && r.sizeRule.factor === 1.5) pendingDebits++;
  if (balance < 0) throw new Error('CRSI size rule balance is negative');
  return { balance, pendingDebits, available: balance - pendingDebits };
}
/** The size rule for one CRSI signal, decided when the owner seals it. `at` is
 * the moment the daily closes were read. No usable closes means the plain ticket. */
export function crsiSizeRule(signal: PortfolioSignal, at: number, ledger: Pick<PortfolioLedger, 'orders' | 'reservations'>, daily: DailyInput | null): SizeRule {
  if (signal.source !== 'CRSI') throw new Error('size rule applies to CRSI only');
  const ctx = dailyContext(signal.eligibleAt - MINUTE, at, daily);
  return { id: CRSI_SIZE_RULE, factor: transferFactor(ctx.count, crsiBudgetFromLedger(ledger).available).factor, count: ctx.count as SizeRule['count'] };
}

export interface CrsiBudgetEntry {
  id: string; decisionAt: number; sourceStart: number; sourceEnd: number; knownAt: number;
  day: number; closes: DailyContext['closes']; dailyKnownAt: number | null; dailyReason: DailyContext['reason']; count: number | null;
  sizingProfile: string | null; base: number; requested: number; reason: TransferReason;
  /** Confirmed balance and the part of it not held by a pending debit, both BEFORE this entry. */
  balanceBefore: number; availableBefore: number;
  /** What the owner actually decided for the unchanged ticket. */
  liveReason: Decision['reason']; liveNotional: number | null;
  /** The factor the owner really applied to this entry. Null: plain ticket, rule not live. */
  liveFactor: SizeRule['factor'] | null;
  /** Would the same capital check have admitted the PROPOSED ticket? Null: not evaluated. */
  candidateAdmitted: boolean | null;
  /** Intended balance change, applied only by a confirmed positive fill. */
  change: 1 | 0 | -1;
  status: 'not_admitted' | 'pending' | 'applied' | 'released';
  link?: string; resolvedAt?: number; balanceAfter?: number; resolution?: string;
}
export interface CrsiBudgetShadowState {
  version: 1; rule: typeof CRSI_BUDGET_RULE; startedAt: number;
  /** Unused half tickets confirmed by fills. Never negative. */
  balance: number;
  entries: Record<string, CrsiBudgetEntry>;
}
function validate(s: CrsiBudgetShadowState): void {
  if (s?.version !== 1 || s.rule !== CRSI_BUDGET_RULE || !Number.isInteger(s.balance) || s.balance < 0
    || !s.entries || typeof s.entries !== 'object' || Array.isArray(s.entries)) throw new Error('invalid CRSI budget shadow state');
  epoch(s.startedAt);
  let balance = 0;
  for (const [id, e] of Object.entries(s.entries)) {
    if (e.id !== id || !['not_admitted', 'pending', 'applied', 'released'].includes(e.status) || ![1, 0, -1].includes(e.change)) throw new Error('invalid CRSI budget shadow entry');
    if (e.status === 'applied') balance += e.change;
  }
  if (balance !== s.balance) throw new Error('CRSI budget shadow balance does not match its applied entries');
}

/** File-backed shadow book. Every method is synchronous and side-effect free
 * for the trading ledger; callers wrap it so a failure here cannot stop servicing. */
export class CrsiBudgetShadow {
  private state: CrsiBudgetShadowState;
  constructor(readonly file: string, private readonly journalFile: string | null = null,
    private readonly now: () => number = Date.now, private readonly persist: (file: string, value: unknown) => void = atomicSfpJson) {
    if (fs.existsSync(file)) { this.state = JSON.parse(fs.readFileSync(file, 'utf8')); validate(this.state); }
    else this.state = { version: 1, rule: CRSI_BUDGET_RULE, startedAt: this.now(), balance: 0, entries: {} };
  }
  get snapshot(): CrsiBudgetShadowState { return structuredClone(this.state); }
  private commit(next: CrsiBudgetShadowState, rows: Record<string, unknown>[]): void {
    validate(next); this.persist(this.file, next); this.state = next;
    // The journal is a convenience copy. The state file is the record.
    if (this.journalFile) try { fs.appendFileSync(this.journalFile, rows.map(r => JSON.stringify({ rule: CRSI_BUDGET_RULE, writtenAt: this.now(), ...r }) + '\n').join('')); } catch { /* state already saved */ }
  }
  private available(s: CrsiBudgetShadowState): number {
    return s.balance - Object.values(s.entries).filter(e => e.status === 'pending' && e.change === -1).length;
  }
  /** Record the proposal for one sealed CRSI signal. Idempotent by signal ID: a
   * repeated call returns the first record and changes nothing. */
  propose(a: { signal: PortfolioSignal; decision: Decision; sizingProfile: unknown; daily: DailyInput | null;
    /** When the daily closes were read. Defaults to the decision clock. */
    at?: number;
    capital?: { equity: number; heldMargin: number; pending: readonly CapitalRequest[]; feeRate: number } | null }): CrsiBudgetEntry {
    const { signal, decision } = a;
    if (signal.source !== 'CRSI' || decision.source !== 'CRSI' || decision.id !== signal.id) throw new Error('not a CRSI signal decision');
    const old = this.state.entries[signal.id]; if (old) return structuredClone(old);
    const profile = sizingProfile(a.sizingProfile), base = ticketNotional('CRSI', profile ?? undefined);
    const sourceEnd = signal.eligibleAt - MINUTE, ctx = dailyContext(sourceEnd, a.at ?? decision.at, a.daily);
    const next = this.snapshot, availableBefore = this.available(next), t = transferRequest(ctx.count, availableBefore, base);
    const r = decision.reservation;
    let candidateAdmitted: boolean | null = null;
    if (a.capital && (r || decision.reason === 'shared_capital')) {
      // Same check the owner ran, with the proposed notional in place of the ticket.
      const request: CapitalRequest = r ? { ...r, requestedNotional: t.requested }
        : { owner: 'setup0', side: signal.side, requestedNotional: t.requested, decisionPrice: 1 };
      candidateAdmitted = admission(a.capital.equity, a.capital.heldMargin,
        [...a.capital.pending.filter(p => (p as Reservation).id !== signal.id), request], a.capital.feeRate).pass;
    }
    const accepted = decision.reason === 'accepted' && !!r;
    // A proposal the same capital check would have refused cannot move the balance.
    const change = accepted && candidateAdmitted !== false ? t.change : 0;
    const entry: CrsiBudgetEntry = { id: signal.id, decisionAt: decision.at, sourceStart: sourceEnd - BAR, sourceEnd, knownAt: signal.knownAt,
      day: ctx.day, closes: ctx.closes, dailyKnownAt: ctx.knownAt, dailyReason: ctx.reason, count: ctx.count,
      sizingProfile: profile, base, requested: t.requested, reason: t.reason,
      balanceBefore: next.balance, availableBefore, liveReason: decision.reason, liveNotional: r?.requestedNotional ?? null, liveFactor: r?.sizeRule?.factor ?? null,
      candidateAdmitted, change, status: accepted ? 'pending' : 'not_admitted' };
    next.entries[entry.id] = entry;
    this.commit(next, [{ type: 'proposal', ...entry, profileMismatch: profile !== ADX_SIZING }]);
    return structuredClone(entry);
  }
  /** One sealed entry group from the setup runtime. Only its CRSI signal, if any, is read. */
  observeSeal(e: { at: number; poll: { sources: readonly { source: string; signal?: PortfolioSignal }[] }; decisions: readonly Decision[];
    equity: number; feeRate: number; heldMargin: number; pending: readonly CapitalRequest[] },
    ctx: { sizingProfile: unknown; daily: DailyInput | null }): CrsiBudgetEntry | null {
    const decision = e.decisions.find(d => d.source === 'CRSI'), signal = e.poll.sources.find(s => s.source === 'CRSI')?.signal;
    if (!decision || !signal) return null;
    return this.propose({ signal, decision, sizingProfile: ctx.sizingProfile, daily: ctx.daily, at: e.at,
      capital: { equity: e.equity, heldMargin: e.heldMargin, pending: e.pending, feeRate: e.feeRate } });
  }
  /** Settle pending proposals from the ledger's own receipts. A confirmed
   * positive fill applies the change once, however many partial fills or
   * repeated calls follow. An acknowledgement alone earns nothing. A confirmed
   * zero fill, or a released unsubmitted reservation, cancels the proposal. An
   * unknown outcome leaves it pending, which keeps a debit held against reuse.
   */
  reconcile(ledger: Pick<PortfolioLedger, 'orders' | 'reservations' | 'cancelledReservations'>): CrsiBudgetEntry[] {
    const next = this.snapshot, changed: CrsiBudgetEntry[] = [];
    for (const e of Object.values(next.entries).sort((a, b) => a.decisionAt - b.decisionAt)) {
      if (e.status !== 'pending') continue;
      const opens = Object.values(ledger.orders).filter(o => o.kind === 'open' && o.lotId === e.id);
      if (opens.length > 1) throw new Error('several entry orders for one CRSI signal');
      const o = opens[0];
      if (o && o.appliedQty > 0) {
        if (next.balance + e.change < 0) throw new Error('CRSI budget shadow balance would go negative');
        next.balance += e.change; Object.assign(e, { status: 'applied', link: o.link, resolvedAt: this.now(), balanceAfter: next.balance, resolution: 'first_confirmed_fill' });
      } else if (o && o.terminal) {
        Object.assign(e, { status: 'released', link: o.link, resolvedAt: this.now(), balanceAfter: next.balance, resolution: o.unsentAt !== undefined ? 'never_sent' : 'confirmed_zero_fill' });
      } else if (!o && !ledger.reservations[e.id] && ledger.cancelledReservations[e.id]) {
        Object.assign(e, { status: 'released', resolvedAt: this.now(), balanceAfter: next.balance, resolution: 'reservation_' + ledger.cancelledReservations[e.id].reason });
      } else continue; // reserved, acknowledged or unknown: nothing is earned or released yet
      changed.push(structuredClone(e));
    }
    if (changed.length) this.commit(next, changed.map(e => ({ type: 'resolution', ...e })));
    return changed;
  }
  /** Small health view: no account values. */
  summary() {
    const all = Object.values(this.state.entries), filled = all.filter(e => e.status === 'applied');
    const last = all.sort((a, b) => a.decisionAt - b.decisionAt).at(-1);
    return { rule: CRSI_BUDGET_RULE, startedAt: this.state.startedAt, balance: this.state.balance, available: this.available(this.state),
      proposals: all.length, filled: filled.length, pending: all.filter(e => e.status === 'pending').length,
      smaller: filled.filter(e => e.requested < e.base).length, larger: filled.filter(e => e.requested > e.base).length,
      // Entries the owner sized by the rule, and those where this log would have chosen another size.
      sizedByRule: all.filter(e => e.liveFactor !== null).length,
      disagreements: all.filter(e => e.liveFactor !== null && e.liveNotional !== null && Math.abs(e.liveNotional - e.requested) > 1e-6).length,
      requestedOnFilled: filled.reduce((n, e) => n + e.requested, 0), baseOnFilled: filled.reduce((n, e) => n + e.base, 0),
      last: last ? { id: last.id, at: last.decisionAt, count: last.count, requested: last.requested, reason: last.reason, status: last.status } : null };
  }
}
