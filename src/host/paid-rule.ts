/**
 * Paid time, as charter-core answers it (kind 10: core/src/rules/paid.rt, core/specs/Paid.antt). The host asks it in its
 * tick handler, before it answers the door, so before the door's voucher settles: with no yes the host answers 500 and
 * nothing settles, so nothing is paid and nothing is credited (docs/ops.md, "charter-core in charge").
 */
import { RULES, modeOf } from '../core/rules.js';
import { ServiceCore, type ServiceCoreOptions } from '../core/service.js';
import { hoursPerPaidHour } from '../sleep.js';
import type { Lease } from '../types.js';

/** Kind 10, under CHARTER_CORE_PAID. */
export const PAID = RULES.find((r) => r.kind === 10)!;

/** What core-state.json says was held back. */
export const PAID_HELD = 'a paid tick was not credited (answered 500, so the door was not charged)';

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

/** `until`: the paid time after this tick, and no other. `rate`: the rate is 0. `too_big`: past 64 bits. */
export type PaidAnswer = { until: bigint } | { no: 'rate' | 'too_big' };

/** Kind 10: `from + intervalMs x rate`; a rate of 0 is refused, and so is a product or a sum past 64 bits. */
export function paidVerdict(from: bigint, intervalMs: bigint, rate: bigint): PaidAnswer {
  if (![from, intervalMs, rate].every((n) => n >= 0n && n <= TOP)) return { no: 'too_big' };
  if (rate === 0n) return { no: 'rate' };
  const add = intervalMs * rate;
  if (add > TOP || from + add > TOP) return { no: 'too_big' };
  return { until: from + add };
}

/** The answer as charter-core writes it, after its kind and id: `until 43201000`, `no rate`, `no too_big`. */
export const paidAnswerText = (a: PaidAnswer): string => ('until' in a ? `until ${a.until}` : `no ${a.no}`);

/**
 * A tick's question, in the order of its line: `<from> <intervalMs> <rate>`, from the host's own lease record: the paid
 * time so far (or `now` for the first tick), the offer's interval, and the hours one paid hour lasts at the rate in force.
 */
export const paidFields = (l: Lease, now: number, intervalMs: number): bigint[] => [BigInt(l.paidThrough ?? now), BigInt(intervalMs), BigInt(hoursPerPaidHour(l))];

/** Whether every field of a lease's question is a whole number, so it can be asked at all. */
export const paidAskable = (l: Lease, now: number, intervalMs: number): boolean =>
  [l.paidThrough ?? now, intervalMs, hoursPerPaidHour(l)].every((n) => Number.isSafeInteger(n) && n >= 0);

/** How many times, of about 3 s each, the program is asked kind 10's known question at start before the host gives it up. */
const TRIES = 3;

/**
 * CHARTER_CORE_PAID: charter-core for kind 10, run by the host with its records in `dataDir`. Undefined while off. A value
 * other than off, shadow or on stops the host at start. Unlike every other setting, one ahead of what this machine can run
 * does NOT stop the host. `on`, with a program that does not answer kind 10's known question in TRIES tries (a CPU without
 * AVX2, another architecture, or a binary without kind 10): the host runs as with the setting off, its offer unchanged, says
 * so as an error, and leaves `notUsed` in the state file, which the ops check alerts on. In shadow the host goes on asking:
 * its own number is credited either way, the watched file says nothing is compared, and it compares once the program answers.
 */
export async function paidCore(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  log: (m: string) => void,
  o: Partial<Pick<ServiceCoreOptions, 'program' | 'args' | 'answerMs' | 'waitMs' | 'checkMs' | 'restartMs' | 'recheckMs'>> = {},
): Promise<ServiceCore | undefined> {
  const mode = modeOf(PAID, env);
  const core = ServiceCore.create({ service: 'charter-host', dataDir, rules: [PAID], env, held: PAID_HELD, log, ...o });
  if (!core) return undefined;
  for (let i = 0; i < TRIES; i++) if (await core.supports(PAID)) return core;
  const why = 'charter-core cannot answer kind 10 on this machine (it needs x86-64 Linux with AVX2, and a binary with kind 10)';
  if (mode === 'shadow') {
    core.missing(PAID, why);
    return core;
  }
  core.notUsed(why);
  log(`charter-host: ERROR: ${why}; CHARTER_CORE_PAID=${mode} is not used, and paid time is the host's own, as with off`);
  return undefined;
}
