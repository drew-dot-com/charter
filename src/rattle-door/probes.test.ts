// The probes of both doors: a paid job at each host that is due, and what is noted of it (rattle/door/src/probe.rt, src/door/probe.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, type HostRecord } from '../door/hosts.js';
import { PROBE_SCRIPT } from '../door/probe.js';
import { fromHere, sameAnswers } from './both.js';
import { filesFor, idOf, isAsk, isPaid, isReport, isTick, keysBetween, longer } from './hours.js';
import { inTime } from './in-time.js';
import { get, skip } from './made.js';
import { atRest, callsOf, DAY, dueHost, hostIn, hostsIn, isOffer, isOpen, isPart, isStatus, pairProbes, saidOf, saysOf, startAll, until, type State } from './probes.js';
import type { Call, Town, TownHost } from './town.js';

const ID = 'c'.repeat(32);
interface Case { name: string; state?: State; host?: (host: TownHost) => void; says: string }
const closed = (closedReason?: string): { leaseId: string; state: string; closedReason?: string } => ({ leaseId: ID, state: 'closed', ...(closedReason ? { closedReason } : {}) });
const lease = (more: object): { lease: object } => ({ lease: { id: ID, ...more } });
const dearer = (h: TownHost): unknown => ({ x402Version: 2, resource: { url: h.url }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '19999', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: h.offer.payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] });
const CASES: Case[] = [
  { name: 'right', says: 'passed' },
  { name: 'right, and new', state: 'probing', says: 'passed' },
  { name: 'right, and hidden', state: 'hidden', says: 'passed' },
  { name: 'another digest', host: (h) => { h.prints = `${'0'.repeat(64)}\n`; }, says: 'failed, wrong_output' },
  { name: 'nothing printed that can be read', host: (h) => h.next({ status: 200, body: lease({ state: 'done' }) }, isStatus), says: 'failed, wrong_output' },
  { name: 'closed at once, with why', host: (h) => h.next({ status: 200, body: closed('boot_failed') }, isOpen), says: 'failed, boot_failed' },
  { name: 'closed at once, and no word', host: (h) => h.next({ status: 200, body: closed() }, isOpen), says: 'failed, boot_failed' },
  { name: 'closed later, with why', host: (h) => h.next({ status: 200, body: lease({ state: 'closed', closedReason: 'host_down' }) }, isStatus), says: 'failed, host_down' },
  { name: 'closed later, and no word', host: (h) => h.next({ status: 200, body: lease({ state: 'closed' }) }, isStatus), says: 'failed, closed' },
  { name: 'full, and listed', host: (h) => h.next({ status: 200, body: closed('busy') }, isOpen), says: 'host busy, tried again in an hour' },
  { name: 'full, and hidden', state: 'hidden', host: (h) => h.next({ status: 200, body: closed('busy') }, isOpen), says: 'host busy, tried again in an hour' },
  { name: 'full, and new', state: 'probing', host: (h) => h.next({ status: 200, body: closed('busy') }, isOpen), says: 'failed, busy' },
  ...(['listed', 'hidden', 'probing'] as const).map((state): Case => ({ name: `closed later as full, and ${state}`, state, host: (h) => h.next({ status: 200, body: lease({ state: 'closed', closedReason: 'busy' }) }, isStatus), says: 'failed, busy' })),
  { name: 'an offer that is none', host: (h) => h.next({ status: 200, body: { id: 'x' } }, isOffer), says: 'failed, bad_offer' },
  { name: 'a longer id than an offer may have', host: (h) => { h.offer.id = 'x'.repeat(129); }, says: 'failed, bad_offer' },
  { name: 'more images than it may have', state: 'probing', host: (h) => { h.offer.images = Array.from({ length: 17 }, (_, i) => `i${i}`) as never; }, says: 'failed, bad_offer' },
  { name: 'a price that is longer than it may be', state: 'hidden', host: (h) => { h.offer.tickPrice = 10n ** 18n; }, says: 'failed, bad_offer' },
  { name: 'a long id that it may have', host: (h) => { h.offer.id = 'x'.repeat(128); }, says: 'passed' },
  { name: 'no offer', state: 'probing', host: (h) => h.next({ status: 500, body: {} }, isOffer), says: 'failed, bad_offer' },
  { name: 'it hangs up on who asks for the offer', host: (h) => h.next('leave', isOffer), says: 'failed, bad_offer' },
  { name: 'an hour of half an hour', host: (h) => { h.offer.intervalSeconds = 1800; }, says: 'failed, bad_offer' },
  { name: 'more than 90 seconds for the first hour', host: (h) => { h.offer.firstTickGraceSeconds = 91; }, says: 'failed, bad_offer' },
  { name: 'too dear', host: (h) => { h.offer.tickPrice = 20_001n; }, says: 'failed, price_too_high' },
  { name: 'as dear as it may be', host: (h) => { h.offer.tickPrice = 20_000n; }, says: 'passed' },
  { name: '4xx at the open', host: (h) => h.next({ status: 400, body: { error: 'bad_job' } }, isOpen), says: 'failed, host_error' },
  { name: '5xx at the open', host: (h) => h.next({ status: 500, body: { error: 'internal' } }, isOpen), says: 'failed, host_error' },
  { name: 'it hangs up at the open', host: (h) => h.next('leave', isOpen), says: 'failed, unreachable' },
  { name: 'no answer to the open', host: (h) => h.next('hang', isOpen), says: 'failed, unreachable' },
  { name: '4xx for the paid hour', host: (h) => h.next({ status: 409, body: { error: 'not_running' } }, isPaid), says: 'failed, host_error' },
  { name: 'a 402 for the hour that names nothing to pay', host: (h) => h.next({ status: 402, body: { error: 'payment_required' } }, isTick), says: 'failed, unreachable' },
  { name: 'another price for the hour than in its offer', host: (h) => h.next({ status: 402, raw: '{}', headers: { 'payment-required': Buffer.from(JSON.stringify(dearer(h))).toString('base64') } }, isTick), says: 'failed, host_error' },
  { name: '5xx for the paid hour', host: (h) => h.next({ status: 500, body: { error: 'internal' } }, isPaid), says: 'failed, host_error' },
  { name: 'it hangs up on the paid hour', host: (h) => h.next('leave', isPaid), says: 'failed, unreachable' },
  { name: 'it takes the paid hour, and says something else', host: (h) => { h.next({ status: 200, body: { thanks: true } }, isPaid); h.next({ status: 200, body: lease({ state: 'done' }) }, isStatus); }, says: 'failed, wrong_output' },
  { name: '5xx for a look', host: (h) => h.next({ status: 502, body: {} }, isStatus), says: 'failed, host_error' },
  { name: 'a look at nothing', host: (h) => h.next({ status: 200, raw: 'null' }, isStatus), says: 'failed, unreachable' },
  { name: '4xx for the output', host: (h) => h.next({ status: 404, body: { error: 'not_found' } }, isPart), says: 'failed, host_error' },
  { name: 'an output that is none', host: (h) => h.next({ status: 200, body: { part: 0 } }, isPart), says: 'failed, unreachable' },
];

test('each kind of host: the calls to it, what is noted, what is paid and what is said are those of the TypeScript door', { skip, timeout: 600_000 }, async () => {
  const it = await atRest({ hosts: CASES.length, price: 10_000n, records: (it) => CASES.map(({ state }, k) => dueHost(it, k, state)) });
  for (const [k, { host }] of CASES.entries()) host?.(it.hosts[k]!);
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, CASES.length, door, 400_000)));
  for (const [k, { name, says }] of CASES.entries()) {
    assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0), name);
    for (const door of [0, 1]) assert.ok(saidOf(it, door).includes(`probe ${it.hosts[k]!.url}: ${says}`), `${name}: ${saidOf(it, door).join('\n')}`);
  }
  // In the same order too.
  assert.deepEqual(saidOf(it, 1), saidOf(it, 0));
  assert.deepEqual(hostsIn(it, 1).firstProbes, hostsIn(it, 0).firstProbes);
  pairProbes(it);
  await fromHere(it);
  await sameAnswers(it, [get('/v1/hosts'), get('/v1/offers')]);
});

test('the script is the one of the TypeScript door, with a nonce that is new each time', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], hosts: 2, records: (it) => [dueHost(it, 0), dueHost(it, 1)] });
  await startAll(it);
  await saysOf(it, 2);
  const nonces = it.hosts.map(({ calls }) => {
    const { job } = JSON.parse(calls.find(isOpen)!.body) as { job: { image: string; args: { SCRIPT: string } } };
    const nonce = /"([0-9a-f]{32})"/.exec(job.args.SCRIPT)![1]!;
    assert.deepEqual(job, { image: 'charter-job-python', args: { SCRIPT: PROBE_SCRIPT(nonce) } });
    return nonce;
  });
  assert.notEqual(nonces[0], nonces[1]);
});

test('an id that is none is not paid for, and a reason that is no plain word is not in the log', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], hosts: 3, records: (it) => [0, 1, 2].map((k) => dueHost(it, k)) });
  it.hosts[0]!.next({ status: 200, body: { leaseId: '../x', state: 'awaiting_first_tick' } }, isOpen);
  it.hosts[1]!.next({ status: 200, body: closed('all good\ncharter-door: probe https://a.example: passed') }, isOpen);
  it.hosts[2]!.next({ status: 200, body: closed('x'.repeat(65)) }, isOpen);
  await startAll(it);
  await saysOf(it, 3);
  assert.deepEqual(saidOf(it), it.hosts.map(({ url }, k) => `probe ${url}: failed, ${k === 0 ? 'unreachable' : 'another word'}`));
  assert.deepEqual(it.hosts.map(({ calls }) => calls.filter(isTick).length), [0, 0, 0]);
});

test('a demand for the hour that is long, or that takes more room in the answer: a result as at the TypeScript door, and once', { skip, timeout: 200_000 }, async () => {
  // The last is a demand that fills the head of the host's answer, so that the door does not take it.
  const all = ([[12_000, false], [15_400, false], [16_000, false], [16_000, true], [16_380, true]] as const).flatMap(([chars, grows]) => (['listed', 'probing'] as State[]).map((state) => ({ chars, grows, state })));
  const it = await atRest({ hosts: all.length, price: 10_000n, times: { probes: 500, poll: 100 }, records: (it) => all.map(({ state }, k) => dueHost(it, k, state)) });
  for (const [k, { chars, grows }] of all.entries()) for (let i = 0; i < 10; i++) it.hosts[k]!.next(longer(chars, grows), (call) => isTick(call) && !isPaid(call));
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, all.length, door, 150_000)));
  await sleep(4000);
  // A host whose server refuses a head for its length closes while it is still sent. Whether its answer is heard then is chance.
  const said = (door: number): string[] => saidOf(it, door).map((line) => line.replace(/host_error|unreachable/, 'its fault'));
  assert.deepEqual(said(1), said(0));
  assert.deepEqual(said(1).length, all.length);
  for (const line of said(1)) assert.match(line, /: (passed|failed, its fault)$/);
  assert.deepEqual(hostsIn(it, 1).firstProbes, hostsIn(it, 0).firstProbes);
});

test('an open that is answered with the id of a lease that is known is a failure, and nothing is paid', { skip, timeout: 200_000 }, async () => {
  const known = { status: 200, body: { leaseId: idOf(0), state: 'awaiting_first_tick' } };
  const states: State[] = ['listed', 'hidden', 'probing', 'probing'];
  // A renter's lease, at the first host.
  const it = await atRest({ doors: ['rattle'], hosts: 4, times: { probes: 300, poll: 100 }, records: (it) => states.map((state, k) => dueHost(it, k, state)), files: (it) => filesFor(it, [{ ticks: 1 }]) });
  for (const host of it.hosts) for (let i = 0; i < 20; i++) host.next(known, isOpen);
  await startAll(it);
  await saysOf(it, 4);
  await sleep(4000);
  assert.deepEqual(saidOf(it), it.hosts.map(({ url }) => `probe ${url}: failed, host_error`));
  assert.deepEqual(it.hosts.map(({ calls }) => [calls.filter(isOpen).length, calls.filter(isTick).length]), states.map(() => [1, 0]));
  assert.equal(hostsIn(it).firstProbes.count, 2);

  // The lease of an earlier probe: of the host itself, of another one, and for a host that is new.
  const two = await atRest({ doors: ['rattle'], hosts: 3, times: { probes: 300, poll: 100, day: 4000 }, records: (it) => [dueHost(it, 0), dueHost(it, 1)] });
  await startAll(two);
  await until(() => [0, 1].every((k) => hostIn(two, k).probes.passed === 2), 'the first');
  const id = /[0-9a-f]{32}/.exec(two.hosts[0]!.calls.find(isTick)!.path)![0];
  const before = two.hosts.map(({ calls }) => calls.filter((call) => isTick(call) && call.path.includes(id)).length);
  for (const host of two.hosts) host.next({ status: 200, body: { leaseId: id, state: 'awaiting_first_tick' } }, isOpen);
  const said = await fetch(`${two.doors[0]!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: two.hosts[2]!.url }) });
  assert.equal(said.status, 202);
  await until(() => two.hosts.every(({ url }) => saidOf(two).includes(`probe ${url}: failed, host_error`)), 'all failed', 60_000);
  assert.deepEqual(two.hosts.map(({ calls }) => calls.filter((call) => isTick(call) && call.path.includes(id)).length), before);
  assert.deepEqual([before[0]! > 0, before[1], before[2]], [true, 0, 0]);
});

test('new hosts whose probe ends in one of these ways take one place a day each, so a later one has its turn', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], hosts: 3, times: { probes: 300, poll: 100 }, settings: { CHARTER_PROBES_PER_DAY: '3' }, records: (it) => [dueHost(it, 0, 'probing'), dueHost(it, 1, 'probing')], files: (it) => filesFor(it, [{ ticks: 1 }]) });
  for (let i = 0; i < 20; i++) {
    it.hosts[0]!.next({ status: 200, body: { leaseId: idOf(0), state: 'awaiting_first_tick' } }, isOpen);
    it.hosts[1]!.next(longer(16_000, true), (call) => isTick(call) && !isPaid(call));
  }
  await startAll(it);
  await until(() => [0, 1].every((k) => saidOf(it).some((line) => line.includes(it.hosts[k]!.url))), 'both');
  await sleep(3000);
  const said = await fetch(`${it.doors[0]!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: it.hosts[2]!.url }) });
  assert.equal(said.status, 202);
  await until(() => hostIn(it, 2).state === 'listed', 'the third is listed', 40_000);
  assert.equal(hostsIn(it).firstProbes.count, 3);
});

test('a price that the host lowers after the open is its failure', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], price: 10_000n, times: { probes: 300, poll: 100 }, records: (it) => [dueHost(it, 0)] });
  const host = it.hosts[0]!;
  host.next('slow', isOpen);
  await startAll(it);
  await until(() => host.calls.some(isOpen), 'the open');
  host.offer.tickPrice = 9000n;
  const said = await fetch(`${it.doors[0]!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: host.url }) });
  assert.equal(said.status, 202);
  await saysOf(it, 1);
  await sleep(3000);
  assert.deepEqual(saidOf(it), [`probe ${host.url}: failed, host_error`]);
  assert.equal(host.calls.filter(isTick).length, 0);
  assert.deepEqual([hostIn(it, 0).state, hostIn(it, 0).probes.failed], ['hidden', 1]);
});

/** What the key program answers the question for an hour with when it has no capital for the host, before anything is signed (`refusalOf` in src/door/keys/calls.ts). */
const NO_CAPITAL_SAID = { status: 200, body: '{"done":{"cost":"0","refused":"capital_cap"}}' };
const NO_CAPITAL = /: waits for door capital, no capital for host [0-9a-f]{64}$/;
const register = async (it: Town, k: number): Promise<void> => {
  const said = await fetch(`${it.doors.at(-1)!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: it.hosts[k]!.url }) });
  assert.equal(said.status, 202);
};

test('a new host whose hour the key program has no capital for, once it was asked to open, has had its first probe and waits its day, and a later one is probed the same day', { skip, timeout: 200_000 }, async (t) => {
  const it = await atRest({ doors: ['rattle'], hosts: 2, times: { probes: 300, poll: 100, day: 20_000 }, settings: { CHARTER_PROBES_PER_DAY: '2' }, records: (it) => [dueHost(it, 0, 'probing')] });
  const [host, door] = [it.hosts[0]!, it.doors[0]!];
  await door.keys!.start();
  const between = await keysBetween(t, it, 0);
  between.how = (path, body) => (isAsk(path) && (JSON.parse(body) as { hostId: string }).hostId === host.id ? NO_CAPITAL_SAID : 'pass');
  const began = Date.now();
  await door.startAlone!();
  const none = (): number => saidOf(it).filter((line) => NO_CAPITAL.test(line)).length;
  await until(() => none() > 0, `no capital: ${door.said!()}`, 30_000);
  const at = Date.now();
  // Ten rounds.
  await sleep(3000);
  const { state, probes } = hostIn(it, 0);
  assert.deepEqual([host.calls.filter(isOpen).length, host.calls.filter(isPaid).length, none(), hostsIn(it).firstProbes.count], [1, 0, 1, 1], saidOf(it).join('\n'));
  assert.deepEqual([state, probes.failed, probes.passed], ['probing', 0, 0]);
  // That of the first round, and not of a later one: it is there before the line is.
  assert.ok(probes.lastAt! >= began && probes.lastAt! <= at, `${probes.lastAt! - at} ms`);
  // The same day.
  await register(it, 1);
  await until(() => hostIn(it, 1)?.state === 'listed', `the other one is listed: ${door.said!()}`, 5000);
  assert.deepEqual([hostsIn(it).firstProbes.count, host.calls.filter(isOpen).length], [2, 1]);
});

test('a listed host whose hour the key program has no capital for stays due, with nothing noted, and is probed once there is some', { skip, timeout: 200_000 }, async (t) => {
  const it = await atRest({ doors: ['rattle'], times: { probes: 300, poll: 100, day: 2000 }, records: (it) => [dueHost(it, 0)] });
  await startAll(it);
  await until(() => hostIn(it, 0).probes.passed === 2, 'the first one');
  const was = hostIn(it, 0);
  const between = await keysBetween(t, it, 0);
  between.how = (path) => (isAsk(path) ? NO_CAPITAL_SAID : 'pass');
  await until(() => saidOf(it).filter((line) => NO_CAPITAL.test(line)).length >= 3, `no capital, in each round: ${it.doors[0]!.said!()}`, 30_000);
  const { offerFetchedAt: _, lastSeenAt: __, ...now } = hostIn(it, 0);
  const { offerFetchedAt: ___, lastSeenAt: ____, ...before } = was;
  assert.deepEqual([now, hostsIn(it).firstProbes.count, it.hosts[0]!.calls.filter(isPaid).length], [before, 0, 1]);
  between.how = () => 'pass';
  await until(() => hostIn(it, 0).probes.passed === 3, `it passes: ${it.doors[0]!.said!()}`, 30_000);
});

test('a job that is never done ends as timeout, with a look at each step of the time', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], times: { poll: 200, wait: 1100 }, records: (it) => [dueHost(it, 0)] });
  for (let i = 0; i < 50; i++) it.hosts[0]!.next({ status: 200, body: lease({ state: 'running' }) }, isStatus);
  await startAll(it);
  await saysOf(it, 1);
  assert.deepEqual(saidOf(it), [`probe ${it.hosts[0]!.url}: failed, timeout`]);
  const looks = it.hosts[0]!.calls.filter(isStatus).length;
  // At 0, 200, .. and the first one that is not before 1100. Each look takes a little itself.
  assert.ok(looks >= 4 && looks <= 7, String(looks));
  assert.equal(hostIn(it, 0).state, 'hidden');
});

test('a full host is asked again after an hour, while its offer is read each round', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], times: { probes: 300, busy: 2500, poll: 100 }, records: (it) => [dueHost(it, 0)] });
  it.hosts[0]!.next({ status: 200, body: closed('busy') }, isOpen);
  const started = Date.now();
  await startAll(it);
  await until(() => it.hosts[0]!.calls.filter(isOpen).length === 1, 'the first open');
  const first = Date.now();
  await until(() => it.hosts[0]!.calls.filter(isOpen).length === 2, 'the second open');
  assert.ok(Date.now() - first >= 2300, `${Date.now() - first} ms after ${first - started}`);
  assert.ok(it.hosts[0]!.calls.filter(isOffer).length >= 5);
  await saysOf(it, 2);
  assert.deepEqual(saidOf(it).map((line) => line.split(': ')[1]), ['host busy, tried again in an hour', 'passed']);
  assert.equal(hostIn(it, 0).probes.passed, 2);
  assert.equal(hostIn(it, 0).probes.failed, 0);
});

test('`busy` counts as full only in answer to the open, at both doors', { skip, timeout: 120_000 }, async () => {
  const states: State[] = ['listed', 'hidden', 'probing'];
  const it = await atRest({ hosts: 3, price: 10_000n, times: { probes: 300, busy: 1000, poll: 100 }, records: (it) => states.map((state, k) => dueHost(it, k, state)) });
  for (const host of it.hosts) for (let i = 0; i < 30; i++) host.next({ status: 200, body: lease({ state: 'closed', closedReason: 'busy' }) }, isStatus);
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 3, door)));
  // Several times as long as a full host waits at the Rattle door here. The other has a round in 10 minutes.
  await sleep(6000);
  for (const door of [0, 1]) {
    const { kind } = it.doors[door]!;
    assert.deepEqual(saidOf(it, door), it.hosts.map(({ url }) => `probe ${url}: failed, busy`), kind);
    for (const [k, state] of states.entries()) {
      const calls = it.hosts[k]!.calls.filter((call) => call.door === door);
      assert.deepEqual([calls.filter(isOpen).length, calls.filter(isPaid).length], [1, 1], `${state} at ${kind}`);
      const { state: now, probes } = hostIn(it, k, door);
      assert.deepEqual([now, probes.failed, probes.consecutiveFailed, probes.lastAt === probes.lastFailedAt], ['hidden', 1, 1, true], `${state} at ${kind}`);
    }
  }
});

test('a probe that the door has no capital for records nothing, and one host at a time gets what is left', { skip, timeout: 200_000 }, async () => {
  // Room for one deposit of a new host, and for one of a proven one. The new one fails, so it stays among the new ones.
  const settings = { CHARTER_PROBE_CAPITAL_CAP: '100000', CHARTER_PROBE_DEPOSIT: '100000', CHARTER_HOST_DEPOSIT: '500000', CHARTER_HOST_CAPITAL_CAP: '900000', CHARTER_PROBES_PER_DAY: '10' };
  const it = await atRest({ hosts: 4, price: 10_000n, settings, records: (it) => [dueHost(it, 0), dueHost(it, 1), dueHost(it, 2, 'probing'), dueHost(it, 3, 'probing')] });
  it.hosts[2]!.prints = 'nothing';
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 4, door)));
  // With all that both doors said, if they differ.
  const sameSaid = (): void => {
    try { assert.deepEqual(saidOf(it, 1), saidOf(it, 0)); } catch (e) { (e as Error).message += `\n${it.doors.map((door) => `${door.kind}: ${door.said!()}`).join('\n')}`; throw e; }
  };
  sameSaid();
  assert.deepEqual(saidOf(it, 1).filter((line) => line.endsWith('waits for door capital')).length, 2);
  for (const k of [0, 1, 2, 3]) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0));
  // Only the one that was probed counts as a first one.
  assert.deepEqual([0, 1].map((door) => hostsIn(it, door).firstProbes.count), [1, 1]);
  // The Rattle door asks every 5 seconds which hosts wait.
  await sleep(6000);
  pairProbes(it);
  await fromHere(it);
  await sameAnswers(it, [get('/v1/hosts')]);

  // Two days on, with as little room: those that have money of the door are probed again, and the others wait.
  await Promise.all(it.doors.map((door) => door.stop()));
  // The same times at both doors, and no two alike, so that the order of the hosts is the same.
  const then = Date.now() - 2 * DAY;
  for (const [n, { dataDir }] of it.doors.entries()) {
    const all = hostsIn(it, n);
    for (const { hostId, probes } of all.hosts) if (probes.lastAt !== undefined) probes.lastAt = then + it.hosts.findIndex(({ id }) => id === hostId);
    all.hosts[0]!.state = 'hidden';
    writeFileSync(join(dataDir, HOSTS_FILE), JSON.stringify(all, null, 2), { mode: 0o600 });
  }
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 4, door)));
  sameSaid();
  assert.deepEqual(saidOf(it, 1).map((line) => /: (.*)$/.exec(line.replace('https:', ''))![1]).sort(), ['failed, wrong_output', 'passed', 'waits for door capital', 'waits for door capital']);
  for (const k of [0, 1, 2, 3]) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0));
});

test('no more new hosts are probed in a day than the door may, and those that wait count for nothing', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ hosts: 4, settings: { CHARTER_PROBES_PER_DAY: '2' }, records: (it) => [0, 1, 2, 3].map((k) => dueHost(it, k, 'probing')) });
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 2, door)));
  await sleep(1500);
  await inTime(() => { for (const k of [0, 1, 2, 3]) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0)); });
  assert.deepEqual([0, 1].map((door) => hostsIn(it, door).firstProbes.count), [2, 2]);
});

const NEVER = { passed: 0, failed: 0, consecutiveFailed: 0 };
const NO_PROBES = { CHARTER_PROBES_PER_DAY: '0' };

test('new hosts are probed in the order of their registration, or of their last probe if that is later', { skip, timeout: 120_000 }, async () => {
  const now = Date.now();
  const since: [number, number?][] = [[10, 2], [5], [1.5], [9, 1.2], [9, 3]];
  const it = await atRest({
    hosts: since.length, settings: { CHARTER_PROBES_PER_DAY: '4' },
    records: (it) => since.map(([registered, probed], k) => dueHost(it, k, 'probing', { registeredAt: now - registered * DAY, probes: { ...NEVER, ...(probed ? { lastAt: now - probed * DAY } : {}) } })),
  });
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 4, door)));
  await sleep(1500);
  for (const door of [0, 1]) assert.deepEqual(saidOf(it, door), [1, 4, 0, 2].map((k) => `probe ${it.hosts[k]!.url}: passed`), it.doors[door]!.kind);
  await inTime(() => { for (const k of since.keys()) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0)); });
});

/** Every line of a door about its probes, also those on more than one host. */
const linesOf = (it: Town, door: number): string[] => it.doors[door]!.said!().split('\n').flatMap((line) => /^charter-door: (probes?:? .*)$/.exec(line)?.[1] ?? []);

const registers = async (it: Town, door: number, k: number): Promise<number> =>
  (await fetch(`${it.doors[door]!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: it.hosts[k]!.url }) })).status;
/** Both doors have the same list of hosts. */
async function listSame(it: Town): Promise<void> {
  const [theirs, ours] = await Promise.all(it.doors.map(async ({ url }) => (await fetch(`${url}/v1/hosts`)).json()));
  assert.deepEqual(ours, theirs);
}

/** Stops both doors, and writes their hosts anew as `change` has them. No first probe was made today then. */
async function again(it: Town, change: (hosts: HostRecord[], door: number) => HostRecord[]): Promise<void> {
  await Promise.all(it.doors.map((door) => door.stop()));
  for (const [door, { dataDir }] of it.doors.entries()) {
    const all = hostsIn(it, door);
    writeFileSync(join(dataDir, HOSTS_FILE), JSON.stringify({ ...all, hosts: change(all.hosts, door), firstProbes: { day: '', count: 0 } }, null, 2), { mode: 0o600 });
  }
}

test('a new host that waits for capital leaves its place to the next one, and of many that wait the first is named', { skip, timeout: 200_000 }, async () => {
  // Room for one deposit of a new host, which the last one gets.
  const settings = { CHARTER_PROBE_CAPITAL_CAP: '100000', CHARTER_PROBE_DEPOSIT: '100000', CHARTER_PROBES_PER_DAY: '1' };
  const it = await atRest({ hosts: 4, price: 10_000n, settings, records: (it) => [dueHost(it, 3, 'probing')] });
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 1, door)));
  const now = Date.now();
  await again(it, ([has]) => [...[0, 1, 2].map((k) => dueHost(it, k, 'probing', { registeredAt: now - 20 * DAY + k })), { ...has!, state: 'probing', probes: NEVER, registeredAt: now - DAY }]);
  await startAll(it);
  const wanted = [`probe ${it.hosts[0]!.url}: waits for door capital`, `probe ${it.hosts[3]!.url}: passed`, 'probes: 2 more new hosts wait for door capital'];
  await until(() => [0, 1].every((door) => linesOf(it, door).length >= wanted.length), it.doors.map((door) => `${door.kind}: ${door.said!()}`).join('\n'), 40_000);
  for (const door of [0, 1]) {
    assert.deepEqual(linesOf(it, door), wanted, it.doors[door]!.kind);
    assert.deepEqual([hostsIn(it, door).firstProbes.count, ...[0, 1, 2].map((k) => hostIn(it, k, door).probes)], [1, NEVER, NEVER, NEVER]);
  }
  for (const k of it.hosts.keys()) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0));
});

test('no capital for the hour of a host that was asked to open: a new one waits its day, and a listed one stays due, at both doors', { skip, timeout: 200_000 }, async () => {
  // What is left of the first deposit is less than an hour costs, and there is no room for another.
  const settings = { CHARTER_PROBE_CAPITAL_CAP: '15000', CHARTER_PROBE_DEPOSIT: '15000', CHARTER_HOST_DEPOSIT: '15000', CHARTER_HOST_CAPITAL_CAP: '15000' };
  const it = await atRest({ hosts: 2, price: 10_000n, settings, records: (it) => [dueHost(it, 0), dueHost(it, 1, 'probing')] });
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 2, door)));
  const then = Date.now() - 2 * DAY;
  await again(it, (hosts) => hosts.map((host) => (host.hostId === it.hosts[0]!.id ? { ...host, probes: { ...host.probes, lastAt: then } } : { ...host, state: 'probing', probes: NEVER })));
  const began = Date.now();
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 2, door)));
  for (const door of [0, 1]) {
    const { kind } = it.doors[door]!;
    assert.deepEqual(saidOf(it, door), [0, 1].map((k) => `probe ${it.hosts[k]!.url}: waits for door capital, no capital for host ${it.hosts[k]!.id}`), kind);
    const [listed, fresh] = [0, 1].map((k) => hostIn(it, k, door));
    assert.deepEqual([listed!.state, listed!.probes.lastAt, fresh!.state, { ...fresh!.probes, lastAt: 0 }, hostsIn(it, door).firstProbes.count], ['listed', then, 'probing', { ...NEVER, lastAt: 0 }, 1], kind);
    assert.ok(fresh!.probes.lastAt! >= began, kind);
  }
  for (const k of [0, 1]) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0));
});

test('a host that was never probed and not heard from for 30 days is asked once more, and forgotten if it gives no good offer and the door has no dealings with it', { skip, timeout: 300_000 }, async () => {
  const now = Date.now();
  const old = (k: number): number => now - 31 * DAY + k;
  // Those from 0 to 3 have dealings with the door, or had them. 4 answers well, 5 to 8 don't, and 9 and 10 are behind the first five. 11 is as old and was heard from, and 12 was probed.
  const it = await atRest({
    hosts: 13, settings: NO_PROBES,
    records: (it) => it.hosts.map((_, k) => dueHost(it, k, 'probing', { registeredAt: old(k), ...(k === 3 ? { leases: { opened: 1, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 } } : {}), ...(k === 11 ? { lastSeenAt: now - 29 * DAY } : {}), ...(k === 12 ? { probes: { ...NEVER, lastAt: now - 40 * DAY } } : {}) })),
    files: (it) => {
      const files = filesFor(it, [{ k: 0 }]) as Record<string, any>;
      return { ...files, 'capital.json': { [it.hosts[1]!.id]: '0' } };
    },
  });
  for (const { dataDir } of it.doors) {
    const file = join(dataDir, HOSTS_FILE);
    const all = JSON.parse(readFileSync(file, 'utf8')) as { homes: Record<string, string> };
    all.homes['e'.repeat(64)] = it.hosts[3]!.id;
    writeFileSync(file, JSON.stringify(all, null, 2), { mode: 0o600 });
    // A channel that is being taken back.
    mkdirSync(join(dataDir, 'host-channels', it.hosts[2]!.id), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'host-channels', it.hosts[2]!.id, 'withdrawing.json'), JSON.stringify([`0x${'a'.repeat(64)}`]), { mode: 0o600 });
  }
  const bad = (): void => {
    for (const k of [0, 1, 2, 3, 5, 9, 10]) for (let i = 0; i < 4; i++) it.hosts[k]!.next({ status: 500, body: {} }, isOffer);
    for (let i = 0; i < 4; i++) it.hosts[6]!.next('leave', isOffer);
  };
  bad();
  it.hosts[7]!.offer.id = 'x'.repeat(129);
  it.hosts[8]!.offer.openPrice = 5n;
  const isThere = (door: number): number[] => { const ids = hostsIn(it, door).hosts.map(({ hostId }) => hostId); return [...it.hosts.keys()].filter((k) => ids.includes(it.hosts[k]!.id)); };
  await startAll(it);
  await until(() => [0, 1].every((door) => linesOf(it, door).length > 0), it.doors.map((door) => `${door.kind}: ${door.said!()}`).join('\n'), 30_000);
  for (const door of [0, 1]) {
    const { kind } = it.doors[door]!;
    assert.deepEqual(linesOf(it, door), ['probes: 4 hosts forgotten, never probed and not heard from'], kind);
    assert.deepEqual(isThere(door), [0, 1, 2, 3, 4, 9, 10, 11, 12], kind);
    assert.deepEqual([...it.hosts.keys()].filter((k) => it.hosts[k]!.calls.some((call) => call.door === door)), [4, 5, 6, 7, 8], kind);
    assert.ok(hostIn(it, 4, door).lastSeenAt! >= now, kind);
  }
  await listSame(it);

  // At the next start it is the turn of the others.
  await Promise.all(it.doors.map((door) => door.stop()));
  await startAll(it);
  await until(() => [0, 1].every((door) => linesOf(it, door).length > 0), 'the others', 30_000);
  for (const door of [0, 1]) {
    assert.deepEqual(linesOf(it, door), ['probes: 2 hosts forgotten, never probed and not heard from']);
    assert.deepEqual(isThere(door), [0, 1, 2, 3, 4, 11, 12]);
  }
  for (const k of it.hosts.keys()) assert.deepEqual(callsOf(it, k, 1), callsOf(it, k, 0), String(k));
  // One of them comes back, as a new host.
  it.hosts[8]!.offer.openPrice = 0n;
  for (const door of [0, 1]) assert.equal(await registers(it, door, 8), 202);
  await listSame(it);
  for (const door of [0, 1]) assert.ok(hostIn(it, 8, door).registeredAt >= now);
});

test('a host that registers while it is asked whether it is still there is kept', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ hosts: 2, settings: NO_PROBES, records: (it) => [0, 1].map((k) => dueHost(it, k, 'probing', { registeredAt: Date.now() - 31 * DAY + k })) });
  it.hosts[0]!.next('hang', isOffer);
  it.hosts[1]!.next({ status: 500, body: {} }, isOffer);
  await startAll(it);
  await until(() => [0, 1].every((door) => it.hosts[0]!.calls.some((call) => call.door === door)), 'both ask', 20_000);
  for (const door of [0, 1]) assert.equal(await registers(it, door, 0), 202);
  await until(() => [0, 1].every((door) => linesOf(it, door).length > 0), 'both rounds', 40_000);
  for (const door of [0, 1]) {
    assert.deepEqual(linesOf(it, door), ['probes: 1 hosts forgotten, never probed and not heard from']);
    assert.deepEqual(hostsIn(it, door).hosts.map(({ hostId }) => hostId), [it.hosts[0]!.id]);
  }
});

test('no host is forgotten while the key program does not say what the door has with it, or for the door\'s own fault', { skip, timeout: 300_000 }, async (t) => {
  const unheard = (): Promise<Town> => atRest({ doors: ['rattle'], hosts: 1, times: { probes: 500, again: 500 }, settings: NO_PROBES, records: (it) => [dueHost(it, 0, 'probing', { registeredAt: Date.now() - 31 * DAY })] });
  const kept = async (name: string, how: (it: Town) => Promise<() => Promise<void> | void>): Promise<void> => {
    const it = await unheard();
    const door = it.doors[0]!;
    for (let i = 0; i < 200; i++) it.hosts[0]!.next({ status: 500, body: {} }, isOffer);
    const mend = await how(it);
    if (door.pid() === undefined) await door.startAlone!();
    await sleep(15_000);
    assert.deepEqual(hostsIn(it).hosts.map(({ hostId }) => hostId), [it.hosts[0]!.id], name);
    await mend();
    await until(() => hostsIn(it).hosts.length === 0, `${name}: forgotten at last, ${door.said!()}`, 40_000);
    await door.stop();
  };
  await kept('the key program is away', async (it) => () => it.doors[0]!.keys!.start());
  await kept('it does not say', async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = (path) => (path === '/v1/books' ? { status: 500, body: '{"error":"internal"}' } : 'pass');
    return () => { between.how = () => 'pass'; };
  });
  await kept('the way out is away', async (it) => {
    const door = it.doors[0]!;
    await door.keys!.start();
    door.outIsAway = true;
    return async () => { await door.stop(); door.outIsAway = false; await door.start(); };
  });
  await kept('the name service says nothing', async (it) => {
    await it.doors[0]!.keys!.start();
    it.doors[0]!.namesAreAway = true;
    return () => { it.doors[0]!.namesAreAway = false; };
  });
});

test('no host is blamed for the door\'s own fault: the key program away, silent, refusing or killed, and the way out', { skip, timeout: 400_000 }, async (t) => {
  const before = (it: Town): unknown => [hostIn(it, 0), hostsIn(it).firstProbes];
  // `isOpened`: the host was asked for a lease by then, so it had its probe, and waits for its day.
  const fault = async (name: string, how: (it: Town) => Promise<() => Promise<void> | void>, says?: RegExp, isOpened = false, state: State = 'probing'): Promise<void> => {
    const it = await atRest({ doors: ['rattle'], times: { again: 1500, probes: 1000, poll: 100, ...(isOpened ? { day: 8000 } : {}) }, records: (it) => [dueHost(it, 0, state)] });
    const was = before(it);
    const mend = await how(it);
    if (it.doors[0]!.pid() === undefined) await it.doors[0]!.startAlone!();
    if (says) await until(() => says.test(it.doors[0]!.said!()), `${name}: ${String(says)} in ${it.doors[0]!.said!()}`, 90_000);
    else await sleep(4000);
    if (isOpened) await sleep(4000);
    const now = before(it) as [Record<string, unknown>, { count: number }];
    if (isOpened) {
      assert.deepEqual([it.hosts[0]!.calls.filter(isOpen).length, saidOf(it).length, now[1].count], [1, 1, state === 'probing' ? 1 : 0], `${name}: ${saidOf(it).join('\n')}`);
      const [had, has] = [(was as [{ probes: { lastAt?: number } }])[0].probes, now[0].probes as { lastAt?: number }];
      assert.ok(Date.now() - has.lastAt! < 60_000, name);
      had.lastAt = has.lastAt!;
    }
    // The offer that it read is there. A first probe counts once the host was asked for a lease.
    for (const member of ['offer', 'offerFetchedAt', 'lastSeenAt']) delete now[0][member];
    assert.deepEqual(now[0], (was as [unknown])[0], name);
    await mend();
    await until(() => saidOf(it).some((line) => line.endsWith(': passed')), `${name}: passed at last, ${it.doors[0]!.said!()}`, 90_000);
    await it.doors[0]!.stop();
  };
  await fault('away', async (it) => () => it.doors[0]!.keys!.start());
  await fault('killed as it is asked for the hour', async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = async (path) => (isAsk(path) ? (await it.doors[0]!.keys!.stop('SIGKILL'), 'leave') : 'pass');
    return async () => { between.end(); await it.doors[0]!.keys!.start(); };
  }, /: no result, /, true);
  await fault('it refuses the hour', async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = (path) => (isAsk(path) ? { status: 503, body: '{"error":"stopping"}' } : 'pass');
    return () => { between.how = () => 'pass'; };
  }, /: no result, /, true);
  for (const state of ['listed', 'probing'] as State[]) await fault(`it says nothing to the hour, ${state}`, async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = (path) => (isAsk(path) ? 'leave' : 'pass');
    return () => { between.how = () => 'pass'; };
  }, /: no result, /, true, state);
  // The offer in the door's files is the one that the probe was opened with. So the two programs are not set alike, which is the door's own fault.
  for (const state of ['listed', 'probing'] as State[]) await fault(`it does not pay the price, with the offer as it was, ${state}`, async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = (path) => (isAsk(path) ? { status: 409, body: '{"error":"bad_price"}' } : 'pass');
    return () => { between.how = () => 'pass'; };
  }, /: no result, /, true, state);
  await fault('it signs nothing', async (it) => {
    await it.doors[0]!.keys!.start();
    const between = await keysBetween(t, it, 0);
    between.how = (path) => (path === '/v1/sign' ? { status: 500, body: '{"error":"internal"}' } : 'pass');
    return () => { between.how = () => 'pass'; };
  }, /: no result, /);
  await fault('its way out is away', async (it) => {
    const door = it.doors[0]!;
    await door.keys!.start();
    door.outIsAway = true;
    return async () => { await door.stop(); door.outIsAway = false; await door.start(); };
  }, /: no result, the door's way out did not take the call/);
  await fault('the name service says nothing', async (it) => {
    await it.doors[0]!.keys!.start();
    it.doors[0]!.namesAreAway = true;
    return () => { it.doors[0]!.namesAreAway = false; };
  }, /no name of a host can be looked up/);
});

test('a name that is gone is the fault of its host, as long as another name is found', { skip, timeout: 120_000 }, async () => {
  const it = await atRest({ doors: ['rattle'], hosts: 2, records: (it) => [dueHost(it, 0), dueHost(it, 1, 'listed', { url: 'https://gone.invalid', hostId: 'a'.repeat(64) }), dueHost(it, 1)] });
  await startAll(it);
  await saysOf(it, 3);
  assert.deepEqual(saidOf(it).sort(), [`probe ${it.hosts[0]!.url}: passed`, `probe ${it.hosts[1]!.url}: passed`, 'probe https://gone.invalid: failed, bad_offer'].sort());
});

test('a host that the operator drops during its probe stays dropped, and nothing is noted of the probe', { skip, timeout: 120_000 }, async () => {
  for (const [at, isThis] of [['offer', isOffer], ['status', isStatus]] as const) {
    const it = await atRest({ doors: ['rattle'], times: { poll: 100 }, records: (it) => [dueHost(it, 0, 'probing')] });
    it.hosts[0]!.next('slow', isThis);
    await startAll(it);
    await until(() => it.hosts[0]!.calls.some(isThis), at);
    appendFileSync(join(it.doors[0]!.dataDir, `${HOSTS_FILE}.drops`), `${it.hosts[0]!.id} ${Date.now()}\n`, { mode: 0o600 });
    await sleep(4000);
    const { state, probes } = hostIn(it, 0);
    assert.deepEqual([state, probes, hostsIn(it).firstProbes.count], ['dropped', { passed: 0, failed: 0, consecutiveFailed: 0 }, 0], at);
    assert.equal(it.hosts[0]!.calls.some(isPart), false, at);
  }
});

test('killed at each step of a probe: what the voucher cost is booked once, nothing is noted of the host, and the next start goes on', { skip, timeout: 1_000_000 }, async (t) => {
  const steps: Array<{ name: string; asked?: (path: string) => boolean; nth?: number; called?: (call: Call) => boolean }> = [
    { name: 'the offer', called: isOffer }, { name: 'the open', called: isOpen }, { name: 'the ask', asked: isAsk }, { name: 'the paid hour', called: isPaid },
    { name: 'the first report', asked: isReport }, { name: 'the last report', asked: isReport, nth: 2 }, { name: 'the look', called: isStatus }, { name: 'the output', called: isPart },
  ];
  for (const { name, asked, nth = 1, called } of steps) {
    const it = await atRest({ doors: ['rattle'], times: { poll: 100, probes: 5000, again: 5000 }, records: (it) => [dueHost(it, 0)] });
    const door = it.doors[0]!;
    // One probe that goes well, so that there is a channel. Without one, a first deposit that nobody answered for is held for long: the test after this.
    await door.start();
    await until(() => hostIn(it, 0).probes.passed === 2, `${name}: the first one, ${door.said!()}`);
    await door.stop();
    const all = hostsIn(it);
    all.hosts[0]!.probes.lastAt = Date.now() - 2 * DAY;
    writeFileSync(join(door.dataDir, HOSTS_FILE), JSON.stringify(all), { mode: 0o600 });
    const before = it.hosts[0]!.calls.length;
    await door.keys!.start();
    const between = await keysBetween(t, it, 0);
    let seen = 0;
    if (asked) between.how = (path) => (asked(path) && ++seen === nth ? 'hang' : 'pass');
    if (called) it.hosts[0]!.next('hang', called);
    const was = hostIn(it, 0);
    await door.startAlone!();
    await until(() => (called ? it.hosts[0]!.calls.slice(before).some(called) : seen === nth), name);
    process.kill(door.pid()!, 'SIGKILL');
    await until(() => door.pid() === undefined, 'it ends');
    assert.deepEqual([hostIn(it, 0).probes, hostIn(it, 0).state], [was.probes, was.state], name);
    between.end();
    await door.stop();
    await door.start();
    // The key program may still wait for the word of the one that was killed.
    await until(() => hostIn(it, 0).probes.passed === 3, `${name}: ${door.said!()}`, 250_000);
    const { charged } = await booksOf(it);
    const paid = it.hosts[0]!.leases[0]!.all().reduce((sum, { paidIntervals }) => sum + paidIntervals, 0);
    t.diagnostic(`${name}: ${charged} charged, ${paid} hours at the host`);
    // The host may claim each voucher that it has, and no hour is booked twice.
    assert.ok(charged >= paid * 10_000 && charged <= 30_000, `${name}: ${charged}, ${paid} hours`);
    await door.stop();
  }
});

test('killed during the first deposit at a host: it waits as at the TypeScript door, with nothing noted, and is probed once the reaper has let go of that', { skip, timeout: 900_000 }, async () => {
  // A key program that was started again does not remember the deposit. Two rounds of the reaper in a row, after it has lapsed, have to show that it never came.
  // Each round of probes leaves a lease that is not paid, and the host has room for a few.
  const it = await atRest({ times: { poll: 100, probes: 100_000, again: 5000, reaper: 60_000 }, records: (it) => [dueHost(it, 0)] });
  const [host, was] = [it.hosts[0]!, hostIn(it, 0).probes];
  host.next('hang', isPaid);
  await startAll(it);
  await until(() => [0, 1].every((n) => host.calls.some((call) => call.door === n && isPaid(call))), 'both pay');
  for (const door of it.doors) process.kill(door.pid()!, 'SIGKILL');
  await until(() => it.doors.every((door) => door.pid() === undefined), 'both end');
  await Promise.all(it.doors.map((door) => door.stop()));
  await startAll(it);
  await Promise.all([0, 1].map((door) => saysOf(it, 1, door)));
  for (const door of [0, 1]) {
    assert.match(saidOf(it, door)[0]!, /: waits for door capital/, `${it.doors[door]!.kind}: ${saidOf(it, door)[0]}`);
    assert.deepEqual(hostIn(it, 0, door).probes, was);
  }
  // The other door has an hour between two rounds.
  await it.doors[0]!.stop();
  const began = Date.now();
  while (!saidOf(it).some((line) => line.endsWith(': passed'))) {
    assert.ok(Date.now() - began < 760_000, it.doors[1]!.said!());
    await sleep(1000);
  }
  const { passed, failed } = hostIn(it, 0).probes;
  assert.deepEqual([passed, failed], [was.passed + 1, 0]);
  assert.ok(Date.now() - began > 200_000, 'not before the deposit has lapsed');
});

/** What the key program says of the first host. */
async function booksOf(it: Town): Promise<{ deposited: number; charged: number }> {
  const { request } = await import('node:http');
  const said = await new Promise<string>((resolve, reject) => {
    request({ socketPath: it.doors[0]!.keys!.socket, path: '/v1/books' }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => resolve(text));
    }).on('error', reject).end();
  });
  const one = (JSON.parse(said) as { hosts: Array<{ hostId: string; deposited: string; charged: string }> }).hosts.find(({ hostId }) => hostId === it.hosts[0]!.id);
  return { deposited: Number(one?.deposited ?? 0), charged: Number(one?.charged ?? 0) };
}
