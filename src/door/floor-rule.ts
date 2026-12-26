/**
 * The paid time a payer is shown. Every payer (the home's own renew, the CLI, the lease page, the grant fund, the
 * allowance biller) pays the next tick when `paidThrough` is about to run out, and that time comes from the host, a
 * stranger: one that names an earlier time, or none, would be paid early, again and again. The door opened the lease,
 * paid each tick, and passed on each call that put the home to sleep. A tick buys one interval awake, and an hour asleep
 * uses a twelfth of an hour of it, so the door never shows an earlier time than those come to.
 * charter-core answers the same as kind 13 (core/src/rules/floor.rt, core/specs/Floor.antt). Times are epoch ms.
 */
import { asleep, SLEEP_HOURS_PER_PAID_HOUR } from '../sleep.js';
import type { Lease } from '../types.js';
import type { DoorLease } from './ledger.js';
import { countedWake, onSchedule, recordedSleep, surelyAsleep } from './sleep-record.js';

/** What the rule reads of the door's own record of a lease. */
export type PaidRecord = Pick<DoorLease, 'createdAt' | 'ticksPaidToHost' | 'slept' | 'sleeping'> & { offer: Pick<DoorLease['offer'], 'intervalSeconds'> };

export interface FloorQuestion {
  /** When the door opened the lease: before its first tick, so the floor is never past what an honest host says. */
  opened: bigint;
  interval: bigint;
  /** Ticks the door has paid the host on it. */
  ticks: bigint;
  /** Ms the home was surely asleep before `since` (src/door/sleep-record.ts). */
  slept: bigint;
  /** When the sleep being counted began, or 0 for none. The next three are 0 without one. */
  since: bigint;
  /** Its first wake, or 0 for none. */
  wake: bigint;
  /** On a repeating schedule the period, and the awake part of it; else 0. */
  every: bigint;
  awake: bigint;
  /** The time now, or 0 where nothing depends on it: no sleep is being counted and the home is not shown asleep. */
  now: bigint;
  /** 1 when the home is shown asleep, so that what is left of its paid time lasts twelve times as long. */
  resting: bigint;
  /** The paid time the host names, or 0 when it names none that is a time. */
  said: bigint;
}

export type FloorAnswer = { show: bigint } | { no: 'too_big' };

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;
/** Hours asleep that use one paid hour, as charter-core has it. */
const RATE = 12n;

/** Ms of the sleep being counted that have passed: all of it until the wake, and then all but the awake part of each period. */
function stretch(q: FloorQuestion): bigint {
  if (q.since === 0n || q.now <= q.since) return 0n;
  if (q.wake === 0n || q.now <= q.wake) return q.now - q.since;
  if (q.wake < q.since) return 0n;
  if (q.every <= q.awake) return q.wake - q.since;
  const late = q.now - q.wake;
  const over = late % q.every;
  return q.wake - q.since + (late / q.every) * (q.every - q.awake) + (over > q.awake ? over - q.awake : 0n);
}

/** Kind 13: the later of what the host says and what the paid ticks and the sleep come to at the least. */
export function floorVerdict(q: FloorQuestion): FloorAnswer {
  // A field no line can carry is too_big, however it nets away (a negative slept, a said past 64 bits):
  // charter-core reads that question as unreadable, so no shown time may rest on it.
  if (![q.opened, q.interval, q.ticks, q.slept, q.since, q.wake, q.every, q.awake, q.now, q.resting, q.said].every((n) => n >= 0n && n <= TOP)) return { no: 'too_big' };
  const saved = (q.slept + stretch(q)) * (RATE - 1n);
  if (saved > TOP) return { no: 'too_big' };
  const end = q.opened + q.interval * q.ticks + saved / RATE;
  if (end > TOP) return { no: 'too_big' };
  const floor = q.resting !== 0n && end > q.now ? q.now + (end - q.now) * RATE : end;
  if (floor > TOP) return { no: 'too_big' };
  return { show: q.said > floor ? q.said : floor };
}

/** The answer as charter-core writes it, after its kind and id: `show 7201000`, `no too_big`. */
export const floorAnswerText = (a: FloorAnswer): string => ('show' in a ? `show ${a.show}` : `no ${a.no}`);

/** A question's fields, in the order of its line. */
export const floorFields = (q: FloorQuestion): bigint[] => [q.opened, q.interval, q.ticks, q.slept, q.since, q.wake, q.every, q.awake, q.now, q.resting, q.said];

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** Kind 13's question about the time `said` (a host's answer of any type), for a home shown asleep or not. */
export function askAbout(rec: PaidRecord, said: unknown, now: number, resting: boolean): FloorQuestion {
  const r = rec.sleeping;
  const counting = r?.since !== undefined;
  const big = (n: number | undefined): bigint => BigInt(n ?? 0);
  return {
    opened: BigInt(rec.createdAt), interval: BigInt(rec.offer.intervalSeconds) * 1000n, ticks: BigInt(rec.ticksPaidToHost),
    slept: big(r?.slept), since: big(r?.since), wake: big(r && countedWake(r)), every: big(r?.every), awake: big(r?.awake),
    now: counting || resting ? BigInt(now) : 0n, resting: resting ? 1n : 0n, said: isTime(said) ? BigInt(said) : 0n,
  };
}

const answerOf = (q: FloorQuestion): number => {
  const a = floorVerdict(q);
  return 'show' in a ? Number(a.show) : Number(q.opened);
};

/** The earliest the paid time of a lease can honestly end if its home is awake from now on. */
export const floorOf = (rec: PaidRecord, now: number): number => answerOf(askAbout(rec, 0, now, false));

/** The later of the floor and `said`, a host's answer of any type. */
export const paidTimeShown = (rec: PaidRecord, said: unknown, now: number, resting: boolean): number => answerOf(askAbout(rec, said, now, resting));

/** A lease whose next tick is a payer's to time: the door has paid a tick on it, and the host does not say it is over. */
const paying = (lease: Lease, rec: PaidRecord): boolean => rec.ticksPaidToHost > 0 && lease.state !== 'done' && lease.state !== 'closed';

/** Whether a home is shown asleep: the door's record says it surely is, or its host says so of one that was put to sleep through the door. */
export const showsAsleep = (lease: Pick<Lease, 'sleep'>, rec: PaidRecord, now: number): boolean => surelyAsleep(rec.sleeping, now) || (rec.slept === true && asleep(lease));

/** Kind 13's question about a lease as its host answered it; undefined when it has no paid time to weigh. */
export const floorQuestion = (lease: Lease, rec: PaidRecord, now: number): FloorQuestion | undefined =>
  paying(lease, rec) ? askAbout(rec, lease.paidThrough, now, showsAsleep(lease, rec, now)) : undefined;

/**
 * A host's lease as payers are shown it. Besides the paid time, three things a host could say to be paid at once or hours
 * ahead: that a lease with a paid tick still waits for its first (it is `running`), that a home is asleep which nobody put
 * to sleep through the door (`sleep` is left out), and that one is awake which surely sleeps (it is shown asleep).
 */
export function shownLease(lease: Lease, rec: PaidRecord, now: number): Lease {
  if (!paying(lease, rec)) return lease;
  const { sleep, ...rest } = lease;
  const resting = showsAsleep(lease, rec, now);
  // An honest host names the schedule while the home is awake between sleeps too, and `charter renew` goes by it.
  const between = sleep === undefined && onSchedule(rec.sleeping) ? { sleep: { phase: 'awake' as const, hoursPerPaidHour: SLEEP_HOURS_PER_PAID_HOUR, ...recordedSleep(rec.sleeping!, now) } } : {};
  const kept = resting
    ? { sleep: { ...(asleep(lease) ? sleep! : { phase: 'asleep' as const, ...recordedSleep(rec.sleeping!, now) }), hoursPerPaidHour: SLEEP_HOURS_PER_PAID_HOUR } }
    : sleep !== undefined && !asleep(lease) ? { sleep } : between;
  return { ...rest, ...kept, state: 'running', paidThrough: paidTimeShown(rec, lease.paidThrough, now, resting) };
}
