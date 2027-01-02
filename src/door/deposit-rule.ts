/**
 * The door's deposit rules, as charter-core answers them. Every number is in micro-USDC.
 *
 * Kind 3 (core/src/rules/deposit.rt, core/specs/Deposit.antt): how much the door deposits into a host's channel.
 * `capitalAllocator` (src/door/hosts.ts) builds the question from the registry and the capital book; this answers it.
 *
 * Kind 4 (core/src/rules/timeout.rt, core/specs/Timeout.antt): whether a deposit lost to a timeout is the door's own wait,
 * inside the day's cap on such losses (server.ts, `payHostTick`). The ledger gives what the day has spent so far.
 */

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

const fits = (...ns: bigint[]): boolean => ns.every((n) => n >= 0n && n <= TOP);

export interface DepositQuestion {
  /** The deposit for a host of this standing (CHARTER_PROBE_DEPOSIT or CHARTER_HOST_DEPOSIT). */
  deposit: bigint;
  /** The cap on all deposits of hosts of this standing together (CHARTER_PROBE_CAPITAL_CAP or CHARTER_HOST_CAPITAL_CAP). */
  cap: bigint;
  /** What the door has at risk now with every host of this standing, this host included: a sum TypeScript makes. */
  tier: bigint;
  /** What the door has at risk now with this host. */
  locked: bigint;
}

/** `give`: the deposit to sign, this number and no other. `host`: this host already holds a deposit. `cap`: past the tier's cap. */
export type DepositAnswer = { give: bigint } | { no: 'host' | 'cap' | 'too_big' };

/** The rule: a host that holds less than one deposit gets one, while its tier with it stays at or under the cap. */
export function depositVerdict(q: DepositQuestion): DepositAnswer {
  if (!fits(q.deposit, q.cap, q.tier, q.locked)) return { no: 'too_big' };
  if (q.locked >= q.deposit) return { no: 'host' };
  if (q.tier + q.deposit > TOP) return { no: 'too_big' };
  return q.tier + q.deposit <= q.cap ? { give: q.deposit } : { no: 'cap' };
}

/** The answer as charter-core writes it, after its kind and id: `give 100000`, `no cap`. */
export const depositAnswerText = (a: DepositAnswer): string => ('give' in a ? `give ${a.give}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<deposit> <cap> <tier> <locked>`. */
export const depositFields = (q: DepositQuestion): bigint[] => [q.deposit, q.cap, q.tier, q.locked];

/** Kind 4's answer, as charter-core writes it after its kind and id. */
export type TimeoutAnswer = 'ok' | 'no cap' | 'no too_big';

/**
 * Kind 4: `ok` when a deposit timeout that may have cost `lost` keeps the day's door-wide such spend, `spent` so far, at or
 * under `cap` (CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP).
 */
export function timeoutOk(spent: bigint, lost: bigint, cap: bigint): TimeoutAnswer {
  if (!fits(spent, lost, cap) || spent + lost > TOP) return 'no too_big';
  return spent + lost <= cap ? 'ok' : 'no cap';
}
