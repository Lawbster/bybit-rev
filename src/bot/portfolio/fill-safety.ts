/** Pre-submission view of the owner's own post-fill capital limit.
 *
 * The coordinator checks two different things. Before an entry is sent it runs
 * admission(): equity less both fees of the new ticket against existing margin
 * plus the new ticket's reserve. After any fill it runs the standing limit
 * (checkFilledCapital): equity against margin plus the 0.2% / stop-risk add-on
 * of EVERY open auxiliary lot. Admission never counts the add-ons of lots that
 * are already open, so an entry admitted with a few dollars to spare can fill
 * and then fail the standing limit, which latches `filled_capital_limit`
 * recovery and blocks all new risk until an operator clears it.
 *
 * prospectiveFillLimit() evaluates that standing limit for the book as it would
 * be one instant after the fill, from values known before submission only: the
 * current account equity, the owned lots, the ticket and the quote. It is NOT
 * wired into the owner. Using it as a gate would refuse entries that are
 * admitted today, which is a live admission change for the operator to decide.
 * It relaxes nothing: it can only refuse.
 */
import { BUDGET_LEVERAGE } from './contract';
import { fillReserves, type ExecutedRequest } from './capital';

export interface ProspectiveFill {
  /** True when the standing post-fill limit would still hold. */
  pass: boolean;
  /** equityAfter - need. Negative means the fill would latch recovery. */
  headroom: number;
  equityAfter: number;
  need: number;
}
export function prospectiveFillLimit(args: {
  /** Account equity now, as the standing limit reads it (exchange equity). */
  equity: number;
  /** Budget margin of the lots already owned. */
  heldMargin: number;
  /** Every owned lot, as checkFilledCapital lists them. */
  lots: readonly ExecutedRequest[];
  /** The entry about to be sent, at the quote it would be sized on. */
  entry: ExecutedRequest;
  feeRate: number;
  /** Allowance for filling worse than the mark, in basis points of notional.
   * It lowers equity at once and, for a bracketed entry, widens the stop risk. */
  adverseBps?: number;
}): ProspectiveFill {
  const { entry, feeRate } = args, bps = args.adverseBps ?? 0;
  if (![args.equity, args.heldMargin, feeRate, bps].every(Number.isFinite) || feeRate < 0 || bps < 0) throw new Error('invalid prospective fill');
  const notional = entry.qty * entry.price, slip = notional * bps / 1e4;
  // Filled worse by the allowance: a long pays more, a short receives less.
  const price = entry.price * (1 + entry.side * bps / 1e4);
  const equityAfter = args.equity - feeRate * entry.qty * price - slip;
  const limit = fillReserves(args.heldMargin + entry.qty * price / BUDGET_LEVERAGE[entry.owner], [...args.lots, { ...entry, price }]);
  const need = Math.max(limit.fillRequired, limit.fillReserve);
  return { pass: equityAfter > 0 && equityAfter >= need, headroom: equityAfter - need, equityAfter, need };
}
