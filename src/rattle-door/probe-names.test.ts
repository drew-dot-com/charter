// Whose fault it is that a host's name is not found during its probe (`judge` in rattle/door/src/probe.rt): the host's, if another name is found right then, and else nobody's. A host is never paid in one round after the other.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, hostIdOf, type HostRecord } from '../door/hosts.js';
import { isPaid, isTick } from './hours.js';
import { recordOf, skip } from './made.js';
import type { Said } from './names-server.js';
import { atRest, callsOf, DAY, dueHost, hostIn, hostsIn, isOffer, isOpen, saidOf, saysOf, startAll, until, type State } from './probes.js';
import type { Call, Town } from './town.js';

const HOWS = ['gone', 'private', 'slow'] as const;
type How = (typeof HOWS)[number];
const SAID: Record<How, Said> = { gone: { code: 3 }, private: { addresses: ['10.0.0.1'] }, slow: 'silent' };
/** How long a name stays so. One that is slow is waited for up to 10 seconds, and before the open once more. */
const LASTS: Record<How, number> = { gone: 3000, private: 3000, slow: 25_000 };

/** The call to a host after which its name is no good. `ask` is the one for the hour without its payment. */
const SINCE = { offer: isOffer, open: isOpen, ask: (call: Call): boolean => isTick(call) && !isPaid(call), hour: isPaid } as const;
type Since = keyof typeof SINCE;
interface Bad { k: number; since: Since; how: How; state?: State }

/** Each of these names is no good for a while after each such call, and good again after that. */
function names(all: Bad[]): (asked: { name: string }, door: number, it: Town) => Said | undefined {
  const seen = new Map<string, { calls: number; until: number }>();
  return ({ name }, door, it) => {
    const bad = all.find(({ k }) => name === `host${k}.example`);
    if (!bad) return undefined;
    const key = `${door} ${name}`;
    const calls = it.hosts[bad.k]?.calls.filter((call) => call.door === door && SINCE[bad.since](call)).length ?? 0;
    const was = seen.get(key) ?? { calls: 0, until: 0 };
    if (calls > was.calls) {
      was.until = Date.now() + LASTS[bad.how];
      was.calls = calls;
      seen.set(key, was);
    }
    return Date.now() < was.until ? SAID[bad.how] : undefined;
  };
}
const count = (it: Town, k: number, is: (call: Call) => boolean): number => it.hosts[k]!.calls.filter(is).length;

test('a name that is gone, private or slow after the offer, the open or the paid hour: noted as at the TypeScript door', { skip, timeout: 900_000 }, async () => {
  const all: Bad[] = (Object.keys(SINCE) as Since[]).flatMap((since) => HOWS.map((how) => ({ since, how, k: 0 })));
  for (const since of Object.keys(SINCE) as Since[]) all.push({ since, how: 'gone', state: 'probing', k: 0 });
  // The first host is a good one.
  for (const [n, bad] of all.entries()) bad.k = n + 1;
  const it = await atRest({ hosts: all.length + 1, price: 10_000n, names: names(all), records: (it) => [dueHost(it, 0), ...all.map(({ k, state }) => dueHost(it, k, state))] });
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, all.length + 1, door, 800_000)));
  assert.deepEqual(saidOf(it, 1), saidOf(it, 0));
  assert.deepEqual(saidOf(it, 1), it.hosts.map(({ url }, k) => `probe ${url}: ${k === 0 ? 'passed' : 'failed, unreachable'}`));
  for (const { k, since, how } of all) {
    assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0), `${since} ${how}`);
    const of = (door: number): unknown => { const { state, probes: { lastAt, lastFailedAt, ...probes } } = hostIn(it, k, door); return [state, probes, typeof lastAt, lastFailedAt === lastAt]; };
    assert.deepEqual(of(1), of(0), `${since} ${how}`);
    assert.equal(hostIn(it, k).state, 'hidden');
  }
  assert.deepEqual(hostsIn(it, 1).firstProbes, hostsIn(it, 0).firstProbes);
});

test('over many rounds such a host is paid for one hour', { skip, timeout: 400_000 }, async (t) => {
  const all: Bad[] = HOWS.flatMap((how) => (['ask', 'hour'] as const).map((since) => ({ since, how, k: 0 })));
  for (const [n, bad] of all.entries()) bad.k = n + 1;
  const it = await atRest({ doors: ['rattle'], hosts: all.length + 1, times: { probes: 1000, poll: 100 }, names: names(all), records: (it) => [dueHost(it, 0), ...all.map(({ k }) => dueHost(it, k))] });
  await startAll(it);
  await sleep(120_000);
  t.diagnostic(all.map(({ k, since, how }) => `${how} after ${since}: ${count(it, k, isOpen)} opened, ${count(it, k, isPaid)} paid`).join('; '));
  for (const { k, since, how } of all) assert.deepEqual([count(it, k, isOpen), count(it, k, isPaid)], [1, since === 'hour' ? 1 : 0], `${how} after ${since}`);
  assert.equal(count(it, 0, isPaid), 1);
});

test('with no other name to ask for nobody is blamed, and a host that was paid is not due again before a day', { skip, timeout: 400_000 }, async () => {
  for (const [since, state] of [['open', 'listed'], ['ask', 'listed'], ['hour', 'listed'], ['hour', 'hidden'], ['offer', 'probing'], ['open', 'probing'], ['hour', 'probing']] as Array<[Since, State]>) {
    const what = `${since} ${state}`;
    const it = await atRest({ doors: ['rattle'], times: { probes: 500, poll: 100 }, names: names([{ k: 0, since, how: 'gone' }]), records: (it) => [dueHost(it, 0, state)] });
    const was = hostIn(it, 0);
    const began = Date.now();
    await startAll(it);
    await saysOf(it, 1);
    assert.match(saidOf(it)[0]!, /: no result, no name of a host can be looked up$/, what);
    // It is back after 3 seconds.
    await sleep(8000);
    assert.equal(saidOf(it).length, 1, saidOf(it).join('\n'));
    const now = hostIn(it, 0);
    assert.ok(now.probes.lastAt! >= began, what);
    assert.deepEqual([now.state, { ...now.probes, lastAt: 0 }], [was.state, { ...was.probes, lastAt: 0 }], what);
    assert.deepEqual([count(it, 0, isOpen), count(it, 0, isPaid), hostsIn(it).firstProbes.count], [since === 'offer' ? 0 : 1, since === 'hour' ? 1 : 0, state === 'probing' ? 1 : 0], what);
    await it.close();
  }
  // One that was not asked for a lease yet is due again at once.
  const it = await atRest({ doors: ['rattle'], times: { probes: 500, poll: 100 }, names: names([{ k: 0, since: 'offer', how: 'gone' }]), records: (it) => [dueHost(it, 0)] });
  await startAll(it);
  await until(() => count(it, 0, isOffer) >= 2, 'its offer is read again');
  assert.deepEqual(hostIn(it, 0).probes.failed, 0);
});

test('new hosts whose name is found and then not count as a first probe, and an honest one behind them gets its turn', { skip, timeout: 400_000 }, async () => {
  const looked = new Map<string, number>();
  const it = await atRest({
    doors: ['rattle'], hosts: 4, times: { probes: 500, poll: 100 }, settings: { CHARTER_PROBES_PER_DAY: '2' },
    // Found when it is looked for first. The one stays gone then, and the other is there each time that somebody looks again.
    names: ({ name, type }) => {
      const k = [1, 2].find((k) => name === `host${k}.example`);
      if (k === undefined) return undefined;
      const n = (looked.get(name) ?? 0) + (type === 'A' ? 1 : 0);
      looked.set(name, n);
      return (k === 1 ? n > 1 : n % 2 === 0) ? SAID.gone : undefined;
    },
    records: (it) => [recordOf(it, 0), ...[1, 2, 3].map((k) => dueHost(it, k, 'probing', { registeredAt: Date.now() - DAY + k }))],
  });
  looked.clear();
  await startAll(it);
  await saysOf(it, 2);
  await sleep(3000);
  assert.deepEqual(saidOf(it).map((line) => line.replace('probe ', '')), [`${it.hosts[1]!.url}: failed, bad_offer`, `${it.hosts[2]!.url}: no result, its name was not found for a moment`]);
  assert.deepEqual([hostIn(it, 1).state, hostIn(it, 2).state, hostsIn(it).firstProbes.count], ['hidden', 'probing', 2]);
  // The next day.
  await it.doors[0]!.stop();
  const file = join(it.doors[0]!.dataDir, HOSTS_FILE);
  writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), firstProbes: { day: '2020-01-01', count: 2 } }), { mode: 0o600 });
  await startAll(it);
  await until(() => hostIn(it, 3).state === 'listed', it.doors[0]!.said!());
});

test('a name service that fails in the middle of a round, or at its start, hides no good host', { skip, timeout: 600_000 }, async () => {
  const outages: Array<{ name: string; says: Said; ms: number; isMid: boolean }> = [
    { name: 'says no', says: { code: 3 }, ms: 1500, isMid: true }, { name: 'can not tell', says: { code: 2 }, ms: 1500, isMid: true },
    { name: 'silent', says: 'silent', ms: 25_000, isMid: true }, { name: 'silent at the start', says: 'silent', ms: 25_000, isMid: false },
  ];
  await Promise.all(outages.map(async ({ name, says, ms, isMid }) => {
    let from = 0;
    const it = await atRest({
      doors: ['rattle'], hosts: 5, times: { probes: 1000, poll: 100 },
      names: (_, __, it) => {
        // Once the second host said its offer: the first was found by then.
        if (from === 0 && (isMid ? count(it, 1, isOffer) > 0 : it.doors.length > 0)) from = Date.now();
        return from > 0 && Date.now() < from + ms ? says : undefined;
      },
      records: (it) => [0, 1, 2, 3, 4].map((k) => dueHost(it, k)),
    });
    from = 0;
    await startAll(it);
    const all = (): HostRecord[] => hostsIn(it).hosts;
    await until(() => all().every(({ probes }) => probes.passed === 2) || all().some(({ probes }) => probes.failed > 0), name, 150_000);
    assert.deepEqual(all().map(({ state, probes: { failed } }) => [state, failed]), all().map(() => ['listed', 0]), `${name}: ${saidOf(it).join('\n')}`);
  }));
});

test('hosts at addresses are no names: with one that is found behind them a name that is gone is blamed, and with none nobody is', { skip, timeout: 200_000 }, async () => {
  const at = (it: Town, url: string, more: Partial<HostRecord> = {}): HostRecord => recordOf(it, 0, { url, hostId: hostIdOf(url), ...more });
  const gone = 'https://gone.invalid';
  const due = { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: Date.now() - 2 * DAY };
  const others = (it: Town): HostRecord[] => [1, 2, 3, 4, 5].map((n) => at(it, `https://127.77.0.${n}`));
  const start = async (records: (it: Town) => HostRecord[]): Promise<Town> => {
    const it = await atRest({ doors: ['rattle'], records });
    await startAll(it);
    await saysOf(it, 1);
    return it;
  };
  const found = await start((it) => [at(it, gone, { probes: due }), ...others(it), recordOf(it, 0)]);
  assert.deepEqual(saidOf(found), [`probe ${gone}: failed, bad_offer`]);
  const none = await start((it) => [at(it, gone, { probes: due }), ...others(it)]);
  assert.deepEqual(saidOf(none), [`probe ${gone}: no result, no name of a host can be looked up`]);
  // Nor is the name of the host itself another one, at another port.
  const same = await start((it) => [at(it, gone, { probes: due }), at(it, `${gone}:8443`)]);
  assert.deepEqual(saidOf(same), [`probe ${gone}: no result, no name of a host can be looked up`]);
});

test('the name of the facilitator is asked for too, so one host alone can be blamed', { skip, timeout: 120_000 }, async () => {
  const gone = 'https://gone.example';
  const it = await atRest({ doors: ['rattle'], names: ({ name }) => (name === 'gone.example' ? { code: 2 } : undefined), settings: { X402_FACILITATOR_URL: 'https://facilitator.example/x' }, records: (it) => [dueHost(it, 0, 'listed', { url: gone, hostId: hostIdOf(gone) })] });
  await startAll(it);
  await saysOf(it, 1);
  assert.deepEqual(saidOf(it), [`probe ${gone}: failed, bad_offer`]);
});

test('a hidden host that failed, was paid and has no result waits a day too, and not the half hour after a failure', { skip, timeout: 200_000 }, async () => {
  const failed = (it: Town): HostRecord => dueHost(it, 0, 'hidden', { probes: { passed: 1, failed: 1, consecutiveFailed: 1, lastAt: Date.now() - 2 * DAY, lastFailedAt: Date.now() - 2 * DAY } });
  const paid = async (times: Record<string, number>): Promise<{ it: Town; at: () => number[] }> => {
    const it = await atRest({ doors: ['rattle'], times: { probes: 300, poll: 100, ...times }, names: names([{ k: 0, since: 'hour', how: 'gone' }]), records: (it) => [failed(it)] });
    const at: number[] = [];
    await startAll(it);
    return { it, at: () => { if (count(it, 0, isPaid) > at.length) at.push(Date.now()); return at; } };
  };
  const real = await paid({ retry: 500 });
  await until(() => real.at().length === 1, 'the hour');
  await sleep(8000);
  assert.deepEqual([count(real.it, 0, isOpen), count(real.it, 0, isPaid), saidOf(real.it).length], [1, 1, 1], saidOf(real.it).join('\n'));
  assert.deepEqual([hostIn(real.it, 0).state, hostIn(real.it, 0).probes.failed, hostIn(real.it, 0).probes.consecutiveFailed], ['hidden', 1, 1]);
  // And no longer than that.
  const short = await paid({ retry: 500, day: 8000 });
  await until(() => short.at().length === 2, 'the hour of the next day');
  assert.ok(short.at()[1]! - short.at()[0]! >= 7000, `${short.at()[1]! - short.at()[0]!} ms`);
});

test('a host is excused once a day for a name that is gone before the open and back at the second look', { skip, timeout: 200_000 }, async () => {
  const flaps = async (times: Record<string, number>, lines: number, isGone: (n: number) => boolean): Promise<Town> => {
    let looked = 0;
    const it = await atRest({
      doors: ['rattle'], hosts: 2, times: { poll: 100, ...times },
      names: ({ name, type }) => {
        if (name !== 'host1.example') return undefined;
        if (type === 'A') looked += 1;
        return isGone(looked) ? SAID.gone : undefined;
      },
      records: (it) => [recordOf(it, 0), dueHost(it, 1)],
    });
    looked = 0;
    await startAll(it);
    await saysOf(it, lines);
    return it;
  };
  const said = (it: Town): string[] => saidOf(it).filter((line) => line.startsWith(`probe ${it.hosts[1]!.url}: `)).map((line) => line.replace(`probe ${it.hosts[1]!.url}: `, ''));
  const excused = 'no result, its name was not found for a moment';
  // It is looked for at the start, for the offer, for the open, and once more.
  const same = await flaps({ probes: 500 }, 2, (n) => n % 4 === 3);
  await sleep(2000);
  assert.deepEqual(said(same), [excused, 'failed, unreachable']);
  assert.deepEqual([hostIn(same, 1).state, hostIn(same, 1).probes.failed, count(same, 1, isOpen)], ['hidden', 1, 0]);
  // Two in one probe: at the start, which was the one for the day, and at the open.
  const twice = await flaps({ probes: 500 }, 1, (n) => n === 1 || n === 4);
  assert.deepEqual(said(twice), ['failed, unreachable']);
  // The next day it is excused again.
  const later = await flaps({ probes: 4000, day: 3000 }, 2, (n) => n % 4 === 3);
  // One of the lines may be of the other host, whose day is over too.
  for (const until = Date.now() + 30_000; said(later).length < 2; await sleep(50)) assert.ok(Date.now() < until, JSON.stringify(saidOf(later)));
  assert.deepEqual(said(later).slice(0, 2), [excused, excused]);
  assert.equal(hostIn(later, 1).probes.failed, 0);
});
