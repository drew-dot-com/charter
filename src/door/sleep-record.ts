/**
 * The door's own record of when a home was surely asleep, kept from the sleep and wake calls that pass through it. An hour
 * asleep uses a twelfth of a paid hour, so this says how much later the paid time ends than its ticks alone bought
 * (src/door/floor-rule.ts). It only ever counts sleep an honest host must have given:
 *
 * - from the moment the host said yes, not from the call;
 * - until the wake time that was asked for, less WAKE_SLACK_MS for a host whose clock runs ahead, or until a wake call is
 *   sent. A host never wakes a home earlier: a web visit does not, a full host or a failed wake is only ever late, and all
 *   of that time is at the sleep rate (src/host/loop.ts);
 * - on a repeating schedule, all but the awake minutes of each period;
 * - nothing after a call whose answer was lost, until the host says that the home is asleep.
 *
 * Every function gives a new record. Times are epoch ms.
 */
import { DOOR_AUTH_WINDOW_MS } from '../door-auth.js';
import { nextWake, type SleepRequest } from '../sleep.js';
import type { SleepState } from '../types.js';

/** A host's clock may run this far ahead of the door's before it takes no call from it. */
export const WAKE_SLACK_MS = DOOR_AUTH_WINDOW_MS;
/** A call whose answer was lost may still reach the host for this long, so what the host says is not taken before. */
export const SETTLE_MS = 120_000;
const MINUTE_MS = 60_000;

export interface SleepRecord {
  /** Ms surely asleep before `since`. */
  slept: number;
  /** The sleep being counted: from here, until `wake` or without end. Absent: none. */
  since?: number;
  /** The first wake, as it was asked for. */
  wake?: number;
  /** A repeating schedule: the period and how much of it is awake, in ms. */
  every?: number;
  awake?: number;
  /** Epoch ms of a call whose answer the door does not have: the host may have done it or not. */
  unsure?: number;
}

/** The first wake as it is counted: WAKE_SLACK_MS early, and not before the sleep began. */
export const countedWake = (r: SleepRecord): number | undefined => (r.wake === undefined || r.since === undefined ? undefined : Math.max(r.since, r.wake - WAKE_SLACK_MS));

/** Ms of the sleep being counted that have passed. charter-core kind 13 has the same sum (core/specs/Floor.antt). */
export function stretchAt(r: SleepRecord, now: number): number {
  const { since, every, awake } = r;
  const wake = countedWake(r);
  if (since === undefined || now <= since) return 0;
  if (wake === undefined || now <= wake) return now - since;
  if (every === undefined || awake === undefined || awake >= every) return wake - since;
  const late = now - wake;
  return wake - since + Math.floor(late / every) * (every - awake) + Math.max(0, (late % every) - awake);
}

/**
 * Whether the home is surely asleep now: until its first wake is due. After that a repeating schedule's wakes may have come
 * late, so the hours asleep are known (stretchAt) and the moment is not.
 */
export function surelyAsleep(r: SleepRecord | undefined, now: number): boolean {
  if (r?.since === undefined || now < r.since) return false;
  const wake = countedWake(r);
  return wake === undefined || now < wake;
}

/** Whether the home is on a repeating schedule. */
export const onSchedule = (r: SleepRecord | undefined): boolean => r?.since !== undefined && r.every !== undefined;

/** The record as it stands, with nothing being counted any more: a call is about to be sent, or the home is told to wake. */
export function stopCounting(r: SleepRecord | undefined, now: number): SleepRecord {
  return { slept: r ? r.slept + stretchAt(r, now) : 0 };
}

/** Before a call: whatever becomes of its answer, no sleep is counted that the call may have ended. */
export const calling = (r: SleepRecord | undefined, now: number): SleepRecord => ({ ...stopCounting(r, now), unsure: now });

const count = (slept: number, now: number, s: SleepRequest): SleepRecord => ({
  slept,
  since: now,
  ...(s.wakeAt === undefined ? {} : { wake: s.wakeAt }),
  ...(s.wakeAt === undefined || s.everyMinutes === undefined || s.awakeMinutes === undefined ? {} : { every: s.everyMinutes * MINUTE_MS, awake: s.awakeMinutes * MINUTE_MS }),
});

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** The schedule a host names, as far as it is one. */
function named(s: Partial<SleepState>): SleepRequest {
  if (!isTime(s.wakeAt)) return {};
  return isTime(s.everyMinutes) && isTime(s.awakeMinutes) ? { wakeAt: s.wakeAt, everyMinutes: s.everyMinutes, awakeMinutes: s.awakeMinutes } : { wakeAt: s.wakeAt };
}

/** Whether the host names a wake that is due, or will be within WAKE_SLACK_MS: the home may wake at any moment. */
export const wakeIsDue = (said: Partial<SleepState> | null | undefined, now: number): boolean => isTime(said?.wakeAt) && said.wakeAt <= now + WAKE_SLACK_MS;

/**
 * The host said yes to a sleep. `before` is the record before the call, `sent` when it went out, `ask` the call's schedule
 * and `said` the sleep the host answers with. The schedule is the one asked for. An empty call keeps the schedule the home
 * has: the door's record of it, or the host's word where the record is not sure. Where the host names a wake that is due, or
 * will be within WAKE_SLACK_MS, the home may wake at any moment, so nothing new is counted.
 */
export function fellAsleep(before: SleepRecord | undefined, sent: number, now: number, ask: SleepRequest, said: Partial<SleepState> | null | undefined): SleepRecord {
  const { slept } = stopCounting(before, sent);
  if (ask.wakeAt !== undefined) return count(slept, now, ask);
  if (before && before.unsure === undefined && surelyAsleep(before, now)) return before;
  // A home that never slept has no wake that could be due, whatever its host says.
  if (before && wakeIsDue(said, now)) return before.unsure === undefined ? before : { slept, unsure: before.unsure };
  if (before?.unsure !== undefined) return count(slept, now, named(said ?? {}));
  if (before?.since !== undefined && before.wake !== undefined && before.every !== undefined && before.awake !== undefined) {
    const at = nextWake({ wakeAt: before.wake, everyMinutes: before.every / MINUTE_MS, awakeMinutes: before.awake / MINUTE_MS }, now)!;
    return count(slept, now, { wakeAt: at, everyMinutes: before.every / MINUTE_MS, awakeMinutes: before.awake / MINUTE_MS });
  }
  return count(slept, now, {});
}

/**
 * What a read of the lease adds: a record that is not sure (`calling`), or that a home which slept before the door kept
 * records does not have, takes the host's word that the home is asleep, since a sleeping home only has more time. The same
 * record when there is nothing to take.
 */
export function readAsleep(r: SleepRecord | undefined, now: number, said: Partial<SleepState>): SleepRecord | undefined {
  if (r && (r.unsure === undefined || now < r.unsure + SETTLE_MS)) return r;
  if (said.wakeAt !== undefined && !(isTime(said.wakeAt) && said.wakeAt - WAKE_SLACK_MS > now)) return r;
  return count(r?.slept ?? 0, now, named(said));
}

/** The schedule of a home surely asleep or on a repeating schedule, as a lease shows it. */
export function recordedSleep(r: SleepRecord, now: number): Pick<SleepState, 'wakeAt' | 'everyMinutes' | 'awakeMinutes'> {
  if (r.wake === undefined) return {};
  const repeats = r.every === undefined || r.awake === undefined ? {} : { everyMinutes: r.every / MINUTE_MS, awakeMinutes: r.awake / MINUTE_MS };
  return { wakeAt: nextWake({ wakeAt: r.wake, ...repeats }, now)!, ...repeats };
}
