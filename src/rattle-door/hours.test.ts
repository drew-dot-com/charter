import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { asks, exact, idOf, isAsk, isPaid, isReport, journal, keysBetween, leaseIn, micro, openIn, paidCalls, sendTo, settles, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { LEDGER_FILE, skip } from './made.js';
import type { Town } from './town.js';

/** Paid hours of the Rattle door of which nobody could say at once how they ended, and what one host can do to those of others. */

/** Spent on the day after this one by UTC. The door counts such sums today and on that day (ledger.rt), so nothing changes here if midnight passes meanwhile. */
const spent = (micro: string) => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), micro } });
const unpaid = (it: Town): string => JSON.parse(readFileSync(join(it.doors[0]!.dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro;
const failed = (it: Town): number[] => JSON.parse(readFileSync(join(it.doors[0]!.dataDir, 'hosts.json'), 'utf8')).hosts.map((h: { leases: { hostFailed: number } }) => h.leases.hostFailed);
const close = (it: Town, n: number, k: number): void => { for (const store of it.hosts[k]!.leases) store.put({ ...store.get(idOf(n))!, state: 'closed', closedReason: 'missed_tick' }); };
const ends = (it: Town, n: number): any[] => { const all = journal(it, 'asked'); return all.filter((a) => a.end !== undefined && all.some((b) => b.n === a.n && b.leaseId === idOf(n))).map(({ n: _, ...end }) => end); };

test('the door finds out itself how an hour ended of which the key program did not tell, also when its lease is over by then', { skip, timeout: 600_000 }, async (t) => {
  // Of three such hours and what is spent already the day is full.
  const it = await withLeases([{}, { k: 1 }, { k: 2 }, { k: 3 }], { hosts: 4, doors: ['rattle'], files: () => spent('467000') });
  const { dataDir, url } = it.doors[0]!;
  const keys = await keysBetween(t, it, 0);
  const payments = [];
  for (let n = 0; n < 4; n++) payments.push(await exact(await asks(it, n)));
  // The first host does it and says nothing, and what the key program makes of that never comes. The others never get as far as the key program.
  it.hosts[0]!.next('lost', isPaid);
  let reports = 0;
  keys.how = (path) => ((isReport(path) && reports++ >= 1) || (isAsk(path) && reports > 1) ? 'lost' : 'pass');
  const first = await sendTo(it, 0, 0, 0, payments[0]);
  assert.deepEqual([first.status, first.body], [503, { error: 'retry_later' }]);
  keys.how = (path) => (isAsk(path) ? { status: 200, body: '{"a":1}' } : 'pass');
  const both = await Promise.all([1, 2].map((n) => sendTo(it, 0, n, 0, payments[n])));
  assert.deepEqual(both.map(({ status, body }) => [status, body.error]), [[503, 'retry_later'], [503, 'retry_later']]);
  assert.equal(openIn(it, 'asked').length, 3);
  // Their hosts close them, so no renter's try gets as far as the key program any more.
  for (const [n, k] of [[0, 0], [1, 1], [2, 2]] as const) close(it, n, k);
  for (const n of [0, 1, 2]) {
    await fetch(`${url}/v1/leases/${idOf(n)}`);
    const again = await fetch(`${url}/v1/leases/${idOf(n)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":0}' });
    assert.notEqual(again.status, 200);
  }
  assert.equal((await fetch(`${url}/v1/leases/${idOf(3)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":0}' })).status, 503, 'no room');
  // For the third the key program has a yes after all.
  const file = join(dataDir, 'key-answers.json');
  const kept = JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>;
  assert.deepEqual(kept.map(({ lease, done }) => [lease, done]), [[idOf(0), { cost: '10000', refused: 'no_answer' }]]);
  kept.push({ host: it.hosts[2]!.id, lease: idOf(2), index: 0, at: Date.now(), done: { cost: '12000', result: { paidIntervals: 1, paidThrough: Date.now() + 3_600_000, duplicate: false } }, booked: '12000' });
  writeFileSync(`${file}.t`, JSON.stringify(kept));
  renameSync(`${file}.t`, file);
  const [asked, called] = [keys.asked.filter(isAsk).length, paidCalls(it, 0)];
  keys.how = () => 'pass';
  for (const until = Date.now() + 200_000; openIn(it, 'asked').length > 0; await sleep(500)) assert.ok(Date.now() < until, JSON.stringify(openIn(it, 'asked')));
  await sleep(500);
  await inTime(() => assert.deepEqual([0, 1, 2].map((n) => ends(it, n)), [[{ end: 'booked', cost: '10000' }], [{ end: 'not_paid' }], [{ end: 'booked', cost: '12000' }]]));
  const leases = [0, 1, 2].map((n) => { const l = leaseIn(it, n, 0); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.nextIndex, l.stopped, micro(l.losses)]; });
  assert.deepEqual(leases, [[0, 0, 0, true, '10000'], [0, 0, 0, false, '0'], [1, 0, 1, false, '0']]);
  // The first is its host's loss, and the third the door's own spending.
  assert.equal(unpaid(it), '479000');
  // Of the second there is none in the file, so the key program was asked once more how it ended, in a way that pays nothing.
  assert.deepEqual([keys.asked.filter(isAsk).length, paidCalls(it, 0), settles(it, 0)], [asked + 1, called, 0], 'no host was paid anew');
  assert.equal((await sendTo(it, 0, 3, 0, await exact(await asks(it, 3)))).status, 200, 'there is room again');
});

test('one host that hangs has one hour under way at a time, and holds up no other host', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([...Array.from({ length: 20 }, () => ({})), { k: 1 }], { hosts: 2, doors: ['rattle'], files: () => spent('475000'), settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  const payments = await Promise.all(Array.from({ length: 21 }, async (_, n) => exact(await asks(it, n))));
  for (let i = 0; i < 20; i++) it.hosts[0]!.next('hang', isPaid);
  const early: number[] = [];
  const began = Date.now();
  const all = Array.from({ length: 20 }, (_, n) => sendTo(it, 0, n, 0, payments[n]).then((said) => { if (Date.now() - began < 10_000) early.push(n); return said; }));
  await sleep(5000);
  // One is at its host, 8 wait, and 11 were sent away with nothing done.
  assert.equal(early.length, 11);
  assert.equal(openIn(it, 'asked').length, 1);
  const other = await sendTo(it, 0, 20, 0, payments[20]);
  assert.deepEqual([other.status, other.body.error], [200, undefined]);
  assert.ok(other.ms < 3000, `${other.ms} ms`);
  const said = await Promise.all(all);
  t.diagnostic(JSON.stringify(said.map(({ status, body, ms }) => `${status} ${body.error ?? ''} ${Math.round(ms / 1000)} s`).sort()));
  for (const n of early) assert.deepEqual([said[n]!.status, said[n]!.body], [503, { error: 'retry_later' }]);
  assert.ok(said.every(({ ms }) => ms < 180_000));
  assert.deepEqual(openIn(it, 'asked'), []);
  // A payment that was sent away was not used.
  it.hosts[0]!.dropped();
  const n = early[0]!;
  const again = await sendTo(it, 0, n, 0, payments[n]);
  assert.notEqual(again.body.error, 'payment_reused');
  assert.ok([200, 503].includes(again.status), JSON.stringify(again.body));
});

test('more ticks at one slow host than fit into the wait: those whose turn does not come cost nothing, and their payments are good still', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases(Array.from({ length: 6 }, () => ({})), { doors: ['rattle'], settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  // The channel is open then, and the host has 30 seconds for each.
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
  const payments = [];
  for (let n = 1; n < 6; n++) payments.push(await exact(await asks(it, n)));
  for (let i = 0; i < 5; i++) it.hosts[0]!.next('hang', isPaid);
  const all = [];
  for (const [i, payment] of payments.entries()) {
    all.push(sendTo(it, 0, i + 1, 0, payment));
    await sleep(300);
  }
  const said = await Promise.all(all);
  t.diagnostic(JSON.stringify(said.map(({ status, body, ms }) => `${status} ${body.error} ${Math.round(ms / 1000)} s`)));
  assert.deepEqual(said.map(({ status, body }) => `${status} ${body.error}`), [...Array(3).fill('502 host_timeout'), ...Array(2).fill('503 retry_later')]);
  for (const { ms } of said.slice(3)) assert.ok(ms > 79_000 && ms < 85_000, `${ms} ms`);
  assert.deepEqual([openIn(it, 'asked'), journal(it, 'asked').filter(({ end }) => end === undefined).length], [[], 4], 'nobody was asked for the last two');
  assert.deepEqual([4, 5].map((n) => { const l = leaseIn(it, n, 0); return [l.nextIndex, l.stopped, micro(l.losses)]; }), Array(2).fill([0, false, '0']));
  it.hosts[0]!.dropped();
  for (const n of [4, 5]) assert.equal((await sendTo(it, 0, n, 0, payments[n - 1])).status, 200);
});

test('the key program is killed after the host said yes, and before it hears of it', { skip, timeout: 600_000 }, async (t) => {
  // The first hour at a host carries a deposit, and the next one a voucher.
  const it = await withLeases([{}, { k: 1 }], { hosts: 2, doors: ['rattle'] });
  const door = it.doors[0]!;
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
  for (const [n, index] of [[0, 1], [1, 0]] as const) {
    let killed: Promise<void> | undefined;
    it.hosts[n]!.next('leave', (call) => {
      // It dies while the host does what it was paid for.
      if (isPaid(call)) killed ??= door.keys!.stop('SIGKILL').then(() => sleep(3000)).then(() => door.keys!.start());
      return false;
    });
    const payment = await exact(await asks(it, n, index));
    const { status, body } = await sendTo(it, 0, n, index, payment);
    await killed;
    it.hosts[n]!.dropped();
    const l = leaseIn(it, n, 0);
    const host = it.hosts[n]!.leases[0]!.get(idOf(n))!;
    t.diagnostic(JSON.stringify({ n, index, status, body, door: [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)], host: host.paidIntervals, failed: failed(it) }));
    assert.deepEqual([status, l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)], [200, index + 1, index + 1, false, '0']);
    assert.equal(host.paidIntervals, index + 1);
    assert.equal(failed(it)[n], 0);
    assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling')], [[], []]);
    // The next hour is as any other.
    await sleep(6000);
    const next = await sendTo(it, 0, n, index + 1, await exact(await asks(it, n, index + 1)));
    assert.deepEqual([next.status, next.body.error], [200, undefined]);
  }
  t.diagnostic(`unpaid ${(() => { try { return unpaid(it); } catch { return '0'; } })()}`);
  const res = await new Promise<string>((resolve, reject) => {
    void import('node:http').then(({ request }) => request({ socketPath: door.keys!.socket, path: '/v1/books', method: 'GET' }, (r) => {
      let text = '';
      r.on('data', (d) => (text += String(d))).on('end', () => resolve(text));
    }).on('error', reject).end());
  });
  t.diagnostic(res);
  const charged = (JSON.parse(res) as { hosts: Array<{ hostId: string; charged: string }> }).hosts;
  // 3 hours at 10000 and 2 at 11000: no host has more than its price for each.
  assert.deepEqual(it.hosts.map(({ id }) => charged.find(({ hostId }) => hostId === id)!.charged), ['30000', '22000']);
  assert.equal(settles(it, 0), 5);
});
