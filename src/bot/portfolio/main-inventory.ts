/** Shared projection only: auxiliary lots never become ladder rungs. */
import type { LadderPosition } from '../state';
import type { PortfolioLedger } from './ledger';
import { MAIN_BASES, MAIN_SCALE } from './sizing';

/** First buy of the ladder cycle that is open now, read from its rungs' own
 * durable reservations: every rung was reserved at base x 1.35^level. Null when
 * the ladder is flat. A cycle keeps the schedule it opened with until it is
 * flat, whatever first buy is configured for new cycles, and a restart reads
 * the same answer from the same ledger. Rungs that disagree, or that match no
 * frozen schedule, are an error: never guess a size.
 */
export function mainCycleBase(s: PortfolioLedger): number | null {
  let base: number | null = null;
  for (const p of Object.values(s.lots)) {
    if (p.owner !== 'main') continue;
    const opens = Object.values(s.orders).filter(i => i.kind === 'open' && i.lotId === p.id);
    const r = opens[0]?.reservation;
    if (opens.length !== 1 || !r || r.mainLevel === undefined) throw new Error('main lot lacks unique rung provenance; migration required');
    const implied = r.requestedNotional / Math.pow(MAIN_SCALE, r.mainLevel);
    const known = MAIN_BASES.find(b => Math.abs(b - implied) < 1e-6);
    if (known === undefined || (base !== null && known !== base)) throw new Error('main cycle rungs do not share one frozen schedule');
    base = known;
  }
  return base;
}
export function ownedMainPositions(s: PortfolioLedger): LadderPosition[] {
  return Object.values(s.lots).filter(p => p.owner === 'main').map(p => {
    const matches = Object.values(s.orders).filter(i => i.kind === 'open' && i.lotId === p.id);
    const i = matches[0];
    if (matches.length !== 1 || i.owner !== 'main' || i.reservation?.mainLevel === undefined || p.side !== 1)
      throw new Error('main lot lacks unique rung provenance; migration required');
    return { id: p.id, entryPrice: p.cost / p.qty, entryTime: i.at, qty: p.qty, notional: p.cost,
      level: i.reservation.mainLevel, orderId: i.orderId, orderLinkId: i.link };
  }).sort((a, b) => a.entryTime - b.entryTime || a.id.localeCompare(b.id));
}
