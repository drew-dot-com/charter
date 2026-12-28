/**
 * The allowance biller's pull, as charter-core answers it (kind 7: core/src/rules/pull.rt, core/specs/Pull.antt). Every
 * amount is in micro-USDC. The biller asks it before every pull from a person's spend permission (`pullNeed`).
 */
import { RULES } from '../core/rules.js';

/** Kind 7, under CHARTER_CORE_PULL. */
export const PULL = RULES.find((r) => r.kind === 7)!;

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

const fits = (...ns: bigint[]): boolean => ns.every((n) => n >= 0n && n <= TOP);

/** A pull is at most this many ticks (biller.ts PULL_TICKS, repeated here: biller.ts imports this file). */
const TICKS = 24n;

/** `pull`: this amount and no other, 0 for nothing. `too_big`: 24 x tick leaves 64 bits, or a number no line can carry. */
export type PullAnswer = { pull: bigint } | { no: 'too_big' };

/**
 * Kind 7: nothing when the credit already covers a tick; else up to 24 ticks less the credit, capped by what the permission
 * has left this period; nothing when that cap leaves less than the one tick needed. A pull is never more than `remaining`,
 * never more than 24 x tick, and when it is more than 0 the credit with it covers a tick.
 */
export function pullVerdict(credit: bigint, tick: bigint, remaining: bigint): PullAnswer {
  if (!fits(credit, tick, remaining) || tick * TICKS > TOP) return { no: 'too_big' };
  if (credit >= tick) return { pull: 0n };
  const want = tick * TICKS - credit;
  if (remaining < want) return { pull: remaining < tick - credit ? 0n : remaining };
  return { pull: want };
}

/** The answer as charter-core writes it, after its kind and id: `pull 168000`, `pull 0`, `no too_big`. */
export const pullAnswerText = (a: PullAnswer): string => ('pull' in a ? `pull ${a.pull}` : `no ${a.no}`);

/**
 * A question's fields, in the order of its line: `<credit> <tick> <remaining>`. A permission's allowance is up to 160 bits,
 * so what it has left may be more than a line can carry: it is sent as 2^64 - 1, which changes no answer, since a pull
 * is at most 24 x tick, itself under 2^64 whenever the answer is a pull.
 */
export const pullFields = (credit: bigint, tick: bigint, remaining: bigint): bigint[] => [credit, tick, remaining > TOP ? TOP : remaining];
