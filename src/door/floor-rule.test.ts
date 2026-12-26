import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import type { Lease } from '../types.js';
import { CoreShadow } from './core-shadow.js';
import type { SleepRecord } from './sleep-record.js';
import { floorAnswerText, floorFields, floorOf, floorQuestion, floorVerdict, shownLease, type FloorQuestion, type PaidRecord } from './floor-rule.js';
import { coreRunsHere, FAKE_CORE, nodeProgram, seeded } from './test-core.js';

const HOUR = 3_600_000;
const TOP = (1n << 64n) - 1n;
const OPENED = 1_800_000_000_000;
const NOW = OPENED + HOUR;
const rec = (ticks: number, slept?: true, sleeping?: SleepRecord): PaidRecord => ({ createdAt: OPENED, ticksPaidToHost: ticks, offer: { intervalSeconds: 3600 }, ...(slept ? { slept } : {}), ...(sleeping ? { sleeping } : {}) });
const lease = (over: Record<string, unknown> = {}): Lease => ({ id: 'a'.repeat(32), offerId: 'o', job: { image: 'charter-home', args: {} }, state: 'running', createdAt: OPENED, paidIntervals: 3, paidThrough: OPENED + 3 * HOUR + 40_000, ...over }) as Lease;

test('an honest host\'s lease is shown as it is', () => {
  assert.deepEqual(shownLease(lease(), rec(3), NOW), lease());
});

test('an early, missing or malformed paid time is shown as what the paid ticks bought at the least', () => {
  for (const paidThrough of [1, 0, -5, OPENED, OPENED + 3 * HOUR - 1, undefined, null, 'soon', NaN, Infinity, 1e300, 1.5]) {
    assert.equal(shownLease(lease({ paidThrough }), rec(3), NOW).paidThrough, OPENED + 3 * HOUR, String(paidThrough));
  }
});

test('a later paid time is the host\'s own: a home that slept has more than its ticks say', () => {
  const l = lease({ paidThrough: OPENED + 36 * HOUR, sleep: { phase: 'asleep', hoursPerPaidHour: 12 } });
  assert.deepEqual(shownLease(l, rec(3, true), NOW), l);
});

test('a lease the door has paid for is running: a host that says it still waits for its first tick would be paid at once', () => {
  for (const state of ['awaiting_first_tick', 'booting', 'whatever', undefined]) {
    const l = shownLease(lease({ state, paidThrough: undefined }), rec(1), NOW);
    assert.equal(l.state, 'running');
    assert.equal(l.paidThrough, OPENED + HOUR);
  }
});

test('a lease no tick was paid on, and one that is over, are shown as they are', () => {
  const waiting = lease({ state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined });
  assert.deepEqual(shownLease(waiting, rec(0), NOW), waiting);
  for (const state of ['done', 'closed']) assert.deepEqual(shownLease(lease({ state, paidThrough: 1 }), rec(3), NOW), lease({ state, paidThrough: 1 }));
});

test('a home nobody put to sleep through the door is not shown asleep: payers pay a sleeping home hours ahead', () => {
  const l = lease({ sleep: { phase: 'asleep', hoursPerPaidHour: 12 } });
  assert.equal('sleep' in shownLease(l, rec(3), NOW), false);
  assert.deepEqual(shownLease(l, rec(3, true), NOW).sleep, l.sleep);
});

const NONE: FloorQuestion = { opened: 0n, interval: 0n, ticks: 0n, slept: 0n, since: 0n, wake: 0n, every: 0n, awake: 0n, now: 0n, resting: 0n, said: 0n };
const H = 3_600_000n;
test('kind 13: the later of what the host says and what was paid for', () => {
  const q = (opened: bigint, interval: bigint, ticks: bigint, said: bigint): FloorQuestion => ({ ...NONE, opened, interval, ticks, said });
  assert.deepEqual(floorVerdict(q(1000n, H, 2n, 1n)), { show: 7_201_000n });
  assert.deepEqual(floorVerdict(q(1000n, H, 2n, 9_000_000n)), { show: 9_000_000n });
  assert.deepEqual(floorVerdict(q(TOP, 1n, 1n, 0n)), { no: 'too_big' });
  assert.deepEqual(floorVerdict(q(0n, TOP, 2n, 0n)), { no: 'too_big' });
  assert.equal(floorAnswerText({ show: 7n }), 'show 7');
  assert.equal(floorAnswerText({ no: 'too_big' }), 'no too_big');
  assert.deepEqual(floorFields({ opened: 1n, interval: 2n, ticks: 3n, slept: 4n, since: 5n, wake: 6n, every: 7n, awake: 8n, now: 9n, resting: 10n, said: 11n }), [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n, 11n]);
  assert.deepEqual(floorVerdict(q(1000n, H, 2n, TOP + 1n)), { no: 'too_big' });
  assert.deepEqual(floorVerdict({ ...NONE, opened: 1000n, interval: H, ticks: 3n, slept: -12n * H }), { no: 'too_big' });
  assert.deepEqual(floorVerdict({ ...NONE, opened: -TOP, interval: TOP, ticks: 2n }), { no: 'too_big' });
});

test('kind 13: twelve hours asleep use one paid hour, and what is left lasts twelve times as long while the home sleeps', () => {
  const q: FloorQuestion = { ...NONE, interval: H, ticks: 3n, slept: 12n * H };
  assert.deepEqual(floorVerdict(q), { show: 14n * H }, 'slept before, awake now');
  const sleeping = { ...q, slept: 0n, since: H, now: 13n * H };
  assert.deepEqual(floorVerdict(sleeping), { show: 14n * H }, 'twelve of the thirteen hours so far asleep');
  assert.deepEqual(floorVerdict({ ...sleeping, resting: 1n }), { show: 25n * H }, 'one paid hour left: twelve hours asleep');
  assert.deepEqual(floorVerdict({ ...sleeping, wake: 13n * H, now: 14n * H }), { show: 14n * H }, 'nothing counts after the wake');
  const daily = { ...sleeping, wake: 13n * H, every: 24n * H, awake: 12n * H };
  assert.deepEqual(floorVerdict({ ...daily, now: 25n * H }), { show: 14n * H }, 'nor in the awake part of a period');
  assert.deepEqual(floorVerdict({ ...daily, now: 37n * H }), { show: 25n * H }, 'and the rest of the period does');
  assert.deepEqual(floorVerdict({ ...daily, awake: 24n * H, now: 370n * H }), { show: 14n * H }, 'a schedule that never sleeps again');
  assert.deepEqual(floorVerdict({ ...NONE, slept: TOP }), { no: 'too_big' });
});

test('a home surely asleep is shown asleep, whatever its host says', () => {
  const r = rec(3, true, { slept: 0, since: OPENED, wake: OPENED + 11 * HOUR });
  const l = shownLease(lease({ paidThrough: 1 }), r, OPENED + 6 * HOUR);
  assert.deepEqual(l.sleep, { phase: 'asleep', wakeAt: OPENED + 11 * HOUR, hoursPerPaidHour: 12 });
  assert.equal(l.paidThrough, OPENED + 36 * HOUR);
  assert.equal(shownLease(lease({ paidThrough: 1 }), r, OPENED + 12 * HOUR).sleep, undefined, 'after its wake the host may say it is awake');
  assert.equal(shownLease(lease({ sleep: { phase: 'asleep', hoursPerPaidHour: 1 } }), rec(3, true), NOW).sleep!.hoursPerPaidHour, 12, 'the rate is not the host\'s word');
});

test('the question asked is about the very time that is shown', () => {
  for (const paidThrough of [1, undefined, OPENED + 9 * HOUR]) {
    const l = lease({ paidThrough });
    assert.deepEqual(floorVerdict(floorQuestion(l, rec(3), NOW)!), { show: BigInt(shownLease(l, rec(3), NOW).paidThrough!) });
  }
  assert.equal(floorQuestion(lease({ state: 'closed' }), rec(3), NOW), undefined);
  assert.equal(floorQuestion(lease(), rec(0), NOW), undefined);
  assert.equal(floorOf(rec(3), NOW), OPENED + 3 * HOUR);
});

const core = (o: Partial<ConstructorParameters<typeof CoreShadow>[0]>) => {
  const dir = mkdtempSync(join(tmpdir(), 'floor-core-'));
  const c = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), differsFile: join(dir, 'differs.json'), answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE), ...o });
  return { c, read: (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown> };
};
const Q = floorQuestion(lease({ paidThrough: 1 }), rec(3), NOW)!;
const SHOWN = { show: BigInt(OPENED + 3 * HOUR) };

test('kind 13 in charge: a yes to the time shown, and none to another', async () => {
  const { c, read } = core({ floor: 'on' });
  try {
    assert.equal(await c.floors!.decide('l', Q, SHOWN), true);
    assert.equal(await c.floors!.decide('l', Q, { show: SHOWN.show - 1n }), false);
    assert.equal(read('state.json').what, 'a paid time was not checked');
    assert.equal(read('state.json').blocked, 1);
  } finally {
    await c.stop();
  }
});

test('kind 13 in shadow: another answer is written for the ops check', async () => {
  const { c, read } = core({ floor: 'shadow' });
  try {
    c.floors!.ask('l', Q, SHOWN);
    await c.settled();
    assert.equal(c.counts.different, 0);
    c.floors!.ask('l', Q, { show: 5n });
    await c.settled();
    assert.match(String(read('differs.json').why), /^lease l: kind 13 \(floor\) says show \d+ where the door says show 5$/);
  } finally {
    await c.stop();
  }
});

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 13 as floorVerdict does', { skip: coreRunsHere() }, () => {
  const below = seeded(31);
  const any = (): bigint => [0n, 1n, TOP, TOP - 1n, TOP / 2n][below(24)] ?? (below(3) ? BigInt(below(2_000_000)) : (BigInt(below(1 << 30)) << 34n) | BigInt(below(1 << 30)));
  const seen = { host: 0, floor: 0, resting: 0, big: 0 };
  const HOURS = (n: number): bigint => BigInt(below(n * 60)) * 60_000n;
  const qs = Array.from({ length: 200_000 }, (): FloorQuestion => {
    // Two in three as a real lease has them, times near each other; else any numbers at all.
    const q: FloorQuestion = below(3)
      ? (() => {
          const opened = 1_800_000_000_000n + HOURS(100);
          const since = below(3) ? opened + HOURS(200) : 0n;
          const wake = since && below(3) ? since + HOURS(100) - (below(20) ? 0n : H) : 0n;
          const every = wake && below(3) ? HOURS(50) : 0n;
          return { opened, interval: H, ticks: BigInt(below(400)), slept: below(2) ? HOURS(500) : 0n, since, wake, every, awake: every ? HOURS(30) : 0n, now: opened + HOURS(900), resting: BigInt(below(2)), said: 0n };
        })()
      : { opened: any(), interval: any(), ticks: below(4) ? BigInt(below(1000)) : any(), slept: any(), since: any(), wake: any(), every: any(), awake: any(), now: any(), resting: BigInt(below(3)), said: 0n };
    const floor = floorVerdict(q);
    return { ...q, said: below(3) || !('show' in floor) || floor.show < 3n || floor.show > TOP - 3n ? any() : floor.show + BigInt(below(7) - 3) };
  });
  const got = ask(qs.map((q, i) => `13 ${i} ${floorFields(q).join(' ')}\n`).join('')).split('\n');
  qs.forEach((q, i) => {
    const want = floorVerdict(q);
    assert.equal(got[i], `13 ${i} ${floorAnswerText(want)}`, JSON.stringify(q, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
    seen['no' in want ? 'big' : want.show === q.said ? 'host' : q.resting ? 'resting' : 'floor']++;
  });
  assert.ok(Object.values(seen).every((n) => n > 5000), JSON.stringify(seen));
});

test('charter-core never answers a kind 13 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const bad = ['13 7', '13 7 1 2 3 4', '13 7 1 2 3 4 5 6 7 8 9 10', '13 7 1 2 3 4 5 6 7 8 9 10 11 12', '13 7 01 2 3 4 5 6 7 8 9 10 11', '13 7 1 2 3 4 5 6 7 8 9 10 -4', '13 7 1 2 3 4 5 6 7 8 9 10 18446744073709551616', '13 7 1 2 3 4 5 6 7 8 9 10 11 '];
  assert.equal(ask(bad.map((l) => `${l}\n`).join('')), '1 0 no unreadable\n'.repeat(bad.length));
});
