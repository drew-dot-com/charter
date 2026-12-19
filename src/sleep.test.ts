import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeIdOf, homeJob, normalizeSshKeys } from './jobs.js';
import { onTick } from './lease.js';
import { asleep, fallAsleep, hoursPerPaidHour, nextWake, parseSleep, reschedule, SLEEP_HOURS_PER_PAID_HOUR, ticksNeeded, withoutInterval, wokeUp } from './sleep.js';
import type { Lease } from './types.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = 1_700_000_000_000;
const KEYS = normalizeSshKeys(['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1'])!;

function home(over: Partial<Lease> = {}): Lease {
  return { id: 'a'.repeat(32), offerId: 'o1', job: homeJob(KEYS), homeId: homeIdOf(KEYS), state: 'running', createdAt: T0, startedAt: T0, paidIntervals: 3, paidThrough: T0 + 3 * HOUR, ...over };
}

test('twelve hours asleep use one paid hour, and the round trip gives back exactly what is left', () => {
  assert.equal(SLEEP_HOURS_PER_PAID_HOUR, 12);
  const down = fallAsleep(home(), T0);
  assert.equal(down.paidThrough, T0 + 36 * HOUR, 'three paid hours last 36 asleep');
  assert.equal(down.state, 'running', 'an older host build must still read the lease as live');
  assert.equal(asleep(down), true);
  const up = wokeUp(down, T0 + 12 * HOUR);
  assert.equal(up.paidThrough, T0 + 12 * HOUR + 2 * HOUR, 'twelve hours asleep cost one');
  assert.equal(asleep(up), false);
  assert.equal(up.sleep, undefined, 'with no repeating schedule the home is an ordinary one again');
  assert.equal(up.paidIntervals, 3, 'neither step pays anything');
});

test('sleeping and waking at the same moment neither gains nor loses paid time, however often', () => {
  let l = home();
  for (let i = 0; i < 1000; i++) l = wokeUp(fallAsleep(l, T0 + 1234), T0 + 1234);
  assert.equal(l.paidThrough, T0 + 3 * HOUR);
});

test('a tick paid while asleep buys twelve hours of sleep, which is one hour awake', () => {
  const down = fallAsleep(home(), T0);
  const paid = onTick(down, 3, T0 + HOUR, HOUR).lease;
  assert.equal(paid.paidThrough, down.paidThrough! + 12 * HOUR);
  assert.equal(paid.paidIntervals, 4);
  assert.equal(wokeUp(paid, T0).paidThrough, T0 + 4 * HOUR);
  assert.equal(hoursPerPaidHour(home()), 1);
});

test('an interval is taken back at the rate in force now, not the one it was paid at', () => {
  const paidAwake = onTick(home(), 3, T0, HOUR).lease;
  assert.equal(withoutInterval(paidAwake, HOUR).paidThrough, T0 + 3 * HOUR);
  const slept = fallAsleep(paidAwake, T0);
  assert.equal(withoutInterval(slept, HOUR).paidThrough, fallAsleep(home(), T0).paidThrough);
});

test('a repeating schedule keeps its place, sleeps again after its window, and skips times already past', () => {
  const down = fallAsleep(home(), T0, { wakeAt: T0 + 2 * HOUR, everyMinutes: 60, awakeMinutes: 10 });
  // The host was down: the wake comes 2.5 hours late.
  const late = T0 + 4.5 * HOUR;
  const up = wokeUp(down, late);
  assert.equal(up.sleep!.phase, 'awake');
  assert.equal(up.sleep!.sleepAt, late + 10 * MIN, 'a late wake still gets its whole window');
  const again = fallAsleep(up, late + 10 * MIN);
  assert.equal(again.sleep!.wakeAt, T0 + 5 * HOUR, 'on the same beat, one wake for all the missed ones');
  assert.equal(again.sleep!.sleepAt, undefined);
  assert.equal(nextWake({ wakeAt: T0, everyMinutes: 60 }, T0), T0 + HOUR);
  assert.equal(nextWake({ wakeAt: T0 + 1, everyMinutes: 60 }, T0), T0 + 1);
  assert.equal(nextWake({ wakeAt: T0 }, T0 + 1), undefined, 'a single wake does not repeat');
});

test('parseSleep takes the three forms and nothing else', () => {
  assert.deepEqual(parseSleep({}, T0), {});
  assert.deepEqual(parseSleep(undefined, T0), {});
  assert.deepEqual(parseSleep({ wakeAt: T0 + HOUR }, T0), { wakeAt: T0 + HOUR });
  const full = { wakeAt: T0 + HOUR, everyMinutes: 1440, awakeMinutes: 30 };
  assert.deepEqual(parseSleep(full, T0), full);
  for (const bad of [
    [], 'x', null, { wakeAt: T0 }, { wakeAt: T0 + 59_999 }, { wakeAt: T0 + 400 * 24 * HOUR }, { wakeAt: 'soon' }, { wakeAt: T0 + HOUR + 0.5 },
    { everyMinutes: 60, awakeMinutes: 10 }, { wakeAt: T0 + HOUR, everyMinutes: 60 }, { wakeAt: T0 + HOUR, awakeMinutes: 10 },
    { ...full, everyMinutes: 59 }, { ...full, everyMinutes: 44_641 }, { ...full, awakeMinutes: 4 }, { ...full, awakeMinutes: 1440 }, { wakeAT: T0 + HOUR },
  ]) assert.equal(parseSleep(bad, T0), null, JSON.stringify(bad));
  assert.deepEqual(parseSleep({ wakeAt: T0 }), { wakeAt: T0 }, 'the host does not judge the door\'s clock');
});

test('ticksNeeded says how many more hours reach the first wake and its window', () => {
  // 36 hours of sleep use 3 paid hours, and the window needs 10 minutes more.
  assert.equal(ticksNeeded(fallAsleep(home(), T0, { wakeAt: T0 + 36 * HOUR }), T0, HOUR), 1);
  assert.equal(ticksNeeded(fallAsleep(home(), T0, { wakeAt: T0 + 34 * HOUR }), T0, HOUR), 0, '34 hours use 2 h 50: ten minutes are left');
  assert.equal(ticksNeeded(fallAsleep(home(), T0, { wakeAt: T0 + 24 * HOUR, everyMinutes: 1440, awakeMinutes: 120 }), T0, HOUR), 1);
  assert.equal(ticksNeeded(fallAsleep(home(), T0), T0, HOUR), 0, 'no wake time, nothing to reach');
});

test('rescheduling after a failed wake drops its error, so the new schedule is not read as that failure', () => {
  const failed = home({ sleep: { phase: 'asleep', hoursPerPaidHour: 12, wakeAt: T0, failures: 2, wakeError: 'boot_failed', retryAt: T0 + MIN } });
  const next = reschedule(failed, { wakeAt: T0 + 24 * HOUR });
  assert.equal(next.sleep!.wakeAt, T0 + 24 * HOUR);
  assert.equal(next.sleep!.wakeError, undefined, 'the old wake\'s error does not carry into the new schedule');
  assert.equal(next.sleep!.retryAt, undefined);
  assert.equal(next.sleep!.failures, 2, 'the failure count stays, for the retry backoff');
  assert.equal(next.paidThrough, failed.paidThrough, 'the paid time is not touched');
});
