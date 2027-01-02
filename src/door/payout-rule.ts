/**
 * The door's referral payout rule, as charter-core answers it (kind 8, core/src/rules/payout.rt, core/specs/Payout.antt).
 * Every number is in micro-USDC. `payoutOnce` (src/door/referral-payouts.ts) builds the question from the referral store,
 * the payout log and the wallet's balance, and this answers it.
 */

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

const fits = (...ns: bigint[]): boolean => ns.every((n) => n >= 0n && n <= TOP);

export interface PayoutQuestion {
  /** What the referrer is owed: earned less paid, from the referral store. */
  owed: bigint;
  /** What the day's cap (CHARTER_REFERRAL_DAILY_CAP) has left: the cap less every intent written that UTC day, at least 0. */
  left: bigint;
  /** The least a payout may be (CHARTER_REFERRAL_MIN_PAYOUT). */
  min: bigint;
  /** The wallet's balance: the lower of the run's own running balance and the one re-read just before this send. */
  balance: bigint;
  /** What the wallet must hold after a payout (CHARTER_REFERRAL_KEEP). */
  keep: bigint;
}

/**
 * `pay`: the amount to send, this number and no other. `min`: what is owed, or what the day's cap has left, is under the
 * minimum or nothing. `short`: the payout would take the wallet under its float. `too_big`: a number no line can carry.
 */
export type PayoutAnswer = { pay: bigint } | { no: 'min' | 'short' | 'too_big' };

/** The rule: the lesser of what is owed and what the day's cap has left, when that is at least the minimum and more than 0, and the wallet keeps its float. */
export function payoutVerdict(q: PayoutQuestion): PayoutAnswer {
  if (!fits(q.owed, q.left, q.min, q.balance, q.keep)) return { no: 'too_big' };
  const amount = q.owed < q.left ? q.owed : q.left;
  if (amount === 0n || amount < q.min) return { no: 'min' };
  // Written as a difference, so no sum can pass 64 bits.
  if (q.balance < q.keep || q.balance - q.keep < amount) return { no: 'short' };
  return { pay: amount };
}

/** The answer as charter-core writes it, after its kind and id: `pay 200000`, `no short`. */
export const payoutAnswerText = (a: PayoutAnswer): string => ('pay' in a ? `pay ${a.pay}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<owed> <left> <min> <balance> <keep>`. */
export const payoutFields = (q: PayoutQuestion): bigint[] => [q.owed, q.left, q.min, q.balance, q.keep];
