import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateKeyToAccount } from 'viem/accounts';
import { SLACK } from '../rattle-base/serve.js';
import { asks, exact, isPaid, openIn, paidCalls, sendTo, settles, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { both, hostsFile, recordOf, skip } from './made.js';
import { asksRent, FETCH, isOpen, ledgerOf, offerId, opens, rentAt, standOf } from './rents.js';
import type { Call, Town } from './town.js';

/** The places for paid requests that opens and rents take from the paid hours of others. */

type Said = { status: number; body: any; ms: number };
const FILES = { 'asked.jsonl': '', 'settling.jsonl': '' };
/** No host is hidden for what it costs the door. */
const PATIENT = { CHARTER_HOST_DAILY_LOSS: '100000000' };
const LATER = [503, { error: 'retry_later' }];
const isOffer = ({ path }: Call): boolean => path === '/v1/offer';
const wordsOf = ({ status, body }: Said): unknown[] => [status, body];
const slowest = (all: Said[]): number => Math.max(...all.map(({ ms }) => ms));
const payer = (n: number): ReturnType<typeof privateKeyToAccount> => privateKeyToAccount(`0x${(n + 1).toString(16).padStart(2, '0').repeat(32)}`);

async function openAt(it: Town, offerId: string, from: string): Promise<Said> {
  const began = performance.now();
  const res = await fetch(`${it.doors[0]!.url}/v1/leases`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ offerId, ...FETCH }) });
  return { status: res.status, body: await res.json(), ms: performance.now() - began };
}
/** Ticks at one host, each of a lease of its own and paid already. */
async function ticksOf(it: Town, leases: number[], index = 0): Promise<() => Promise<Said[]>> {
  const paid = await Promise.all(leases.map(async (n) => [n, await exact(await asks(it, n, index))] as const));
  return () => Promise.all(paid.map(([n, payment]) => sendTo(it, 0, n, index, payment)));
}
const until = async (is: () => boolean, what: string): Promise<void> => {
  for (const end = Date.now() + 20_000; !is(); await sleep(20)) assert.ok(Date.now() < end, what);
};

test('thirty opens from three addresses at a host that hangs: 8 are asked, the others count for nothing, and the paid hours at another host go on as without them', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases(Array.from({ length: 6 }, () => ({ k: 1 })), { hosts: 4, doors: ['rattle'], files: () => FILES, settings: PATIENT });
  // The first one at a host carries a deposit, so that it is not measured.
  const alone = await (await ticksOf(it, [0, 1, 2, 3, 4, 5]))();
  const undisturbed = await (await ticksOf(it, [0, 1, 2, 3, 4, 5], 1))();
  const [beside, required] = [await ticksOf(it, [0, 1, 2, 3, 4, 5], 2), await asksRent(it, { ...FETCH, offerId: offerId(it, 2) })];
  const payment = await exact(required);
  for (let i = 0; i < 30; i++) it.hosts[0]!.next('hang', isOpen);
  const said = Array.from({ length: 30 }, (_, n) => openAt(it, offerId(it), `203.0.113.${n % 3}`));
  await until(() => opens(it, 0) >= 8, 'eight are asked');
  await sleep(1000);
  const during = await beside();
  assert.deepEqual([alone, undisturbed, during].map((all) => all.map(({ status, body }) => [status, body.error])), [0, 1, 2].map(() => Array.from({ length: 6 }, () => [200, undefined])));
  t.diagnostic(`the slowest of 6 ticks: ${Math.round(slowest(undisturbed))} ms alone, ${Math.round(slowest(during))} ms beside the opens`);
  // The host that hangs has 30 seconds.
  assert.ok(slowest(during) < slowest(undisturbed) + SLACK);
  // A rent has no place either, and its payment stays good.
  assert.deepEqual(wordsOf(await rentAt(it, 0, { ...FETCH, offerId: offerId(it, 2) }, payment)), LATER);
  const all = await Promise.all(said);
  it.hosts[0]!.dropped();
  const [asked, sent] = [all.filter(({ ms }) => ms > 5000), all.filter(({ ms }) => ms <= 5000)];
  assert.deepEqual([asked.length, opens(it, 0), sent.map(wordsOf)], [8, 8, Array.from({ length: 22 }, () => LATER)]);
  assert.ok(asked.every(({ status }) => status === 502));
  const again = await rentAt(it, 0, { ...FETCH, offerId: offerId(it, 2) }, payment);
  assert.deepEqual([again.status, again.body.error], [200, undefined]);
  // Of the thirty of the door 9 are used, and of the ten of an address only those that were asked for it.
  let left = 21;
  for (const n of [0, 1, 2]) {
    const mine = 10 - all.filter((one, i) => i % 3 === n && one.ms > 5000).length;
    for (let i = 0; i < mine && left > 0; i++, left--) assert.deepEqual([n, i, (await openAt(it, offerId(it, 2 + (left % 2)), `203.0.113.${n}`)).status], [n, i, 200]);
  }
  assert.equal(left, 0);
  assert.deepEqual(wordsOf(await openAt(it, offerId(it, 2), '203.0.113.9')), [503, { error: 'capacity' }]);
});

test('thirty opens that wait for a list of offers, of no offer that there is: 8 wait, and the paid hours go on as without them', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases(Array.from({ length: 6 }, () => ({ k: 1 })), { hosts: 2, doors: ['rattle'], files: (it) => ({ ...FILES, 'hosts.json': hostsFile([recordOf(it, 0), recordOf(it, 1)]) }), settings: PATIENT });
  assert.ok((await (await ticksOf(it, [0, 1, 2, 3, 4, 5]))()).every(({ status }) => status === 200));
  const undisturbed = await (await ticksOf(it, [0, 1, 2, 3, 4, 5], 1))();
  const beside = await ticksOf(it, [0, 1, 2, 3, 4, 5], 2);
  it.hosts[0]!.next('hang', isOffer);
  const said = Array.from({ length: 30 }, (_, n) => openAt(it, 'x', `203.0.113.${n % 3}`));
  await until(() => it.hosts[0]!.calls.some(isOffer), 'the host is asked');
  await sleep(1000);
  const during = await beside();
  assert.deepEqual([undisturbed, during].map((all) => all.map(({ status, body }) => [status, body.error])), [0, 1].map(() => Array.from({ length: 6 }, () => [200, undefined])));
  t.diagnostic(`the slowest of 6 ticks: ${Math.round(slowest(undisturbed))} ms alone, ${Math.round(slowest(during))} ms beside the opens`);
  assert.ok(slowest(during) < slowest(undisturbed) + SLACK);
  const all = await Promise.all(said);
  const waited = all.filter(({ ms }) => ms > 5000);
  assert.deepEqual(waited.map(wordsOf), Array.from({ length: 8 }, () => [404, { error: 'not_found' }]));
  assert.deepEqual(all.filter((one) => !waited.includes(one)).map(wordsOf), Array.from({ length: 22 }, () => LATER));
});

test('ticks that wait, opens and rents share 16 places, and a rent that waits for its turn has one of them', { skip, timeout: 600_000 }, async () => {
  // At host 0 the opens hang. Hosts 1 to 3 have a tick each that hangs, and nobody waits for host 4.
  const it = await withLeases([{ k: 1 }, { k: 2 }, { k: 3 }, ...Array.from({ length: 9 }, (_, n) => ({ k: 2 + (n % 2) })), { k: 4 }], { hosts: 5, doors: ['rattle'], files: () => FILES, settings: PATIENT });
  // One hour before, so that the one that hangs brings no deposit, for which the next one would have to wait.
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
  const index = (n: number): number => (n === 0 ? 1 : 0);
  const payments = await Promise.all(Array.from({ length: 13 }, async (_, n) => exact(await asks(it, n, index(n)))));
  const rent = { ...FETCH, offerId: offerId(it, 1) };
  const rented = await exact(await asksRent(it, rent));
  for (const host of it.hosts.slice(1, 4)) host.next('hang', isPaid);
  for (let i = 0; i < 7; i++) it.hosts[0]!.next('hang', isOpen);
  const over: number[] = [];
  const send = (n: number): Promise<Said> => sendTo(it, 0, n, index(n), payments[n]).then((said) => { over.push(n); return said; });
  const all: Promise<Said>[] = [0, 1, 2].map(send);
  await until(() => paidCalls(it, 0) === 4, 'three are at a host');
  const waits = rentAt(it, 0, rent, rented);
  await until(() => opens(it, 0) === 1, 'the rent has its lease');
  const opened = Array.from({ length: 7 }, (_, n) => openAt(it, offerId(it), `203.0.113.${n}`));
  await until(() => opens(it, 0) === 8, 'seven opens are at their host');
  for (let n = 3; n < 11; n++) all.push(send(n));
  await sleep(2000);
  assert.deepEqual(over, [], 'eight ticks wait');
  // One more of each: a tick at a host that has a line, and an open.
  assert.deepEqual(wordsOf(await send(11)), LATER);
  assert.deepEqual(wordsOf(await openAt(it, offerId(it, 4), '203.0.113.99')), LATER);
  // A host with no line takes a tick.
  const other = await send(12);
  assert.deepEqual([other.status, other.body.error], [200, undefined]);
  assert.ok(other.ms < 3000, `${other.ms} ms`);
  await Promise.all([...all, ...opened]);
  const last = await waits;
  assert.deepEqual([last.status, last.body.error], [200, undefined]);
  // Each place is free again.
  assert.equal((await openAt(it, offerId(it, 4), '203.0.113.98')).status, 200);
});

test('sixteen ticks that wait leave no place for an open or a rent', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases(Array.from({ length: 20 }, (_, n) => ({ k: n % 4 })), { hosts: 5, doors: ['rattle'], files: () => FILES, settings: PATIENT });
  const payments = await Promise.all(Array.from({ length: 20 }, async (_, n) => exact(await asks(it, n))));
  const rent = { ...FETCH, offerId: offerId(it, 4) };
  const rented = await exact(await asksRent(it, rent));
  for (const host of it.hosts.slice(0, 4)) host.next('hang', isPaid);
  const all = payments.slice(0, 4).map((payment, n) => sendTo(it, 0, n, 0, payment));
  await until(() => paidCalls(it, 0) === 4, 'four are at a host');
  for (let n = 4; n < 20; n++) all.push(sendTo(it, 0, n, 0, payments[n]));
  await sleep(2000);
  assert.deepEqual(wordsOf(await openAt(it, offerId(it, 4), '203.0.113.1')), LATER);
  assert.deepEqual(wordsOf(await rentAt(it, 0, rent, rented)), LATER);
  assert.equal(opens(it, 0), 0);
  await Promise.all(all);
  const again = await rentAt(it, 0, rent, rented);
  assert.deepEqual([again.status, again.body.error], [200, undefined]);
});

test('a rent whose host has a full line: its lease is there, nobody is paid for it, and the payment is good still', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases(Array.from({ length: 9 }, () => ({})), { doors: ['rattle'], files: () => FILES, settings: PATIENT });
  // As above.
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
  const payments = await Promise.all(Array.from({ length: 9 }, async (_, n) => exact(await asks(it, n, n === 0 ? 1 : 0))));
  const rent = { ...FETCH, offerId: offerId(it) };
  const rented = await exact(await asksRent(it, rent), payer(1));
  it.base.chains[0]!.balances.set(payer(1).address.toLowerCase(), 1_000_000n);
  it.hosts[0]!.next('hang', isPaid);
  const all = [sendTo(it, 0, 0, 1, payments[0])];
  await until(() => paidCalls(it, 0) === 2, 'one is at the host');
  for (let n = 1; n < 9; n++) all.push(sendTo(it, 0, n, 0, payments[n]));
  await sleep(2000);
  const said = await rentAt(it, 0, rent, rented);
  const lease = ledgerOf(it, 0).at(-1)!;
  assert.deepEqual(wordsOf(said), [503, { error: 'retry_later', leaseId: lease.leaseId }]);
  assert.ok(said.ms < 3000, `${said.ms} ms`);
  assert.deepEqual([ledgerOf(it, 0).length, standOf(lease), opens(it, 0), paidCalls(it, 0), settles(it, 0), openIn(it, 'asked').length], [10, [0, 0, false, '0', undefined], 1, 2, 1, 1]);
  assert.deepEqual((await Promise.all(all)).map(({ status }) => status), [502, ...Array.from({ length: 8 }, () => 200)]);
  const again = await rentAt(it, 0, rent, rented);
  assert.deepEqual([again.status, again.body.error, again.body.leaseId === lease.leaseId], [200, undefined, false]);
  assert.deepEqual([ledgerOf(it, 0).length, standOf(ledgerOf(it, 0).at(-1)!), standOf(ledgerOf(it, 0).at(-2)!)], [11, [1, 1, false, '0', undefined], [0, 0, false, '0', undefined]]);
});

test('who asks for the price waits for a new list of offers, also beside more who read them for nothing than may wait, and has the terms once there is one', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: (it) => ({ 'hosts.json': hostsFile([recordOf(it, 0)]) }) });
  const ask = (n = 1): Promise<unknown[]> => fetch(`${it.doors[0]!.url}/v1/rent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${n}` }, body: JSON.stringify(FETCH) }).then(async (res) => [res.status, res.status === 402 ? {} : await res.json()]);
  it.hosts[0]!.next('hang', isOffer);
  let read = 0;
  let priced = 0;
  const lists = Array.from({ length: 20 }, (_, n) => fetch(`${it.doors[0]!.url}/v1/offers`, { headers: { 'x-forwarded-for': `203.0.114.${n}` } }).then((res) => res.json()).then(() => { read++; }));
  await until(() => it.hosts[0]!.calls.some(isOffer), 'the host is asked');
  await sleep(1000);
  const prices = Array.from({ length: 8 }, (_, n) => ask(n + 2).then(() => { priced++; }));
  await sleep(1000);
  await inTime(() => assert.deepEqual([read, priced], [14, 0]));
  await Promise.all([...lists, ...prices]);
  // The host counts as away until a minute has gone by.
  await sleep(61_000);
  assert.deepEqual(await ask(), [402, {}]);
});
