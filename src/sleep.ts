import type { Lease, SleepState } from './types.js';

/**
 * Sleep: the host removes a home's box and keeps its disk, and the lease's paid time runs slower meanwhile.
 * There is one clock, `paidThrough`, always the moment the lease runs out if nothing changes. Falling asleep and
 * waking rescale what is left of it and pay nothing, so neither step can charge anyone. Pure functions, with no
 * node import: the browser bundle reads them too.
 */

/** Hours asleep that use one paid hour. Kept on each sleeping lease, so a change here never reaches one asleep already. */
export const SLEEP_HOURS_PER_PAID_HOUR = 12;

const MINUTE_MS = 60_000;
/** A wake time is at least this far ahead when the door takes it, and at most MAX_WAKE_AHEAD_MS. */
export const MIN_WAKE_AHEAD_MS = MINUTE_MS;
export const MAX_WAKE_AHEAD_MS = 366 * 86_400_000;
export const MIN_EVERY_MINUTES = 60;
/** 31 days. */
export const MAX_EVERY_MINUTES = 44_640;
export const MIN_AWAKE_MINUTES = 5;
/** Awake time a single wake must still have for its schedule to count as reached. */
export const WAKE_RESERVE_MINUTES = 10;

/** When a sleeping home wakes: never (by hand only), once, or every `everyMinutes` for `awakeMinutes` at a time. */
export interface SleepRequest {
  /** Epoch ms. */
  wakeAt?: number;
  everyMinutes?: number;
  awakeMinutes?: number;
}

/**
 * A sleep request from its JSON body, or null when it is not one. An absent body is `{}`. With `now`, the wake time
 * must also lie ahead within bounds: the door checks that; the host does not, since its clock may differ.
 */
export function parseSleep(body: unknown, now?: number): SleepRequest | null {
  if (body === undefined) return {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { wakeAt, everyMinutes, awakeMinutes, ...other } = body as Record<string, unknown>;
  // A misspelt field would otherwise put the home to sleep with no wake time.
  if (Object.keys(other).length > 0) return null;
  const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
  if (wakeAt === undefined) return everyMinutes === undefined && awakeMinutes === undefined ? {} : null;
  if (!whole(wakeAt, 1, Number.MAX_SAFE_INTEGER)) return null;
  if (now !== undefined && (wakeAt < now + MIN_WAKE_AHEAD_MS || wakeAt > now + MAX_WAKE_AHEAD_MS)) return null;
  if (everyMinutes === undefined && awakeMinutes === undefined) return { wakeAt };
  // Both or neither: a repeat with no end to its window never sleeps again, and a window with no repeat never wakes again.
  if (!whole(everyMinutes, MIN_EVERY_MINUTES, MAX_EVERY_MINUTES) || !whole(awakeMinutes, MIN_AWAKE_MINUTES, everyMinutes - 1)) return null;
  return { wakeAt, everyMinutes, awakeMinutes };
}

/** The lease runs at the sleep rate: from the moment it is told to sleep until its box is up again. */
export function asleep(l: Pick<Lease, 'sleep'>): boolean {
  // `!=`: a door reads this off a stranger host's JSON, where it may be null.
  return l.sleep != null && l.sleep.phase !== 'awake';
}

/** How many hours one paid hour lasts on this lease now. */
export function hoursPerPaidHour(l: Pick<Lease, 'sleep'>): number {
  return asleep(l) ? l.sleep!.hoursPerPaidHour : 1;
}

/** The schedule's next wake strictly after a repeat that has passed; a time still ahead is kept. Undefined: none. */
export function nextWake(s: SleepRequest, now: number): number | undefined {
  if (s.wakeAt === undefined || s.wakeAt > now) return s.wakeAt;
  if (s.everyMinutes === undefined) return undefined;
  const every = s.everyMinutes * MINUTE_MS;
  return s.wakeAt + (Math.floor((now - s.wakeAt) / every) + 1) * every;
}

function scheduleOf(s: SleepRequest): SleepRequest {
  return {
    ...(s.wakeAt !== undefined ? { wakeAt: s.wakeAt } : {}),
    ...(s.everyMinutes !== undefined ? { everyMinutes: s.everyMinutes, awakeMinutes: s.awakeMinutes } : {}),
  };
}

/**
 * An awake home whose awake window has ended, at the sleep rate from the window's end: a host that was down then bills no
 * awake time past it. Anything else is returned unchanged.
 */
export function windowEnded(l: Lease, now: number): Lease {
  const at = l.sleep?.phase === 'awake' ? l.sleep.sleepAt : undefined;
  if (l.state !== 'running' || at === undefined || now < at || (l.paidThrough ?? 0) <= at) return l;
  return fallAsleep(l, at);
}

/** An awake home told to sleep, on `schedule` or the repeating one it has. Its box is still to be stopped (`stopping`). */
export function fallAsleep(l: Lease, now: number, schedule: SleepRequest = l.sleep ?? {}): Lease {
  const left = Math.max(0, (l.paidThrough ?? now) - now);
  const wakeAt = nextWake(schedule, now);
  const { wakeAt: _past, ...rest } = scheduleOf(schedule);
  return {
    ...l,
    paidThrough: now + left * SLEEP_HOURS_PER_PAID_HOUR,
    sleep: { phase: 'stopping', hoursPerPaidHour: SLEEP_HOURS_PER_PAID_HOUR, ...rest, ...(wakeAt !== undefined ? { wakeAt } : {}) },
  };
}

/** A home asleep or falling asleep, on another schedule. The paid time is not touched. */
export function reschedule(l: Lease, schedule: SleepRequest): Lease {
  const { wakeAt: _w, everyMinutes: _e, awakeMinutes: _a, retryAt: _r, ...kept } = l.sleep!;
  return { ...l, sleep: { ...kept, ...scheduleOf(schedule) } };
}

/** Awake time left on a lease at the sleep rate, in ms. */
export function awakeMsLeft(l: Lease, now: number): number {
  return Math.max(0, Math.floor(((l.paidThrough ?? now) - now) / hoursPerPaidHour(l)));
}

/** A sleeping home whose box has started: back at the full rate, and on a repeating schedule due to sleep again. */
export function wokeUp(l: Lease, now: number): Lease {
  const { sleep, ...rest } = l;
  const up: Lease = { ...rest, paidThrough: now + awakeMsLeft(l, now) };
  if (sleep?.everyMinutes === undefined || sleep.awakeMinutes === undefined) return up;
  const next: SleepState = {
    phase: 'awake', hoursPerPaidHour: sleep.hoursPerPaidHour, ...scheduleOf(sleep), sleepAt: now + sleep.awakeMinutes * MINUTE_MS,
  };
  return { ...up, sleep: next };
}

/** The lease with one paid interval less, at the rate in force now: an interval paid awake may have been stretched since. */
export function withoutInterval(l: Lease, intervalMs: number): Lease {
  return { ...l, paidIntervals: l.paidIntervals - 1, ...(l.paidThrough === undefined ? {} : { paidThrough: l.paidThrough - intervalMs * hoursPerPaidHour(l) }) };
}

/** How many more ticks a lease at the sleep rate needs to reach its first wake with its awake window still paid. */
export function ticksNeeded(l: Lease, now: number, intervalMs: number): number {
  const s = l.sleep;
  if (s?.wakeAt === undefined) return 0;
  const need = Math.max(0, s.wakeAt - now) / s.hoursPerPaidHour + (s.awakeMinutes ?? WAKE_RESERVE_MINUTES) * MINUTE_MS;
  return Math.max(0, Math.ceil((need - awakeMsLeft(l, now)) / intervalMs));
}

/**
 * A closed lease whose box was coming up (`waking`) or going away (`stopping`) when it closed: in both, no
 * one has seen the box gone, so it may still be there (a failed stop, or a host crash between the close and
 * the stop). Its home takes no other lease until the window tick has seen the box gone.
 */
export function boxLeft(l: Pick<Lease, 'state' | 'sleep'>): boolean {
  return l.state === 'closed' && (l.sleep?.phase === 'waking' || l.sleep?.phase === 'stopping');
}

/** The lease's box exists, is being made or is being removed: it holds one of the host's slots. */
export function holdsBox(l: Pick<Lease, 'sleep'>): boolean {
  return l.sleep?.phase !== 'asleep';
}

/** Asleep past its wake time, and not waiting out a failed try. */
export function wakeDue(l: Pick<Lease, 'sleep'>, now: number): boolean {
  const s = l.sleep;
  return s?.phase === 'asleep' && s.wakeAt !== undefined && s.wakeAt <= now && (s.retryAt === undefined || s.retryAt <= now);
}
