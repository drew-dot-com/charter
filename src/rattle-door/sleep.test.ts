import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { calling, countedWake, fellAsleep, onSchedule, readAsleep, recordedSleep, stopCounting, stretchAt, surelyAsleep, wakeIsDue, type SleepRecord } from '../door/sleep-record.js';
import { SLEEP_CALLS_PER_HOUR } from '../door/sleep-routes.js';
import { seeded } from '../door/test-core.js';
import { parseSleep, wokeUp } from '../sleep.js';
import type { Lease, SleepState } from '../types.js';
import { SLACK } from '../rattle-base/serve.js';
import { askJson } from './ask.js';
import { sameAnswers, type Sent } from './both.js';
import { HOUR, idOf, leaseIn, paid, asks, exact, isPaid, keysBetween, sendTo, withLeases as withAny, type Opened } from './hours.js';
import { inTime } from './in-time.js';
import { each, killedBefore, logged, nameOf, noStrace, writesIn, type Write } from './killed.js';
import { both, get, LEDGER_FILE, skip } from './made.js';
import { allowanceOf, ALLOWANCES, grantOf, GRANTS, homes, lines, tell } from './papers.js';
import { home, homeOf, offerId, rentOf } from './rents.js';
import type { Call, HostAnswer, Town } from './town.js';

/** Homes that are put to sleep and woken: the record of it (sleep_record.rt), and `POST /v1/leases/:id/sleep` and `/wake` (routes/sleep.rt) beside the door in TypeScript. */

const MINUTE = 60_000;
const DAY = 24 * HOUR;
const [WAKE_SLACK, SETTLE] = [60_000, 120_000];

// ---- The record

type Step = ['sleep', number, number, boolean, unknown, unknown, 'yes' | 'no' | 'lost'] | ['wake', number, number, 'yes' | 'no' | 'lost'] | ['read', number, unknown];
const orNull = (r: SleepRecord | undefined): unknown => r ?? null;

/** What the other door makes of the same steps, as `z` of ask.rt says it. */
function historyOf(steps: Step[]): unknown[] {
  let r: SleepRecord | undefined;
  return steps.map((step) => {
    const before = r;
    let out: SleepRecord | undefined;
    const now = step[0] === 'read' ? step[1] : step[2];
    const said = (step[0] === 'sleep' ? step[5] : step[0] === 'read' ? step[2] : null) as Partial<SleepState> | null;
    if (step[0] === 'read') r = readAsleep(r, now, said ?? {});
    else {
      const [, sent] = step;
      const how = step.at(-1);
      const ask = step[0] === 'sleep' ? parseSleep(step[4], sent) : {};
      if (ask) {
        out = calling(before, sent);
        if (how === 'lost') r = out;
        else if (how === 'yes') r = step[0] === 'wake' ? stopCounting(before, sent) : fellAsleep(before ?? (step[3] ? undefined : { slept: 0, unsure: sent }), sent, now, ask, said);
      }
    }
    return [orNull(out), orNull(r), String(r ? stretchAt(r, now) : 0), /* and the rule of the paid time counts as much */ true, surelyAsleep(r, now), onSchedule(r), wakeIsDue(said, now), r ? recordedSleep(r, now) : {}];
  });
}

test('the record of a home\'s sleep is that of the other door, for 100,000 histories of calls, lost answers and clocks', { skip, timeout: 900_000 }, async (t) => {
  const below = seeded(1111);
  const pick = <T>(all: readonly T[]): T => all[below(all.length)]!;
  const edge = (): number => pick([-1, 0, 1]);
  let r: SleepRecord | undefined;
  /** A time near one on which something turns, or some time later. */
  const later = (now: number): number => {
    const near: number[] = [now + pick([0, 1, MINUTE, SETTLE, HOUR]) + (below(2) ? edge() : 0), now + below(3 * HOUR), now + below(40 * DAY)];
    const wake = r && countedWake(r);
    if (r?.unsure !== undefined) near.push(r.unsure + SETTLE + edge(), r.unsure + SETTLE + edge());
    if (r?.wake !== undefined && wake !== undefined) {
      near.push(wake + edge(), r.wake + edge(), r.wake + WAKE_SLACK + edge());
      if (r.every && r.awake) for (const at of [wake, r.wake]) near.push(at + below(5) * r.every + edge(), at + below(5) * r.every + r.awake + edge());
    }
    // A clock may be set back a little.
    // Not beyond the year 30,000 or so.
    return below(50) === 0 ? now - below(5000) : Math.max(now, pick(near.filter((at) => at < 1e15)));
  };
  const schedule = (now: number): unknown => pick<() => unknown>([
    () => ({}), () => ({}), () => ({ wakeAt: now + MINUTE + edge() }), () => ({ wakeAt: now + 366 * DAY + edge() }), () => ({ wakeAt: now + below(30 * DAY) }), () => ({ wakeAt: now + below(30 * DAY), everyMinutes: 60 + below(3000), awakeMinutes: 5 + below(70) }),
    () => ({ wakeAt: now + 2 * HOUR, everyMinutes: pick([59, 60, 61, 1440, 44_640, 44_641]), awakeMinutes: pick([4, 5, 58, 59, 60, 1439, 44_639]) }),
    () => ({ wakeAt: now + HOUR, everyMinutes: 60 }), () => ({ wakeAt: now + HOUR, awakeMinutes: 5 }), () => ({ everyMinutes: 60, awakeMinutes: 5 }), () => ({ wakeAt: String(now + HOUR) }), () => ({ wakeAt: null }), () => ({ wakeAt: now + HOUR + 0.5 }), () => ({ wakeAt: now + HOUR, every: 1 }), () => null, () => [], () => 'x',
  ])();
  const says = (now: number): unknown => pick<() => unknown>([
    () => ({}), () => ({}), () => ({ wakeAt: now + WAKE_SLACK + edge() }), () => ({ wakeAt: now + edge() }), () => ({ wakeAt: now + below(30 * DAY) }), () => ({ wakeAt: now + below(30 * DAY), everyMinutes: 1 + below(3000), awakeMinutes: 1 + below(3000) }),
    () => ({ wakeAt: now + HOUR, everyMinutes: 60, awakeMinutes: pick([59, 60, 61]) }), () => ({ wakeAt: now + HOUR, everyMinutes: 100_000_000_000, awakeMinutes: 5 }), () => ({ wakeAt: now + HOUR, everyMinutes: 0, awakeMinutes: 5 }), () => ({ wakeAt: now + HOUR, everyMinutes: 60.5, awakeMinutes: 5 }),
    () => ({ wakeAt: 0 }), () => ({ wakeAt: -5 }), () => ({ wakeAt: 'soon' }), () => ({ wakeAt: null }), () => ({ everyMinutes: 60, awakeMinutes: 5 }),
  ])();
  const how = (): 'yes' | 'no' | 'lost' => pick(['yes', 'yes', 'yes', 'no', 'lost'] as const);
  const seen = { yes: 0, unsure: 0, due: 0, repeats: 0, over: 0, refused: 0 };
  for (let batch = 0; batch < 200; batch++) {
    const all: Step[][] = [];
    const wanted: unknown[][] = [];
    for (let i = 0; i < 500; i++) {
      r = undefined;
      let now = 1_790_000_000_000 + below(DAY);
      const steps: Step[] = [];
      for (let k = 2 + below(7); k > 0; k--) {
        now = later(now);
        const sent = now;
        const kind = pick(['sleep', 'sleep', 'wake', 'read', 'read'] as const);
        if (kind !== 'read') now += pick([0, 1, 300, 29_000]);
        steps.push(kind === 'sleep' ? ['sleep', sent, now, below(2) === 1, schedule(sent), pick([says(now), says(now), null]), how()] : kind === 'wake' ? ['wake', sent, now, how()] : ['read', now, says(now)]);
        r = (historyOf(steps).at(-1) as [unknown, SleepRecord | null])[1] ?? undefined;
      }
      all.push(steps);
      const history = JSON.parse(JSON.stringify(historyOf(steps))) as unknown[];
      wanted.push(history);
      for (const [n, [out, record, , , , , due]] of (history as [SleepRecord | null, SleepRecord | null, string, boolean, boolean, boolean, boolean][]).entries()) {
        if (record?.since !== undefined) seen.yes++;
        if (record?.unsure !== undefined) seen.unsure++;
        if (due) seen.due++;
        if (record?.every !== undefined && record.awake! >= record.every) seen.over++;
        else if (record?.every !== undefined) seen.repeats++;
        if (steps[n]![0] === 'sleep' && out === null) seen.refused++;
      }
    }
    const got = await askJson('z', all) as unknown[][];
    assert.ok(Array.isArray(got), JSON.stringify(got));
    for (const [i, history] of wanted.entries()) for (const [n, it] of history.entries()) assert.deepEqual(got[i]![n], it, `step ${n} of ${JSON.stringify(all[i])}`);
  }
  t.diagnostic(JSON.stringify(seen));
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 10_000, `${what}: ${n}`);
});

// ---- The routes

const sleeps = (n: number, body: unknown = {}): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/sleep`, body });
const wakes = (n: number, body: unknown = {}): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/wake`, body });
const reads = (n: number): Sent => get(`/v1/leases/${idOf(n)}`);
const isSleep = ({ method, path }: Call): boolean => method === 'POST' && path.endsWith('/sleep');
const isWake = ({ method, path }: Call): boolean => method === 'POST' && path.endsWith('/wake');
const of = (n: number) => (call: Call): boolean => call.path.includes(idOf(n));
const callsOf = (it: Town, door: number, is: (call: Call) => boolean): number => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && is(call)).length;
/** The record of a home as the file of a door has it. */
const recordIn = (it: Town, n: number, door = 1): SleepRecord | undefined => leaseIn(it, n, door).sleeping;
/** A host puts only a home to sleep that has started. */
const started = (leases: Opened[]): Opened[] => leases.map((it) => (it.ticks ? { ...it, host: { startedAt: Date.now() - 1000, ...it.host } } : it));
const withLeases = (leases: Opened[], o: Parameters<typeof withAny>[1] = {}): Promise<Town> => withAny(started(leases), o);
/** A sleeping home at its host: until then, and with this schedule. */
const resting = (more: Partial<SleepState> = {}, ticks = 3): Partial<Lease> => ({ paidThrough: Date.now() + ticks * 12 * HOUR, sleep: { phase: 'asleep', hoursPerPaidHour: 12, ...more } });
const refusal = (status: number, body: unknown): HostAnswer => ({ status, body });

test('a home is put to sleep and woken: the host\'s lease comes back, a read shows it at once, an hour paid asleep is one tick and one payment, and no call pays anything', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 3 }, { ticks: 3 }, { ticks: 1 }]);
  const wakeAt = Date.now() + 6 * HOUR;
  await sameAnswers(it, [
    sleeps(0, { wakeAt }), reads(0), wakes(0), reads(0),
    // Two places for homes that sleep, and the third is told.
    sleeps(1, { wakeAt, everyMinutes: 1440, awakeMinutes: 30 }), reads(1), sleeps(2), reads(2), paid(1, 3), reads(1), sleeps(1, { wakeAt: wakeAt + HOUR }), sleeps(1), reads(1),
  ]);
  assert.deepEqual([callsOf(it, 1, isSleep), callsOf(it, 1, isWake), callsOf(it, 1, isPaid)], [5, 1, 1]);
  assert.equal(recordIn(it, 1)!.wake, wakeAt + HOUR);
  // Whoever has the id of a lease has its home, so no log has one.
  const said = `${it.doors[1]!.said!()}${readFileSync(join(it.doors[1]!.dataDir, 'requests.jsonl'), 'utf8')}`;
  assert.ok(said.includes('/sleep'), 'the log has the call');
  for (const n of [0, 1, 2]) assert.ok(!said.includes(idOf(n)));
});

test('without its setting there is no sleep: no routes, and no offer or document that names it', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 1 }], { settings: { CHARTER_DOOR_SLEEP: '' } });
  await sameAnswers(it, [sleeps(0), wakes(0), get(`/v1/leases/${idOf(0)}/sleep`), sleeps(0, 'x'), { method: 'POST', path: '/v1/leases/%zz/sleep', body: {} }, get('/v1/offers'), reads(0), get('/openapi.json')]);
  assert.equal((await tell(it, 1, sleeps(0))).status, 404);
  assert.equal(callsOf(it, 1, isSleep), 0);
});

test('what this door refuses: a bad body, an unknown lease, a grant, a host with another rate, and the 13th call of an hour', { skip, timeout: 600_000 }, async () => {
  const old = { ticks: 1 };
  const it = await both({ files: (it) => {
    const files = homes(it, started(Array.from({ length: 9 }, () => old)), {
      [GRANTS]: lines([grantOf(1, { state: 'active' }), grantOf(2, { state: 'approved_waiting' }), grantOf(20, { state: 'active', leaseId: idOf(3) })]),
      [ALLOWANCES]: lines([allowanceOf(4, { state: 'approved' }), allowanceOf(5, { state: 'active' }), allowanceOf(6, { state: 'short' })]),
    });
    const ledger = files[LEDGER_FILE] as any[];
    ledger[7].offer.home.sleep.hoursPerPaidHour = 6;
    delete ledger[8].offer.home.sleep;
    return files;
  } });
  const t = Date.now();
  const far = { wakeAt: t + 40 * HOUR };
  await sameAnswers(it, [
    { method: 'POST', path: `/v1/leases/${'f'.repeat(32)}/sleep`, body: {} }, { method: 'POST', path: '/v1/leases/x/wake', body: {} }, { method: 'POST', path: '/v1/leases/%zz/sleep', body: {} }, get(`/v1/leases/${idOf(0)}/sleep`), { ...sleeps(0), method: 'PUT' },
    // Too few hours are paid for it, unless an allowance goes on paying. One that is short may not.
    sleeps(1), sleeps(1, far), sleeps(3), sleeps(2, far), sleeps(4, far), sleeps(5, far), sleeps(6, far), wakes(1), wakes(3),
    sleeps(7), wakes(7), wakes(4), sleeps(8),
  ]);
  assert.deepEqual(it.hosts[0]!.calls.filter((call) => call.door === 1 && isSleep(call)).map(({ body }) => JSON.parse(body).allowShort), [undefined, true, true, undefined, undefined]);
  // Refused bodies count too, but for what is neither an object nor a list, and so do calls of both kinds.
  await sameAnswers(it, [
    ...['7', '[]', 'null', '"x"', '{"wakeAt":null}', { wakeAt: t }, { wakeAt: t + 50_000 }, { ...far, allowShort: true }, { ...far, everyMinutes: 59, awakeMinutes: 5 }, { everyMinutes: 60, awakeMinutes: 5 }].map((body) => sleeps(0, body)), wakes(0, { any: 1 }), sleeps(0), wakes(0), wakes(0), wakes(0), wakes(0), sleeps(0, '7'), sleeps(0, {}), sleeps(0, { wakeAt: t }),
  ]);
  assert.equal((await tell(it, 1, wakes(0))).status, 429);
  assert.equal(SLEEP_CALLS_PER_HOUR, 12);
});

test('each schedule that the other door takes is kept, up to its largest numbers', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 1 }]);
  const t = Date.now();
  const yes = (sleep: unknown): void => it.hosts[0]!.next(refusal(200, { lease: { id: idOf(0), state: 'running', paidThrough: t + 9000 * HOUR, sleep } }), isSleep);
  const largest = { wakeAt: t + 366 * DAY - 30_000, everyMinutes: 44_640, awakeMinutes: 44_639 };
  yes({ phase: 'stopping', hoursPerPaidHour: 12, ...largest });
  yes({ phase: 'stopping', hoursPerPaidHour: 12 });
  await sameAnswers(it, [sleeps(0, largest), sleeps(0, JSON.stringify({ ...largest, awakeMinutes: 0 }).replace('"awakeMinutes":0', '"awakeMinutes":5.0e0'))]);
  assert.deepEqual([recordIn(it, 0)!.every, recordIn(it, 0)!.awake], [44_640 * MINUTE, 5 * MINUTE]);
});

test('what a host may say to a sleep and a wake: a refusal is passed on and puts the record back, and after anything else that is no yes the record stays unsure', { skip, timeout: 900_000 }, async () => {
  const lease = (n: number, more: object = {}): object => ({ id: idOf(n), state: 'running', paidThrough: Date.now() + 9 * HOUR, ...more });
  const answers: Array<(n: number) => HostAnswer> = [
    () => refusal(404, { error: 'not_found' }), () => refusal(409, { error: 'sleep_off' }), () => refusal(403, { error: 'sleep_off' }), () => refusal(404, { error: 'waking' }),
    ...['not_a_home', 'not_running', 'waking', 'sleep_full', 'not_enough_paid'].map((error) => () => refusal(409, { error })),
    ...[2, 0, -3, '2', 1.5, null, 2 ** 53, 2 ** 53 - 1].map((ticksNeeded) => () => refusal(409, { error: 'not_enough_paid', ticksNeeded, more: 1 })), () => ({ status: 409, raw: '{"error":"sleep_full","ticksNeeded":1e2}' }),
    () => refusal(409, { error: '<b>odd</b>' }), () => refusal(409, { error: 'busy' }), () => refusal(400, { error: 'waking' }), () => refusal(500, { error: 'waking' }), () => refusal(503, null), () => ({ status: 409, raw: '<html>' }), () => refusal(302, {}),
    // Yes, and not for this lease.
    () => refusal(200, { lease: { id: 'b'.repeat(32), state: 'closed' } }), (n) => refusal(200, { lease: { id: idOf(n) } }), (n) => refusal(200, { lease: { id: idOf(n), state: 7 } }), () => refusal(200, { lease: null }), () => refusal(200, {}), () => refusal(200, null), () => ({ status: 200, raw: 'yes' }), () => refusal(200, []),
    () => 'leave', () => 'lost',
    // Yes, with a sleep that is none, or with more than is known.
    (n) => refusal(200, { lease: lease(n, { sleep: null }) }), (n) => refusal(200, { lease: lease(n, { sleep: 'x', state: 'closed' }) }), (n) => refusal(201, { lease: lease(n, { sleep: { phase: 'asleep', wakeAt: -1 }, more: { a: [1] }, access: { ssh: { host: '<b>', port: 1, user: 'x' } } }) }),
  ];
  const now = Date.now();
  // Of each kind of record: none, one that never slept before, one that counts, and one that is unsure.
  const kinds: Array<Opened['more']> = [{}, { slept: true }, { slept: true, sleeping: { slept: 5 * HOUR, since: now - 3 * HOUR, wake: now + 3 * HOUR } }, { slept: true, sleeping: { slept: 1000, unsure: now - HOUR } }] as never;
  const it = await withLeases(answers.map((_, n) => ({ ticks: 2, more: kinds[n % kinds.length] })));
  for (const [path, is] of [[sleeps, isSleep], [wakes, isWake], [sleeps, isSleep]] as const) for (const [n, answer] of answers.entries()) {
    it.hosts[0]!.next(answer(n), is);
    await sameAnswers(it, [path(n)], [], { quietMs: 0 });
  }
  const unsure = answers.map((_, n) => recordIn(it, n)?.unsure !== undefined);
  assert.ok(unsure.includes(true) && unsure.includes(false));
  await sameAnswers(it, answers.map((_, n) => reads(n)));
});

test('a refusal takes the mark back from a home that never slept, and leaves it on one that did', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 1 }]);
  const far = { wakeAt: Date.now() + 300 * HOUR };
  await sameAnswers(it, [sleeps(0, far)]);
  assert.deepEqual([leaseIn(it, 0).slept, recordIn(it, 0)], [undefined, undefined]);
  await sameAnswers(it, [sleeps(0)]);
  const kept = recordIn(it, 0);
  await sameAnswers(it, [sleeps(0, far), wakes(0)]);
  assert.equal(leaseIn(it, 0).slept, true);
  assert.ok(kept!.since !== undefined && recordIn(it, 0)!.since === undefined);
});

/** Homes with a record of each kind at each place near its next wake, and what their host says of them. */
function recorded(): Opened[] {
  const now = Date.now();
  // Not nearer to an edge than a test may be late.
  const schedule = [{}, { every: 24 * HOUR, awake: 30 * MINUTE }, { every: HOUR, awake: 2 * HOUR }];
  const records: SleepRecord[] = [
    ...[3 * HOUR, 30_000, -30_000, -5 * HOUR, -30 * HOUR].flatMap((left) => schedule.map((more) => ({ slept: 1000, since: now - 40 * HOUR, wake: now + left, ...more }))),
    { slept: 7, since: now - HOUR }, { slept: 7 }, { slept: 7, unsure: now - 30_000 }, { slept: 7, unsure: now - SETTLE - 30_000 },
  ];
  const says: Partial<SleepState>[] = [{}, { wakeAt: now + 30_000 }, { wakeAt: now + 5 * HOUR }, { wakeAt: now + 5 * HOUR, everyMinutes: 1440, awakeMinutes: 60 }];
  return [undefined, ...records].flatMap((sleeping, n) => [says[n % 4]!, says[(n + 1) % 4]!].map((said) => ({ ticks: 3, more: { slept: true, ...(sleeping ? { sleeping } : {}) }, host: resting(said) }))) as Opened[];
}

test('an empty call keeps the schedule that a home has, by the door\'s own record or the host\'s word, and one that is about to wake is told so', { skip, timeout: 900_000 }, async () => {
  const leases = recorded();
  const it = await withLeases(leases);
  await sameAnswers(it, leases.flatMap((_, n) => [sleeps(n), reads(n)]), [], { quietMs: 0 });
  const records = leases.map((_, n) => recordIn(it, n)!);
  assert.ok(records.some(({ every }) => every !== undefined) && records.some(({ unsure }) => unsure !== undefined) && records.some(({ since, wake }) => since !== undefined && wake === undefined));
  await sameAnswers(it, leases.flatMap((_, n) => [wakes(n), sleeps(n)]), [], { quietMs: 0 });
});

test('a host that answers an empty call with a wake that is due leaves nobody thinking that the home sleeps', { skip, timeout: 300_000 }, async () => {
  const now = Date.now();
  const it = await withLeases([{ ticks: 3, more: { slept: true, sleeping: { slept: 9 } } as never }, { ticks: 3, more: { slept: true, sleeping: { slept: 9, since: now - HOUR } } as never }, { ticks: 3 }]);
  const due = (n: number): void => it.hosts[0]!.next(refusal(200, { lease: { id: idOf(n), state: 'running', paidThrough: now + 30 * HOUR, sleep: { phase: 'asleep', hoursPerPaidHour: 12, wakeAt: Date.now() } } }), isSleep);
  for (const n of [0, 1, 2]) {
    due(n);
    await sameAnswers(it, [sleeps(n)]);
  }
  assert.deepEqual([recordIn(it, 0), recordIn(it, 1)!.since, recordIn(it, 2)!.since !== undefined], [{ slept: 9 }, now - HOUR, true]);
  due(0);
  assert.deepEqual(JSON.parse((await tell(it, 1, sleeps(0))).body), { error: 'waking' });
});

test('a sleep whose answer is lost counts nothing, until a read two minutes on in which the host says that the home is asleep', { skip, timeout: 300_000 }, async () => {
  const now = Date.now();
  const unsure = (ago: number): Opened => ({ ticks: 3, more: { slept: true, sleeping: { slept: 0, unsure: now - ago } } as never, host: resting() });
  const it = await withLeases([{ k: 1, ticks: 3 }, unsure(MINUTE), unsure(SETTLE + 1000)], { hosts: 2 });
  it.hosts[1]!.next('lost', isSleep);
  await sameAnswers(it, [sleeps(0), reads(0), reads(1), reads(2)]);
  const records = [0, 1, 2].map((n) => recordIn(it, n)!);
  assert.ok(records[0]!.unsure !== undefined && records[0]!.since === undefined && records[1]!.since === undefined && records[2]!.since !== undefined);
  assert.equal(it.hosts[1]!.leases[1]!.get(idOf(0))!.sleep!.hoursPerPaidHour, 12, 'the host did it');
});

test('a home whose lease slept and then ran out can be rented again, whatever paid time the door last saw, and one that sleeps can\'t', { skip, timeout: 300_000 }, async () => {
  const it = await both({ files: (it) => homes(it, started([{ ticks: 1, more: { slept: true, paidThrough: Date.now() + 24 * HOUR } as never, host: { state: 'closed', closedReason: 'missed_tick' } }, { ticks: 2 }])) });
  await sameAnswers(it, [sleeps(1), rentOf({ offerId: offerId(it), ...home(0) }, { pays: 'exact' }), rentOf({ offerId: offerId(it), ...home(1) }), reads(1)]);
  assert.equal(leaseIn(it, 1).homeId, homeOf(1));
});

test('however often a sleeping home is read, it costs none of its reads, and the read after its wake shows the time awake', { skip, timeout: 300_000 }, async () => {
  // Its wake is due, so from here on the host's word for it is enough.
  const wake = Date.now() - 10_000;
  const it = await withLeases([{ ticks: 3, more: { slept: true, sleeping: { slept: 0, since: wake - 3 * HOUR, wake } } as never, host: resting({ wakeAt: wake }) }]);
  await sameAnswers(it, [...Array.from({ length: 60 }, () => reads(0))], [], { quietMs: 0 });
  assert.ok(leaseIn(it, 0).hostReads <= 1, String(leaseIn(it, 0).hostReads));
  // A moment later it is awake at its host, where it has what is left of its hours.
  const now = Date.now();
  for (const store of it.hosts[0]!.leases) store.put(wokeUp(store.get(idOf(0))!, now));
  await sameAnswers(it, [reads(0)]);
  const { lease } = JSON.parse((await tell(it, 1, reads(0))).body);
  // Three hours were paid, and of the three asleep one twelfth each was used. While it slept, 36 hours were shown.
  const left = (lease.paidThrough - now) / HOUR;
  assert.ok(lease.sleep === undefined && left > 5.5 && left < 5.8, `${left} hours, ${JSON.stringify(lease.sleep)}`);
});

// ---- Two at once

test('the newest call of a lease wins: a wake that overtakes a slow sleep, a sleep that overtakes a slow wake, and one that is refused meanwhile', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases(Array.from({ length: 4 }, (_, n) => ({ k: n, ticks: 3 })), { hosts: 4 });
  for (const n of [0, 1, 2, 3]) it.hosts[n]!.next('slow', (call) => of(n)(call) && (n === 1 ? isWake(call) : isSleep(call)));
  it.hosts[2]!.next(refusal(409, { error: 'sleep_full' }), (call) => of(2)(call) && isWake(call));
  it.hosts[3]!.next('leave', (call) => of(3)(call) && isWake(call));
  const got = await Promise.all(it.doors.map(async (_, door) => await Promise.all([0, 1, 2, 3].map(async (n) => {
    const slow = tell(it, door, n === 1 ? wakes(n) : sleeps(n));
    await sleep(600);
    // A read of the lease in between changes no record.
    const [read, fast] = [await tell(it, door, reads(n)), await tell(it, door, n === 1 ? sleeps(n) : wakes(n))];
    return [read.status, fast.status, (await slow).status];
  }))));
  assert.deepEqual(got[1], got[0]);
  assert.deepEqual(got[1], [[200, 200, 200], [200, 200, 200], [200, 409, 200], [200, 502, 200]]);
  for (const door of [0, 1]) {
    const [woken, asleep, refused, lost] = [0, 1, 2, 3].map((n) => recordIn(it, n, door)!);
    assert.deepEqual(woken, { slept: 0 });
    assert.ok(asleep!.since !== undefined && asleep!.unsure === undefined);
    // The older call was out when these began, so nobody knows.
    for (const r of [refused, lost]) assert.ok(r!.unsure !== undefined && r!.since === undefined);
  }
});

test('three sleeps of a home at once, and a wake that overtakes them all: whichever of them the host answers last, the record is that of the wake', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([0, 1].map((k) => ({ k, ticks: 3 })), { hosts: 2, doors: ['rattle'] });
  const yes = (n: number, afterMs: number, sleep?: object): HostAnswer => ({ status: 200, afterMs, raw: JSON.stringify({ lease: { id: idOf(n), state: 'running', paidThrough: Date.now() + 30 * HOUR, ...(sleep ? { sleep } : {}) } }) });
  await Promise.all([0, 1].map(async (n) => {
    for (let i = 0; i < 3; i++) it.hosts[n]!.next(yes(n, 1500 + ((i * 2) % 3) * 100, { phase: 'asleep', hoursPerPaidHour: 12 }), isSleep);
    it.hosts[n]!.next(yes(n, 0), isWake);
    const out = Array.from({ length: 3 }, async () => (await tell(it, 0, sleeps(n))).status);
    await sleep(700);
    assert.equal((await tell(it, 0, wakes(n))).status, 200);
    assert.deepEqual(recordIn(it, n, 0), { slept: 0 });
    assert.deepEqual(await Promise.all(out), Array.from({ length: 3 }, () => 200));
    assert.deepEqual(recordIn(it, n, 0), { slept: 0 }, 'an older answer changes nothing');
  }));
});

test('an hour that is paid while a home is put to sleep: the ledger has the hour and the sleep', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 3 }, { ticks: 3 }]);
  // The first sleep falls into a slow hour, and the second hour into a slow sleep.
  it.hosts[0]!.next('slow', (call) => of(0)(call) && isPaid(call));
  it.hosts[0]!.next('slow', (call) => of(1)(call) && isSleep(call));
  const payments = [await exact(await asks(it, 0, 3)), await exact(await asks(it, 1, 3))];
  await Promise.all([0, 1].map(async (door) => {
    const [hour, night] = [sendTo(it, door, 0, 3, payments[0]), tell(it, door, sleeps(1))];
    await sleep(700);
    assert.equal((await tell(it, door, sleeps(0))).status, 200);
    assert.equal((await sendTo(it, door, 1, 3, payments[1])).status, 200);
    assert.deepEqual([(await hour).status, (await night).status], [200, 200]);
  }));
  for (const door of [0, 1]) for (const n of [0, 1]) {
    const lease = leaseIn(it, n, door);
    assert.deepEqual([lease.ticksPaidToHost, lease.ticksPaidByRenter, lease.slept, lease.sleeping!.since !== undefined], [4, 4, true, true], `door ${door}, lease ${n}`);
  }
});

test('a host that says nothing to a sleep takes 4 places, and all such hosts 16: the next gets 503 at once and nothing is changed, and who reads a lease or puts another home to sleep is answered', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases(Array.from({ length: 42 }, (_, n) => ({ k: Math.min(4, Math.floor(n / 10)), ticks: 3 })), { hosts: 5, doors: ['rattle'] });
  for (const k of [0, 1, 2, 3]) for (let i = 0; i < 40; i++) it.hosts[k]!.next('hang', (call) => isSleep(call) || isWake(call));
  const began = Date.now();
  const out: Array<{ n: number; status: number; ms: number; took: number }> = [];
  const send = (from: number, to: number): Array<Promise<void>> => Array.from({ length: to - from }, async (_, i) => { const [n, sent] = [from + i, Date.now()]; const { status } = await tell(it, 0, n % 2 ? wakes(n) : sleeps(n)); out.push({ n, status, ms: Date.now() - began, took: Date.now() - sent }); });
  const first = send(0, 10);
  await sleep(1500);
  await inTime(() => assert.deepEqual([out.length, out.every(({ status }) => status === 503)], [6, true]));
  assert.equal((await tell(it, 0, sleeps(40))).status, 200, 'another host still has room');
  const second = send(10, 40);
  await sleep(1500);
  await inTime(() => assert.deepEqual([out.length, out.every(({ status }) => status === 503)], [24, true]));
  // At once, and not after a while in a queue.
  assert.ok(out.every(({ took }) => took < SLACK), JSON.stringify(out));
  // One that was not asked for has no mark.
  for (const { n } of out) assert.deepEqual([leaseIn(it, n, 0).slept, recordIn(it, n, 0)], [undefined, undefined]);
  assert.equal((await tell(it, 0, sleeps(41))).status, 503);
  const at = Date.now();
  for (let n = 0; n < 40; n++) assert.equal((await tell(it, 0, reads(n))).status, 200);
  assert.ok(Date.now() - at < 5000);
  // The host has 30 seconds. Then the places are free again.
  await Promise.all([...first, ...second]);
  assert.ok(out.slice(24).every(({ status, ms }) => status === 502 && ms > 25_000 && ms < 45_000), JSON.stringify(out.slice(24)));
  for (const host of it.hosts) host.dropped();
  assert.equal((await tell(it, 0, wakes(41))).status, 200);
});

// ---- When the disk or the key program is away

test('a sleep or a wake that can\'t be written down is not asked for, one whose answer can\'t be stays unsure, and once there is room all goes on', { skip, timeout: 300_000 }, async (t) => {
  const now = Date.now();
  const counting = { ticks: 3, more: { slept: true, sleeping: { slept: 0, since: now - HOUR } } as never, host: resting() };
  const it = await withLeases([{ k: 1, ticks: 3 }, counting, counting], { hosts: 2 });
  const lock = (mode: number): void => { for (const { dataDir } of it.doors) chmodSync(dataDir, mode); };
  t.after(() => lock(0o700));
  lock(0o500);
  const refused = await Promise.all([0, 1].flatMap((door) => [sleeps(0), wakes(1)].map(async (sent) => { const { status, body } = await tell(it, door, sent); return [status, body]; })));
  assert.deepEqual(refused, Array.from({ length: 4 }, () => [502, '{"error":"host_unreachable"}']));
  assert.deepEqual([0, 1].map((door) => callsOf(it, door, (call) => isSleep(call) || isWake(call))), [0, 0]);
  lock(0o700);
  assert.deepEqual([recordIn(it, 0), recordIn(it, 1)!.since], [undefined, now - HOUR]);
  // The host says yes, and there is no room for that.
  it.hosts[0]!.next('slow', isSleep);
  const out = [0, 1].map((door) => tell(it, door, sleeps(2)));
  await sleep(800);
  lock(0o500);
  assert.deepEqual((await Promise.all(out)).map(({ status }) => status), [502, 502]);
  lock(0o700);
  assert.ok(recordIn(it, 2)!.unsure !== undefined && recordIn(it, 2)!.since === undefined);
  assert.deepEqual([(await tell(it, 1, sleeps(0))).status, (await tell(it, 1, wakes(1))).status, (await tell(it, 1, sleeps(2))).status], [200, 200, 200]);
  assert.ok(recordIn(it, 0)!.since !== undefined && recordIn(it, 1)!.slept >= HOUR && recordIn(it, 2)!.since !== undefined);
});

test('without its key program the door asks no host, and says what the other says of a host that it can\'t reach; and an hour of a home that sleeps is 503 retry_later, with nothing booked, and is paid after', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([{ ticks: 3 }, { ticks: 3 }, { ticks: 3, more: { slept: true, sleeping: { slept: 0, since: Date.now() - HOUR } } as never, host: resting() }], { doors: ['rattle'] });
  const payment = await exact(await asks(it, 2, 3));
  const keys = await keysBetween(t, it, 0);
  keys.how = () => 'leave';
  for (const sent of [sleeps(0), wakes(1)]) {
    const { status, body } = await tell(it, 0, sent);
    assert.deepEqual([status, body], [502, '{"error":"host_unreachable"}']);
  }
  assert.equal(callsOf(it, 0, (call) => isSleep(call) || isWake(call)), 0);
  assert.ok(recordIn(it, 0, 0)!.unsure !== undefined);
  const before = leaseIn(it, 2, 0);
  const hour = await sendTo(it, 0, 2, 3, payment);
  assert.deepEqual([hour.status, hour.body.error, leaseIn(it, 2, 0), callsOf(it, 0, isPaid)], [503, 'retry_later', before, 0]);
  keys.how = () => 'pass';
  assert.equal((await tell(it, 0, sleeps(0))).status, 200);
  assert.ok(recordIn(it, 0, 0)!.since !== undefined);
  assert.equal((await sendTo(it, 0, 2, 3, payment)).status, 200);
  assert.deepEqual([leaseIn(it, 2, 0).ticksPaidByRenter, leaseIn(it, 2, 0).sleeping], [4, before.sleeping]);
});

// ---- A kill

test('a door that is killed at each step of a sleep and of a wake, and started again as either door: no sleep is counted that the host may not have given, and no hour is lost', { skip: noStrace, timeout: 1_100_000 }, async (t) => {
  type Kind = 'sleep' | 'wake';
  const make = async (kind: Kind): Promise<Town> => {
    const now = Date.now();
    return await withLeases([kind === 'sleep' ? { ticks: 3 } : { ticks: 3, more: { slept: true, sleeping: { slept: 1000, since: now - 2 * HOUR } } as never, host: resting() }], { doors: ['rattle'] });
  };
  const call = (kind: Kind): Sent => (kind === 'sleep' ? sleeps(0) : wakes(0));
  const under = async (it: Town, how: (dataDir: string) => string[]): Promise<void> => { const mine = it.doors[0]!; await mine.stop(); mine.under = how(mine.dataDir); await mine.start(); delete mine.under; };
  const cases: Array<{ kind: Kind; next: 'rattle' | 'ts'; write?: Write; at?: 'before the host has it' | 'after the host did it' }> = [];
  for (const kind of ['sleep', 'wake'] as const) {
    const it = await make(kind);
    const mine = it.doors[0]!;
    const log = join(mine.dataDir, '..', `${kind}.strace`);
    await under(it, () => logged(log));
    const before = writesIn(log, mine.dataDir).length;
    assert.equal((await tell(it, 0, call(kind))).status, 200);
    await mine.stop();
    const writes = writesIn(log, mine.dataDir).filter(({ file }) => file.startsWith(LEDGER_FILE));
    t.diagnostic(`${kind}: ${before} writes at the start, then ${JSON.stringify(writes.map(nameOf))}`);
    // One for the beginning and one for the end.
    assert.ok(writes.filter(({ call: by }) => by.startsWith('rename')).length >= 2);
    for (const next of ['rattle', 'ts'] as const) cases.push(...writes.map((write) => ({ kind, next, write })), { kind, next, at: 'before the host has it' }, { kind, next, at: 'after the host did it' });
    await it.close();
  }
  const name = ({ kind, next, write, at }: (typeof cases)[number]): string => `${kind}, ${write ? nameOf(write) : at}, then ${next}`;
  const rows = await each(t, cases, name, async (one) => {
    const { kind, next, write, at } = one;
    const it = await make(kind);
    const mine = it.doors[0]!;
    const old = recordIn(it, 0, 0);
    const is = kind === 'sleep' ? isSleep : isWake;
    if (write) await under(it, killedBefore(write));
    else {
      const pid = mine.pid()!;
      it.hosts[0]!.next(at === 'after the host did it' ? 'lost' : 'hang', (made) => { if (!is(made)) return false; setTimeout(() => process.kill(pid, 'SIGKILL'), at === 'after the host did it' ? 0 : 300); return true; });
    }
    const said = await tell(it, 0, call(kind)).then(({ status }) => status, () => 'killed');
    if (said !== 'killed') return null;
    await sleep(300);
    it.hosts[0]!.dropped();
    const asked = callsOf(it, 0, is);
    const then = leaseIn(it, 0, 0);
    const r = then.sleeping;
    // Never answered with a yes, so nothing is counted from this call on; and if the host was asked, that is on the disk.
    if (kind === 'sleep') assert.equal(r?.since, undefined, name(one));
    if (asked > 0) assert.ok(r?.unsure !== undefined && then.slept === true, `${name(one)}: ${JSON.stringify(r)}`);
    if (kind === 'wake' && r?.unsure === undefined) assert.deepEqual(r, old, name(one));
    if (next === 'ts') await mine.keys!.stop();
    await (next === 'ts' ? mine.other! : mine).start();
    const [status, lease] = await tell(it, 0, reads(0)).then(({ status, body }) => [status, JSON.parse(body).lease] as const);
    assert.equal(status, 200, name(one));
    // Three hours were paid, which is at least so much time from their beginning.
    assert.ok(lease.paidThrough >= it.hosts[0]!.leases[0]!.get(idOf(0))!.createdAt + 3 * HOUR - 5000, name(one));
    const now = leaseIn(it, 0, 0);
    assert.deepEqual([now.ticksPaidToHost, now.ticksPaidByRenter], [3, 3], name(one));
    // Both go on from there.
    const again = [(await tell(it, 0, sleeps(0))).status, (await tell(it, 0, wakes(0))).status];
    // One that the host woke is still waking.
    assert.ok([200, ...(kind === 'wake' ? [409] : [])].includes(again[0]!) && again[1] === 200, `${name(one)}: ${again.join()}`);
    const last = recordIn(it, 0, 0)!;
    assert.ok(last.unsure === undefined && last.since === undefined && last.slept <= (kind === 'wake' ? 1000 + 2 * HOUR + 60_000 : 60_000), `${name(one)}: ${JSON.stringify(last)}`);
    await it.close();
    return `${name(one)}: asked ${asked}, then ${JSON.stringify(Object.keys(r ?? {}))}, last slept ${last.slept}`;
  });
  assert.ok(rows.filter(Boolean).length >= 16);
});
