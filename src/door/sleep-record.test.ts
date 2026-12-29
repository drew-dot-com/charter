import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asleep, awakeMsLeft, fallAsleep, reschedule, wakeDue, windowEnded, wokeUp, type SleepRequest } from '../sleep.js';
import type { Lease } from '../types.js';
import { floorOf, shownLease, type PaidRecord } from './floor-rule.js';
import { calling, fellAsleep, readAsleep, recordedSleep, SETTLE_MS, stopCounting, stretchAt, surelyAsleep, WAKE_SLACK_MS, type SleepRecord } from './sleep-record.js';
import { seeded } from './test-core.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T = 1_800_000_000_000;

test('a sleep with no wake time counts from the host\'s yes until a wake call is sent', () => {
  const r = fellAsleep(undefined, T, T + 5000, {}, { phase: 'stopping', hoursPerPaidHour: 12 });
  assert.deepEqual(r, { slept: 0, since: T + 5000 });
  assert.equal(stretchAt(r, T + HOUR), HOUR - 5000);
  assert.equal(surelyAsleep(r, T + 400 * HOUR), true);
  assert.deepEqual(stopCounting(r, T + HOUR), { slept: HOUR - 5000 });
});

test('a wake time ends it, a minute early, and a repeating schedule counts all but its awake minutes', () => {
  const once = fellAsleep(undefined, T, T, { wakeAt: T + 10 * HOUR }, undefined);
  assert.equal(stretchAt(once, T + 50 * HOUR), 10 * HOUR - WAKE_SLACK_MS);
  assert.equal(surelyAsleep(once, T + 10 * HOUR), false);
  const daily = fellAsleep(undefined, T, T, { wakeAt: T + 24 * HOUR, everyMinutes: 1440, awakeMinutes: 60 }, undefined);
  assert.equal(stretchAt(daily, T + 24 * HOUR + 30 * MIN), 24 * HOUR - MIN);
  assert.equal(stretchAt(daily, T + 10 * 24 * HOUR - MIN), (24 + 9 * 23) * HOUR - MIN);
  assert.deepEqual([23.5, 24.5, 25.5].map((h) => surelyAsleep(daily, T + h * HOUR)), [true, false, false], 'after its first wake a later one may be late');
  assert.deepEqual(recordedSleep(daily, T + 30 * HOUR), { wakeAt: T + 48 * HOUR, everyMinutes: 1440, awakeMinutes: 60 });
});

test('a call whose answer is lost counts no sleep, until the host says the home is asleep', () => {
  const r = fellAsleep(undefined, T, T, {}, undefined);
  const lost = calling(r, T + 2 * HOUR);
  assert.deepEqual(lost, { slept: 2 * HOUR, unsure: T + 2 * HOUR });
  const says = { phase: 'asleep' as const, hoursPerPaidHour: 12 };
  assert.equal(readAsleep(lost, T + 2 * HOUR + SETTLE_MS - 1, says), lost, 'the call may still be on its way');
  assert.deepEqual(readAsleep(lost, T + 3 * HOUR, says), { slept: 2 * HOUR, since: T + 3 * HOUR });
  assert.equal(readAsleep(lost, T + 3 * HOUR, { ...says, wakeAt: T + 3 * HOUR }), lost, 'about to wake');
  assert.equal(readAsleep(r, T + 3 * HOUR, says), r, 'a record that is sure takes nothing from the host');
  assert.deepEqual(readAsleep(undefined, T, says), { slept: 0, since: T }, 'a home that slept before there were records');
});

test('an empty call keeps a schedule, and adds nothing while a wake is overdue', () => {
  const daily = fellAsleep(undefined, T, T, { wakeAt: T + 24 * HOUR, everyMinutes: 1440, awakeMinutes: 60 }, undefined);
  const back = fellAsleep(daily, T + 24.5 * HOUR, T + 24.5 * HOUR, {}, { phase: 'stopping', hoursPerPaidHour: 12, wakeAt: T + 48 * HOUR });
  assert.deepEqual(back, { slept: 24 * HOUR - MIN, since: T + 24.5 * HOUR, wake: T + 48 * HOUR, every: 24 * HOUR, awake: HOUR });
  assert.equal(fellAsleep(daily, T + 2 * HOUR, T + 2 * HOUR, {}, undefined), daily, 'asleep already');
  const woken = stopCounting(daily, T + HOUR);
  assert.equal(fellAsleep(woken, T + 2 * HOUR, T + 2 * HOUR, {}, { phase: 'asleep', hoursPerPaidHour: 12, wakeAt: T + HOUR }), woken);
  assert.deepEqual(fellAsleep(woken, T + 9 * HOUR, T + 9 * HOUR, {}, { phase: 'stopping', hoursPerPaidHour: 12 }), { slept: HOUR, since: T + 9 * HOUR });
});

/**
 * An honest host by the host's own functions (src/sleep.ts), with a clock up to 55 s off, late wakes, failed ones and hours
 * when its process is down; a renter who sleeps and wakes it at random; calls that are refused, lost on the way there or on
 * the way back. At every minute the door's floor is no later than the host's true time, or the home could lapse unpaid.
 */
function honestRun(seed: number, minutes: number): { sleeps: number; wakes: number; most: number } {
  const below = seeded(seed);
  const skew = (below(111) - 55) * 1000;
  // Some renters call all the time, others leave a schedule to run.
  const calls = seed % 2 ? 400 : 3000;
  let host: Lease = { id: 'a'.repeat(32), offerId: 'o', job: { image: 'charter-home', args: {} }, state: 'running', createdAt: T, startedAt: T, paidIntervals: 3, paidThrough: T + skew + 3 * HOUR };
  const rec: PaidRecord & { sleeping?: SleepRecord } = { createdAt: T, ticksPaidToHost: 3, offer: { intervalSeconds: 3600 } };
  let downUntil = 0;
  let wakeTakes = 0;
  let sleeps = 0;
  let wakes = 0;
  let most = 0;
  for (let m = 1; m <= minutes; m++) {
    const now = T + m * MIN + below(MIN);
    const hostNow = now + skew;
    if (now >= downUntil && below(1000) === 0) downUntil = now + below(300) * MIN;
    const up = now >= downUntil;
    if (up) {
      host = windowEnded(host, hostNow);
      if (host.sleep?.phase === 'stopping') host = { ...host, sleep: { ...host.sleep, phase: 'asleep' } };
      if (wakeDue(host, hostNow) && --wakeTakes < 0) {
        host = wokeUp(host, hostNow);
        wakes++;
        wakeTakes = below(4) ? 0 : below(200);
      }
    }
    const left = awakeMsLeft(host, hostNow);
    if (left < 30 * MIN) {
      host = { ...host, paidIntervals: host.paidIntervals + 1, paidThrough: host.paidThrough! + HOUR * (asleep(host) ? 12 : 1) };
      rec.ticksPaidToHost++;
    }
    // Now and then an empty sleep call right before or after a wake is due, when it is not sure what the host will do.
    const near = host.sleep?.wakeAt !== undefined && Math.abs(host.sleep.wakeAt - hostNow) < 2 * MIN && below(3) === 0;
    const act = near ? 1 : below(calls);
    if (act < 4) {
      const before = rec.sleeping;
      const took = below(20) * 1000;
      const lost = !up ? 'there' : (['', '', '', '', '', 'there', 'back', 'refused'] as const)[below(8)]!;
      rec.sleeping = calling(before, now);
      if (act === 0) {
        if (lost !== 'there' && lost !== 'refused') {
          if (asleep(host)) host = reschedule(host, { wakeAt: hostNow });
          else { const { sleep: _s, ...rest } = host; host = rest; }
        }
        if (lost === '') rec.sleeping = stopCounting(before, now);
      } else {
        rec.slept = true;
        const every = 60 + below(600);
        const ask: SleepRequest = act === 1 ? {} : { wakeAt: now + MIN + below(3000) * MIN, ...(act === 2 ? {} : { everyMinutes: every, awakeMinutes: 5 + below(every - 5) }) };
        if (lost !== 'there' && lost !== 'refused') {
          const schedule = ask.wakeAt === undefined ? undefined : ask;
          host = !asleep(host) ? fallAsleep(host, hostNow, schedule) : schedule ? reschedule(host, schedule) : host;
        }
        if (lost === '') { rec.sleeping = fellAsleep(before, now, now + took, ask, host.sleep); sleeps++; }
      }
      if (lost === 'refused') rec.sleeping = before;
    }
    const at = now + 20_000;
    if (rec.slept && asleep(host) && below(10) === 0) rec.sleeping = readAsleep(rec.sleeping, at, host.sleep!);
    // Rounded to whole ms at each sleep and wake, and twelve times that asleep.
    const slack = 12 * (sleeps * 4 + m / 100 + 12);
    // A window that ended while the host was down is billed as ended on time once it is back.
    const truth = windowEnded(host, at + skew).paidThrough! - skew;
    const floor = shownLease({ ...host, paidThrough: 1 }, rec, at).paidThrough!;
    assert.ok(floor <= truth + slack, `seed ${seed}, minute ${m}: shown ${(floor - truth) / 1000} s past the host's true time; ${JSON.stringify({ rec, host, skew })}`);
    if (surelyAsleep(rec.sleeping, at)) assert.ok(asleep(host), `seed ${seed}, minute ${m}: said to be asleep, and is awake`);
    most = Math.max(most, floorOf(rec, at) - T - rec.ticksPaidToHost * HOUR);
  }
  return { sleeps, wakes, most };
}

test('an honest home is never shown more time than it has, whatever its sleep, its host\'s clock and the network do', () => {
  let sleeps = 0;
  let wakes = 0;
  let most = 0;
  for (let seed = 1; seed <= Number(process.env.CHARTER_SLEEP_SEEDS ?? 300); seed++) {
    const r = honestRun(seed, 6000);
    sleeps += r.sleeps;
    wakes += r.wakes;
    most = Math.max(most, r.most);
  }
  assert.ok(sleeps > 3000 && wakes > 1000 && most > 40 * HOUR, `the runs hardly slept: ${sleeps} sleeps, ${wakes} wakes, ${most / HOUR} h`);
});
