/**
 * The grant fund's two money rules, as charter-core answers them. Every amount is in micro-USDC.
 *
 * Kind 5 (core/src/rules/grant.rt, core/specs/Grant.antt): a grant's spend today, with this cost, stays inside its day cap of
 * `live` x 24 x tick x 1.5. The paymaster asks it before each open, re-open and tick (`dayCapOk`).
 *
 * Kind 6 (the same files): the fund opens a grant only when its balance covers every live grant's remaining hours and 720
 * for the new one, at the tick, with a tenth more (`commitmentOk`). The hours are counted here, in TypeScript.
 *
 * Every step of each product and sum must fit in 64 bits, or the answer is `no too_big`: the same rule as the program's.
 */

import { RULES } from '../core/rules.js';

/** Kind 5, under CHARTER_CORE_GRANT. */
export const DAY_CAP = RULES.find((r) => r.kind === 5)!;
/** Kind 6, under CHARTER_CORE_GRANT. */
export const COMMITMENT = RULES.find((r) => r.kind === 6)!;

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

const fits = (...ns: bigint[]): boolean => ns.every((n) => n >= 0n && n <= TOP);

/** A grant is this many hours of a home (paymaster.ts GRANT_HOURS, repeated here: paymaster.ts imports this file). */
const HOURS = 720;

/** Kinds 5 and 6 answer, as charter-core writes it after its kind and id. */
export type GrantAnswer = 'ok' | 'no cap' | 'no input' | 'no too_big';

/** Each step in turn: undefined once one leaves 64 bits. */
function product(...ns: bigint[]): bigint | undefined {
  let p = 1n;
  for (const n of ns) {
    p *= n;
    if (p > TOP) return undefined;
  }
  return p;
}

/**
 * Kind 5: `ok` when (spent + cost) x 2 <= live x 24 x tick x 3. No live grant or no price is `no input`, as is a cost
 * below 0 (dayCapOk refused all three). The products are taken in that order, each step checked.
 */
export function dayCapVerdict(spent: bigint, live: bigint, tick: bigint, cost: bigint): GrantAnswer {
  if (live <= 0n || tick <= 0n || cost < 0n) return 'no input';
  if (!fits(spent, live, tick, cost)) return 'no too_big';
  const day = product(live, 24n, tick, 3n);
  if (day === undefined || spent + cost > TOP) return 'no too_big';
  const twice = product(spent + cost, 2n);
  if (twice === undefined) return 'no too_big';
  return twice <= day ? 'ok' : 'no cap';
}

/** Kind 5's fields, in the order of its line: `<spent> <live> <tick> <cost>`. */
export const dayCapFields = (spent: bigint, live: bigint, tick: bigint, cost: bigint): bigint[] => [spent, live, tick, cost];

/**
 * The hours a new grant commits the fund to: 720 for it, and for each live grant its hours left, rounded up, between 0 and
 * 720. A count that is not a number is read as a full month.
 */
export function commitmentHours(live: { hoursLeft: number }[]): bigint {
  let hours = BigInt(HOURS);
  for (const g of live) {
    const h = Number.isFinite(g.hoursLeft) ? Math.min(HOURS, Math.max(0, Math.ceil(g.hoursLeft))) : HOURS;
    hours += BigInt(h);
  }
  return hours;
}

/** Kind 6: `ok` when balance x 10 >= hours x tick x 11. No price is `no input`. */
export function commitmentVerdict(balance: bigint, hours: bigint, tick: bigint): GrantAnswer {
  if (tick <= 0n) return 'no input';
  if (!fits(balance, hours, tick)) return 'no too_big';
  const have = product(balance, 10n);
  const owe = product(hours, tick, 11n);
  if (have === undefined || owe === undefined) return 'no too_big';
  return have >= owe ? 'ok' : 'no cap';
}

/** Kind 6's fields, in the order of its line: `<balance> <hours> <tick>`. */
export const commitmentFields = (balance: bigint, hours: bigint, tick: bigint): bigint[] => [balance, hours, tick];
