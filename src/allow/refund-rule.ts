/**
 * An ended allowance's refund, as charter-core answers it (kind 12: core/src/rules/refund.rt, core/specs/Refund.antt). The
 * biller asks it before it sends an allowance's credit back to the account it came from (`finish` in src/allow/biller.ts).
 */
import { RULES } from '../core/rules.js';

/** Kind 12, under CHARTER_CORE_REFUND. */
export const REFUND = RULES.find((r) => r.kind === 12)!;

/** What the ops check's headline says when a refund was held for want of a yes. */
export const REFUND_HELD = 'an allowance refund was not sent';

export interface RefundQuestion {
  /** What the biller holds for the allowance, in micro-USDC. */
  credit: bigint;
  /** The permission is revoked or past its end: nothing more can be pulled from it. */
  closed: boolean;
  /** A refund was sent and its outcome is not known. */
  sent: boolean;
}

/** `refund`: this amount and no other. `open`: the permission can still be pulled from. `sent`: never a second. `nothing`: no credit. */
export type RefundAnswer = { refund: bigint } | { no: 'open' | 'sent' | 'nothing' };

/** Kind 12: the whole credit, once the permission is closed and no refund is unsettled. */
export function refundVerdict(q: RefundQuestion): RefundAnswer {
  if (!q.closed) return { no: 'open' };
  if (q.sent) return { no: 'sent' };
  return q.credit === 0n ? { no: 'nothing' } : { refund: q.credit };
}

/** The answer as charter-core writes it, after its kind and id: `refund 161000`, `no sent`. */
export const refundAnswerText = (a: RefundAnswer): string => ('refund' in a ? `refund ${a.refund}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<credit> <closed> <sent>`. */
export const refundFields = (q: RefundQuestion): bigint[] => [q.credit, q.closed ? 1n : 0n, q.sent ? 1n : 0n];
