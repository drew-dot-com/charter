import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, hostIdOf } from '../door/hosts.js';
import type { Lease } from '../types.js';
import { SLACK } from '../rattle-base/serve.js';
import type { Sent } from './both.js';
import { idOf, leaseIn, withLeases, type Opened } from './hours.js';
import { inTime } from './in-time.js';
import { noStrace } from './killed.js';
import { get, hostsFile, recordOf, skip } from './made.js';
import { tell } from './papers.js';
import { homeOf } from './rents.js';
import { RENTER, type Call, type Town } from './town.js';

/** How many requests may wait for hosts at once on the free routes of the Rattle door (seats.rt), of its 64 places there. The door in TypeScript has no such bounds. */

const [SLEEPS, READS, CARDS, OUTPUTS, OFFERS, REGISTERS] = [16, 20, 4, 8, 6, 2];
const BUSY = [503, '{"error":"capacity"}'];
const isSleep = ({ method, path }: Call): boolean => method === 'POST' && /\/(sleep|wake)$/.test(path);
const isLease = ({ method, path }: Call): boolean => method === 'GET' && path.startsWith('/v1/leases/');

let client = 0;
/** Each request comes from another address, so that no limit for one is met. */
const from = (sent: Sent): Sent => ({ ...sent, headers: { ...sent.headers, 'x-forwarded-for': `198.51.${100 + (++client >> 8)}.${client & 255}` } });
const reads = (n: number): Sent => get(`/v1/leases/${idOf(n)}`);
const part = (n: number): Sent => get(`/v1/leases/${idOf(n)}/output/0`);
const wants = (n: number): Sent => get(`/v1/leases/${idOf(n)}/receipt`);
const declares = (n: number): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/receipt`, body: { sha256: 'ab'.repeat(32) } });
const sleeps = (n: number): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/sleep`, body: {} });
const wakes = (n: number): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/wake`, body: {} });
const lists = (n: number): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/listing`, body: { category: 'other', wallet: RENTER.address } });
const registers = (url: string): Sent => ({ method: 'POST', path: '/v1/hosts', body: { url } });

const home = (k: number, host: object = {}): Opened => ({ k, ticks: 3, host: { startedAt: Date.now() - 1000, ...host } as Partial<Lease> });
const job = (k: number): Opened => ({ k, ticks: 1, more: { homeId: undefined, image: 'charter-job-fetch' }, host: { homeId: undefined, state: 'done', outputParts: 1 } as Partial<Lease> });
const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));

/** Sends them all to the door, 10 ms after each other, so that they do not fill its 64 places for a moment, and says of each what came, as soon as it does, and how long the slowest of those took that were told `busy`. */
function sending(it: Town, all: Sent[]): { said: Array<[number, string]>; done: Promise<unknown>; waiting(): number; slowest(): number } {
  const said: Array<[number, string]> = [];
  let slowest = 0;
  const done = Promise.all(all.map(async (sent, i) => {
    await sleep(i * 10);
    const began = Date.now();
    const { status, body } = await tell(it, 0, from(sent));
    said.push([status, body]);
    if (JSON.stringify([status, body]) === JSON.stringify(BUSY)) slowest = Math.max(slowest, Date.now() - began);
  }));
  return { said, done, waiting: () => all.length - said.length, slowest: () => slowest };
}
const hang = (it: Town, k: number, when: (call: Call) => boolean = () => true): void => { for (let i = 0; i < 300; i++) it.hosts[k]!.next('hang', when); };
/** The answers, each within 3 seconds. */
async function soon(it: Town, all: Sent[]): Promise<number[]> {
  const began = Date.now();
  const out: number[] = [];
  for (const sent of all) out.push((await tell(it, 0, from(sent))).status);
  assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
  return out;
}

test('a host that hangs on the status holds 8 requests, declared receipts, reads and outputs together: the others are told at once and cost the lease nothing, and all else goes on', { skip, timeout: 300_000 }, async () => {
  // At the silent host: a home, 40 more, 24 jobs, one that was read before, and a job that is over and was read. At the other: two homes.
  const [OLD, OVER] = [65, 66];
  const it = await withLeases([...times(41, () => home(0)), ...times(24, () => job(0)), home(0), job(0), home(1), home(1)], { hosts: 2, doors: ['rattle'] });
  assert.deepEqual(await soon(it, [reads(OLD), reads(OVER), part(OVER)]), [200, 200, 200]);
  // So that what was read is old.
  await sleep(5500);
  hang(it, 0);
  const waiting = async (sent: Sent[], other: number): Promise<ReturnType<typeof sending>> => {
    const some = sending(it, sent);
    await sleep(2000);
    await inTime(() => assert.deepEqual([some.waiting(), some.said.filter((one) => JSON.stringify(one) !== JSON.stringify(BUSY))], [8, []]));
    // At once, and not after a while in a queue.
    assert.ok(some.slowest() < SLACK, `${some.slowest()} ms`);
    // What needs no host, what another host is asked for, and what the door knows already.
    assert.deepEqual(await soon(it, [get('/v1/hosts'), get('/v1/grants'), reads(OVER), part(OVER), reads(OLD), wants(OVER), reads(other), declares(other), sleeps(other), wakes(other)]), Array(10).fill(200));
    return some;
  };
  const declared = await waiting(times(60, () => declares(0)), 67);
  assert.equal(leaseIn(it, 0, 0).hostReads, 1, 'they share one read');
  await declared.done;
  assert.deepEqual(declared.said.slice(52).map(([status]) => status), Array(8).fill(502));
  // 40 leases and 24 outputs. Those that got no place have no read less.
  const read = await waiting([...times(40, (i) => reads(1 + i)), ...times(24, (i) => part(41 + i))], 68);
  assert.equal(times(64, (i) => leaseIn(it, 1 + i, 0).hostReads ?? 0).reduce((a, b) => a + b), 8);
  await read.done;
  // The places are free again, and 52 of the 60 did not count: with the 8 that waited, 52 more may come.
  it.hosts[0]!.dropped();
  const statuses: number[] = [];
  for (let i = 0; i < 53; i++) statuses.push((await tell(it, 0, from(declares(0)))).status);
  assert.deepEqual(statuses, [...Array(52).fill(200), 429]);
});

/** A request for a free route whose body never ends: it holds one of the 64 places and waits for no host. */
async function holds(t: { after(f: () => void): void }, it: Town): Promise<() => void> {
  const { port, hostname } = new URL(it.doors[0]!.url);
  const socket = connect(Number(port), hostname);
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write('POST /v1/grants HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"a":');
  return () => socket.destroy();
}

test('two silent hosts keep nobody from a third, and with every kind of wait full 8 of the 64 places are free, and all are after it', { skip, timeout: 300_000 }, async (t) => {
  // Of each of the first four hosts 20 homes and 8 jobs. The last two answer.
  const it = await withLeases([...times(4, (k) => [...times(20, () => home(k)), ...times(8, () => job(k))]).flat(), home(4), home(4), job(4), ...times(6, (i) => ({ ...home(4 + (i % 2), { homeId: homeOf(i) }), more: { homeId: homeOf(i), ticksPaidByRenter: 24 } }))], { hosts: 6, doors: ['rattle'], files: (it) => ({ [HOSTS_FILE]: hostsFile(it.hosts.map((_, k) => recordOf(it, k))) }) });
  const [HOME, JOB, LISTED] = [112, 114, 115];
  for (const k of [0, 1, 2, 3]) hang(it, k);
  const all = (k: number): Sent[] => [...times(10, (i) => sleeps(k * 28 + i)), ...times(20, (i) => reads(k * 28 + i)), ...times(8, (i) => wants(k * 28 + 20 + i))];
  const [first, second] = [0, 1].map((k) => sending(it, all(k)));
  await sleep(2000);
  assert.deepEqual([first!.waiting(), second!.waiting()], [4 + 8 + 4, 4 + 8 + 4]);
  assert.deepEqual(await soon(it, [sleeps(HOME), wakes(HOME), reads(HOME), declares(HOME), reads(JOB), get('/v1/hosts'), get('/v1/grants')]), Array(7).fill(200));
  // The offers, whose hosts are asked anew, hosts that register, whose names nobody answers for, and the other two.
  const offers = sending(it, times(20, (i) => get(i % 2 ? '/v1/offers' : '/openapi.json')));
  const hosts = sending(it, times(20, (i) => registers(`https://silent${i}.example`)));
  // And the cards of homes that never come: of six, two at each host wait.
  it.card = () => {};
  const cards = sending(it, times(6, (i) => lists(LISTED + i)));
  await sleep(500);
  assert.deepEqual([cards.waiting(), cards.said], [CARDS, [BUSY, BUSY]]);
  const more = [sending(it, [2, 3].flatMap(all))];
  await sleep(2500);
  const waiting = [first!, second!, ...more, cards, offers, hosts].map((one) => one.waiting());
  assert.deepEqual([waiting.reduce((a, b) => a + b), waiting.at(-2), waiting.at(-1)], [SLEEPS + READS + CARDS + OUTPUTS + OFFERS + REGISTERS, OFFERS, REGISTERS]);
  // Eight are left, and no more.
  const held = await Promise.all(times(7, () => holds(t, it)));
  await sleep(300);
  assert.equal((await tell(it, 0, from(get('/v1/grants')))).status, 200);
  held.push(await holds(t, it));
  await sleep(300);
  assert.deepEqual(Object.values(await tell(it, 0, from(get('/v1/grants')))).slice(0, 1), [503]);
  assert.equal((await tell(it, 0, from(get('/v1/hosts')))).status, 200);
  for (const end of held) end();
  await Promise.all([first!, second!, ...more, cards, offers, hosts].map((one) => one.done));
  // All is free: as many wait again.
  const again = [sending(it, times(20, (i) => registers(`https://silent${20 + i}.example`))), sending(it, times(4, all).flat())];
  await sleep(3500);
  assert.deepEqual(again.map((one) => one.waiting()), [REGISTERS, SLEEPS + READS + OUTPUTS]);
  for (const k of [0, 1, 2, 3]) it.hosts[k]!.dropped();
  await Promise.all(again.map((one) => one.done));
});

test('a call that finds no place is not counted: the lease still has its 12 sleeps and wakes, and the host may still register', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases(times(5, () => home(0)), { hosts: 2, doors: ['rattle'] });
  hang(it, 0, isSleep);
  const four = sending(it, times(4, (i) => sleeps(i)));
  const two = sending(it, times(2, (i) => registers(`https://silent${i}.example`)));
  await sleep(1000);
  assert.deepEqual([four.waiting(), two.waiting()], [4, 2]);
  for (let i = 0; i < 15; i++) {
    const { status, body } = await tell(it, 0, i % 2 ? wakes(4) : sleeps(4));
    assert.deepEqual([status, body], BUSY);
  }
  assert.deepEqual([leaseIn(it, 4, 0).slept, leaseIn(it, 4, 0).sleeping], [undefined, undefined]);
  const refused = await tell(it, 0, from(registers(it.hosts[1]!.url)));
  assert.deepEqual([refused.status, refused.body], BUSY);
  await Promise.all([four.done, two.done]);
  it.hosts[0]!.dropped();
  const statuses: number[] = [];
  for (let i = 0; i < 13; i++) statuses.push((await tell(it, 0, i % 2 ? wakes(4) : sleeps(4))).status);
  assert.deepEqual([statuses.slice(0, 12).filter((status) => status === 429 || status === 503), statuses[12]], [[], 429], statuses.join());
  assert.equal((await tell(it, 0, from(registers(it.hosts[1]!.url)))).status, 202);
});

test('a read that has no place gets the last answer, however old, but not that of a home that slept then', { skip, timeout: 300_000 }, async () => {
  const asleep = { startedAt: Date.now() - 1000, paidThrough: Date.now() + 1e8, sleep: { phase: 'asleep', hoursPerPaidHour: 12 } } as Partial<Lease>;
  const it = await withLeases([...times(11, () => home(0)), { ...home(0), more: { slept: true, sleeping: { slept: 0, since: Date.now() - 1000 } } as never, host: asleep }], { hosts: 1, doors: ['rattle'] });
  assert.deepEqual(await soon(it, [reads(10), reads(11)]), [200, 200]);
  const before = [10, 11].map((n) => leaseIn(it, n, 0).hostReads);
  await sleep(5500);
  hang(it, 0, isLease);
  const eight = sending(it, times(8, (i) => reads(i)));
  await sleep(1000);
  assert.equal(eight.waiting(), 8);
  assert.deepEqual(await soon(it, [reads(10), declares(10), reads(11)]), [200, 200, 503]);
  assert.deepEqual([10, 11].map((n) => leaseIn(it, n, 0).hostReads), before);
  await eight.done;
  it.hosts[0]!.dropped();
  assert.deepEqual(await soon(it, [reads(11)]), [200]);
});

test('who fetched an output for its receipt, and then joins one who looked before it came, is given the receipt all the same', { skip: noStrace, timeout: 240_000 }, async () => {
  const it = await withLeases([job(0)], { hosts: 1, doors: ['rattle'] });
  const door = it.doors[0]!;
  const file = join(door.dataDir, 'output', idOf(0), '0.json');
  await door.stop();
  // Each look for the part takes a second longer to say what it found.
  door.under = ['strace', '-f', '-o', '/dev/null', '-P', file, '-e', 'trace=openat', '-e', 'inject=openat:delay_exit=1000000'];
  await door.start();
  it.hosts[0]!.next('slow', ({ path }) => path.endsWith('/output/0'));
  const one = tell(it, 0, wants(0));
  // It looks twice, and its host takes 1.5 seconds. Half a second before that comes, the other looks.
  await sleep(3000);
  assert.equal(existsSync(file), false);
  const other = tell(it, 0, wants(0));
  const [a, b] = await Promise.all([one, other]);
  assert.deepEqual([a.status, b.status, a.body === b.body], [200, 200, true], `${a.body} ${b.body}`);
});

test('eight who open wait for a new list of offers, and six who read the offers still may, but no seventh', { skip, timeout: 120_000 }, async () => {
  const it = await withLeases([], { hosts: 1, doors: ['rattle'], files: (it) => ({ [HOSTS_FILE]: hostsFile([recordOf(it, 0)]) }) });
  hang(it, 0, ({ path }) => path === '/v1/offer');
  // Of an offer that there is not, so that the list is all they wait for.
  const opens = sending(it, times(8, () => ({ method: 'POST', path: '/v1/leases', body: { offerId: 'x', image: 'charter-job-fetch', urls: ['https://example.com/a'] } })));
  await sleep(500);
  assert.equal(opens.waiting(), 8, JSON.stringify(opens.said));
  const readers = sending(it, times(8, (i) => get(i % 2 ? '/v1/offers' : '/openapi.json')));
  await sleep(500);
  assert.deepEqual([opens.waiting(), readers.waiting(), readers.said], [8, OFFERS, [BUSY, BUSY]]);
  it.hosts[0]!.dropped();
  await Promise.all([opens.done, readers.done]);
  assert.deepEqual([opens.said.map(([status]) => status), readers.said.slice(2).map(([status]) => status)], [Array(8).fill(404), Array(6).fill(200)]);
});

test('a listing that finds no place is none of the six that a lease has in an hour', { skip, timeout: 120_000 }, async () => {
  const it = await withLeases(times(3, (i) => ({ ...home(0, { homeId: homeOf(i) }), more: { homeId: homeOf(i), ticksPaidByRenter: 24 } })), { doors: ['rattle'] });
  it.card = () => {};
  const one = sending(it, [0, 1].map((i) => lists(i)));
  await sleep(500);
  const third = async (): Promise<unknown> => { const { status, body } = await tell(it, 0, from(lists(2))); return [status, body]; };
  assert.deepEqual([one.waiting(), await third(), await third()], [2, BUSY, BUSY]);
  const said: number[] = [];
  for (let i = 0; i < 7; i++) said.push((await tell(it, 0, { ...lists(2), body: {} })).status);
  assert.deepEqual(said, [...Array(6).fill(400), 429]);
  await one.done;
  assert.deepEqual(one.said.map(([status]) => status), [422, 422]);
});

/** Asks for so many answers and takes none of them, with a small buffer of Linux, which Node can't ask for. */
const TAKES_NONE = `
import json, socket, sys, time
host, port = sys.argv[1], int(sys.argv[2])
held = []
for n, (count, head, body) in enumerate(json.load(sys.stdin)):
    for k in range(count):
        s = socket.socket()
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        s.connect((host, port))
        s.sendall(f'{head}\\r\\nX-Forwarded-For: 198.51.{90 + n}.{k}\\r\\n\\r\\n{body}'.encode())
        held.append(s)
print('all asked', flush=True)
time.sleep(600)
`;

test('while many take their time to read long answers, of the tools and of the list of hosts, a lease, the offers and the door itself are read as ever', { skip, timeout: 300_000 }, async (t) => {
  const many = times(4000, (i) => { const url = `https://h${i}.example`; return { ...recordOf({ hosts: [{ id: hostIdOf(url), url }] } as Town, 0), state: 'hidden' as const }; });
  const it = await withLeases([home(0)], { doors: ['rattle'], files: (it) => ({ [HOSTS_FILE]: hostsFile([recordOf(it, 0), ...many]) }) });
  assert.equal((await tell(it, 0, from(reads(0)))).status, 200);
  // Some 420 KB, so that all that are answered at once have room.
  const lists = JSON.stringify(times(50, (id) => ({ jsonrpc: '2.0', id, method: 'tools/list' })));
  const { hostname, port } = new URL(it.doors[0]!.url);
  const child = spawn('python3', ['-c', TAKES_NONE, hostname, port], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  child.stdin.end(JSON.stringify([
    [70, `POST /mcp HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${lists.length}`, lists],
    [20, 'GET /v1/hosts HTTP/1.1\r\nHost: a', ''],
  ]));
  await once(child.stdout, 'data');
  await sleep(2000);
  assert.deepEqual(await soon(it, [reads(0), get('/v1/offers'), get('/v1/door'), get('/v1/recent'), get('/v1/grants'), get('/agents')]), Array(6).fill(200));
  // Each of the two has places of its own, and one more is told so.
  assert.deepEqual(await soon(it, [get('/v1/hosts'), { method: 'POST', path: '/mcp', body: {} }]), [503, 503]);
});
