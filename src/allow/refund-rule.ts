/**
 * An ended allowance's refund, as charter-core answers it (kind 12: core/src/rules/refund.rt, core/specs/Refund.antt). The
 * biller asks it before it sends an allowance's credit back to the account it came from (`finish` in src/allow/biller.ts).
 */
import { RULES } from '../core/rules.js';

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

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

/** `refund`: this amount and no other. `open`: the permission can still be pulled from. `sent`: never a second. `nothing`: no credit. `too_big`: a credit no line can carry. */
export type RefundAnswer = { refund: bigint } | { no: 'open' | 'sent' | 'nothing' | 'too_big' };

/** Kind 12: the whole credit, once the permission is closed and no refund is unsettled. */
export function refundVerdict(q: RefundQuestion): RefundAnswer {
  // A credit below 0 or past 64 bits is a number no charter-core line can carry: never a refund of it.
  if (q.credit < 0n || q.credit > TOP) return { no: 'too_big' };
  if (!q.closed) return { no: 'open' };
  if (q.sent) return { no: 'sent' };
  return q.credit === 0n ? { no: 'nothing' } : { refund: q.credit };
}

/** The answer as charter-core writes it, after its kind and id: `refund 161000`, `no sent`. */
export const refundAnswerText = (a: RefundAnswer): string => ('refund' in a ? `refund ${a.refund}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<credit> <closed> <sent>`. */
export const refundFields = (q: RefundQuestion): bigint[] => [q.credit, q.closed ? 1n : 0n, q.sent ? 1n : 0n];
