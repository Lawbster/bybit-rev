/** Main policy -> existing receipt-owned controller. Call under the ONE shared
 * account loop. Split service/add phases let the portfolio preserve reservations
 * and ordering; this class never creates a competing daemon or account client.
 */
import type { BotConfig } from '../bot-config';
import { PortfolioMainRuntime, mainTargetDecision } from './main-runtime';
import { evaluateMainAdd, evaluateMainExits, mainQuote, validateMainPolicyConfig,
  type MainPolicyInputs, type MainPolicyReport, type MainAddDecision } from './main-policy';
import { closedMinuteEquity, type SetupFeedSnapshot } from './setup-runtime';
import { mainInventoryKey, type ApprovedMainAdd } from './main-bridge';
import type { ExecutionResult, PortfolioExchangeSnapshot } from './execution-coordinator';
import { epoch } from './contract';
import { reportDiagnostic, type RuntimeDiagnostic } from '../../runtime-diagnostics';

export interface MainFeedPort {
  request(now: number): void;
  /** Must return unavailable individual fields on errors, not stale fallbacks. */
  latest(now: number): MainPolicyInputs;
  decisionMark(now: number): SetupFeedSnapshot['price'];
}
export interface MainServiceReport { policy: MainPolicyReport | null; result: ExecutionResult | null; issue: string | null }
export class PortfolioMainDriver {
  private busy = false; private lastAt = 0;
  private readonly config: BotConfig;
  constructor(readonly runtime: PortfolioMainRuntime, config: BotConfig, private readonly feed: MainFeedPort,
    private readonly options: { entriesAllowed: () => boolean; clock?: () => number; diagnostic?: RuntimeDiagnostic }) {
    validateMainPolicyConfig(config); this.config = structuredClone(config);
  }
  private now(): number { const at = (this.options.clock ?? Date.now)(); epoch(at); return at; }
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('main driver already running');
    const at = this.now(); if (at < this.lastAt) throw new Error('main driver clock reversed');
    this.lastAt = at; this.busy = true;
    try { return await fn(); } finally { this.busy = false; }
  }
  private inputs(): MainPolicyInputs | null {
    try { const at = this.now(); this.feed.request(at); return this.feed.latest(at); }
    catch (error) { reportDiagnostic(this.options.diagnostic, 'main_inputs', error); return null; }
  }
  private async serviceInternal(): Promise<MainServiceReport> {
    await this.runtime.maintain(); // Receipt recovery survives feed failures/pause.
    const x = this.inputs();
    if (!x) return { policy: null, result: null, issue: 'main_feed_unavailable' };
    const store = this.runtime.execution.store, draft = store.snapshot, before = JSON.stringify(draft.mainControl);
    const policy = evaluateMainExits(draft, this.config, x, this.now());
    if (JSON.stringify(draft.mainControl) !== before) store.transaction(s => { s.mainControl = draft.mainControl; });
    const a = policy.action;
    if (a) {
      const result = a.kind === 'flatten'
        ? await this.runtime.requestFullClose(a.reason, a.terms, a.inventory)
        : await this.runtime.requestSrPartial(a.action);
      return { policy, result, issue: null };
    }
    const q = mainQuote(x, this.now());
    const result = q ? await this.runtime.maintainTarget({ bid: q.value.bid, tick: q.value.tick, at: q.at }) : null;
    return { policy, result, issue: q ? null : 'quote_unavailable' };
  }
  async service(): Promise<MainServiceReport> { return this.exclusive(() => this.serviceInternal()); }
  /** Account admission is re-read AFTER exit servicing. A cancelled/partially
   * filled maker invalidates this approval in PortfolioMainRuntime, as before.
   */
  async tryAdd(): Promise<{ decision: MainAddDecision | null; result: ExecutionResult }> {
    return this.exclusive(async () => {
      const blocked = (reason: string, decision: MainAddDecision | null = null) => ({ decision, result: { state: 'blocked' as const, reason } });
      if (!this.options.entriesAllowed()) return blocked('paused');
      const service = await this.serviceInternal();
      if (service.policy?.action || service.issue) return blocked('main_exit_or_feed');
      let x = this.inputs(); if (!x) return blocked('main_feed_unavailable');
      const store = this.runtime.execution.store;
      const decide = () => {
        const draft = store.snapshot, before = JSON.stringify(draft.mainControl);
        const d = evaluateMainAdd(draft, this.config, x!, this.now(), !this.options.entriesAllowed());
        if (JSON.stringify(draft.mainControl) !== before) store.transaction(s => { s.mainControl = draft.mainControl; });
        return d;
      };
      let d = decide(); if (!d.approved) return blocked(d.reasons.join(';'), d);
      const refuse = (reason: string): ExecutionResult => ({ state: 'blocked', reason });
      // Synchronous on purpose: the same complete decision also runs on the final
      // account read inside open(), where nothing may be awaited before the send.
      const derive = (evidence: PortfolioExchangeSnapshot): ApprovedMainAdd | ExecutionResult => {
        if (!this.options.entriesAllowed()) return refuse('paused');
        // Also invoked AFTER TP cancellation. Never re-stamp saved evidence.
        x = this.inputs(); if (!x) return refuse('main_feed_unavailable');
        const freshDraft = store.snapshot, beforeFresh = JSON.stringify(freshDraft.mainControl);
        const freshExit = evaluateMainExits(freshDraft, this.config, x, this.now());
        // The enclosing portfolio tick services exits after this attempt. Do not
        // re-enter the busy main runtime from its reapproval callback.
        if (freshExit.action) return refuse('main_exit_preempts_add');
        if (JSON.stringify(freshDraft.mainControl) !== beforeFresh) store.transaction(s => { s.mainControl = freshDraft.mainControl; });
        // The batch target is serviced by maintainTarget(), not by the exit
        // predicates above, and its maker order is off the book while an add is
        // in flight. A bid at or through the target means the ladder should be
        // taking profit, not growing: the time gate alone can approve an add at
        // any price. Refuse here; the enclosing pass services the exit.
        const bid = mainQuote(x, this.now());
        if (!bid) return refuse('quote_unavailable');
        try { if (mainTargetDecision(freshDraft, this.config, bid.value.bid, this.now())?.tp.hit) return refuse('main_target_preempts_add'); }
        catch { return refuse('main_target_unavailable'); }
        d = decide(); if (!d.approved) return refuse(d.reasons.join(';'));
        const at = this.now(), q = mainQuote(x, at), mark = this.feed.decisionMark(at);
        if (!q || !mark) return refuse('capital_mark_unavailable');
        let equity: number;
        try { equity = closedMinuteEquity(store.snapshot, evidence.decisionCash!, mark, at); }
        catch { return refuse('capital_mark_unavailable'); }
        const inventory = mainInventoryKey(store.snapshot);
        return { id: `main:${at}:${inventory.slice(0, 12)}`, at,
          price: q.value.bid, priceKnownAt: q.at, equity, equityKnownAt: evidence.decisionCash!.observedAt,
          feeRate: this.config.feeRate, expectedInventory: inventory, level: d.level, notional: d.notional,
          gatesApproved: true, entriesPaused: !this.options.entriesAllowed() };
      };
      const approve = async (): Promise<ApprovedMainAdd | ExecutionResult> => {
        if (!this.options.entriesAllowed()) return refuse('paused');
        const evidence = await this.runtime.execution.admissionEvidence();
        return evidence ? derive(evidence) : refuse('account_unavailable');
      };
      // The submission's own account read. It has not passed admissionEvidence(),
      // so prove its cash scope and age here before deciding on it.
      const confirm = (evidence: PortfolioExchangeSnapshot): ApprovedMainAdd | ExecutionResult => {
        const cash = evidence.decisionCash, at = this.now();
        if (!cash || cash.scope !== 'USDT_ONLY_HYPE_OWNED' || !Number.isFinite(cash.balance)) return refuse('account_unavailable');
        if (!Number.isSafeInteger(cash.observedAt) || cash.observedAt > at || at - cash.observedAt > 5000)
          return refuse('main_capital_or_price_expired');
        return derive(evidence);
      };
      const approval = await approve();
      if ('state' in approval) return { decision: d, result: approval };
      const result = await this.runtime.openApproved(approval, approve, confirm);
      return { decision: d, result };
    });
  }
}
