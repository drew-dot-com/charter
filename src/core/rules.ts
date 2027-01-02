/**
 * The kinds of question that charter-core answers (core/README.md). A line is `<kind> <id> <field> ...`, and its answer
 * `<kind> <id> <text>`, or `1 0 no unreadable` for a line it cannot read, a kind it does not know included.
 */

/** A rule's setting: unset or `off` (nothing runs), `shadow` (asked, and only logged), or `on` (in charge: nothing without its yes). */
export type CoreMode = 'off' | 'shadow' | 'on';

export interface CoreRule {
  /** The first number of its lines. */
  kind: number;
  name: string;
  /** The setting that says its mode. */
  setting: string;
  /** A question whose answer is known: a program that answers it otherwise does not have this rule. */
  check: { fields: readonly bigint[]; answer: string };
}

/** Each rule's task adds its kind here, in order. */
export const RULES: readonly CoreRule[] = [
  // The first example in core/README.md.
  { kind: 1, name: 'tick', setting: 'CHARTER_CORE', check: { fields: [5000n, 5000n, 50_000n, 50_000n, 0n], answer: 'sign 55000' } },
  // The first voucher of a tick (src/door/tick-range-rule.test.ts): price, elsewhere, floor, voucher, late, no parts yet.
  { kind: 2, name: 'ranges', setting: 'CHARTER_CORE_RANGES', check: { fields: [5000n, 0n, 50_000n, 55_000n, 0n, 0n], answer: 'take 5000' } },
  // A first probe deposit into an empty tier (src/door/deposit-rule.test.ts): deposit, cap, tier, locked.
  { kind: 3, name: 'deposit', setting: 'CHARTER_CORE_DEPOSIT', check: { fields: [100_000n, 1_000_000n, 0n, 0n], answer: 'give 100000' } },
  // A first deposit timeout of the day, inside the default cap (src/door/deposit-rule.test.ts): spent, lost, cap.
  { kind: 4, name: 'timeout', setting: 'CHARTER_CORE_TIMEOUT', check: { fields: [0n, 5000n, 100_000n], answer: 'ok' } },
  // One grant's first tick of the day at 5000 (src/fund/grant-rule.test.ts): spent, live, tick, cost.
  { kind: 5, name: 'day_cap', setting: 'CHARTER_CORE_GRANT', check: { fields: [0n, 1n, 5000n, 5000n], answer: 'ok' } },
  // A first grant at 5000, with the balance that covers it exactly: balance, hours, tick.
  { kind: 6, name: 'commitment', setting: 'CHARTER_CORE_GRANT', check: { fields: [3_960_000n, 720n, 5000n], answer: 'ok' } },
  // A first pull for a tick of 5000 with nothing in credit (src/allow/pull-rule.test.ts): credit, tick, remaining.
  { kind: 7, name: 'pull', setting: 'CHARTER_CORE_PULL', check: { fields: [0n, 5000n, 1_000_000n], answer: 'pull 120000' } },
  // A first referral payout of the day at the door's defaults (src/door/payout-rule.test.ts): owed, left, min, balance, keep.
  { kind: 8, name: 'referral', setting: 'CHARTER_CORE_REFERRAL', check: { fields: [200_000n, 5_000_000n, 100_000n, 100_000_000n, 5_000_000n], answer: 'pay 200000' } },
  // A first sweep at the door's default float, nothing owed (src/door/sweep-rule.test.ts): balance, keep, reserve.
  { kind: 9, name: 'sweep', setting: 'CHARTER_CORE_SWEEP', check: { fields: [40_000_000n, 15_000_000n, 0n], answer: 'send 25000000' } },
  // A tick on a sleeping home, paid through 1000, at an hour's interval (src/host/paid-rule.test.ts): from, intervalMs, rate.
  { kind: 10, name: 'paid', setting: 'CHARTER_CORE_PAID', check: { fields: [1000n, 3_600_000n, 12n], answer: 'until 43201000' } },
  // One host, and one that has charged more than was deposited (src/door/risk-rule.test.ts): before, then deposited and charged of each.
  { kind: 11, name: 'capital', setting: 'CHARTER_CORE_CAPITAL', check: { fields: [0n, 500_000n, 13_000n, 5000n, 9000n], answer: 'risk 487000' } },
  // An ended allowance's credit, its permission revoked, nothing sent yet (src/allow/refund-rule.test.ts): credit, closed, sent.
  { kind: 12, name: 'refund', setting: 'CHARTER_CORE_REFUND', check: { fields: [161_000n, 1n, 0n], answer: 'refund 161000' } },
  // Two hourly ticks and thirteen hours asleep, and a host that says the time ran out long ago (src/door/floor-rule.test.ts):
  // opened, interval, ticks, slept, since, wake, every, awake, now, resting, said.
  { kind: 13, name: 'floor', setting: 'CHARTER_CORE_FLOOR', check: { fields: [1000n, 3_600_000n, 2n, 3_600_000n, 1000n, 0n, 0n, 0n, 43_201_000n, 1n, 1n], answer: 'show 126001000' } },
];

/** The longest line the program reads, without its line feed. */
export const LONGEST_LINE = 512;

export function modeOf(rule: CoreRule, env: NodeJS.ProcessEnv): CoreMode {
  const t = env[rule.setting]?.trim();
  if (!t || t === 'off') return 'off';
  if (t === 'shadow' || t === 'on') return t;
  throw new Error(`${rule.setting} must be off, shadow or on`);
}

/** One question, without its line feed. */
export const askLine = (kind: number, id: bigint, fields: readonly bigint[]): string => [BigInt(kind), id, ...fields].join(' ');
