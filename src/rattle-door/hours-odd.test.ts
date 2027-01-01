import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DoorLease } from '../door/ledger.js';
import { hostIdOf } from '../door/hosts.js';
import { askJson } from './ask.js';
import { fromHere, sameAnswers } from './both.js';
import { asks, exact, idOf, isPaid, journal, keysBetween, leaseIn, micro, openIn, paid, paidCalls, sendTo, settles, seconds, signed, tickOf, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { get, LEDGER_FILE, skip } from './made.js';
import { channelOf, configOf } from './paying.js';
import { RENTER, type Call, type Town } from './town.js';

/** The rare ways of a paid hour, each beside the door in TypeScript where that has it. */

const stateOf = (it: Town, n: number, door: number): unknown[] => { const l = leaseIn(it, n, door); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)]; };
const failed = (it: Town, door: number): number[] => JSON.parse(readFileSync(join(it.doors[door]!.dataDir, 'hosts.json'), 'utf8')).hosts.map((h: { leases: { hostFailed: number } }) => h.leases.hostFailed);
const unpaid = (it: Town, door: number): string => { try { return JSON.parse(readFileSync(join(it.doors[door]!.dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro; } catch { return '0'; } };
const nothing = [0, 0, false, '0'];

test('the lease is read once more before its host is paid: one that ended by then, or that the host does not tell of, is not paid', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{ ticks: 1 }, { ticks: 1 }, { k: 1 }, { k: 2 }, { k: 3 }], { hosts: 4 });
  const reads = (n: number) => ({ method, path }: Call): boolean => method === 'GET' && path === `/v1/leases/${idOf(n)}`;
  // Both doors saw them run, a moment ago.
  await sameAnswers(it, [0, 1, 2, 3, 4].map((n) => get(`/v1/leases/${idOf(n)}`)));
  for (const [n, state] of [[0, 'done'], [1, 'closed']] as const) for (const store of it.hosts[0]!.leases) store.put({ ...store.get(idOf(n))!, state, ...(state === 'closed' ? { closedReason: 'missed_tick' as const } : {}) });
  for (const { calls } of it.hosts) calls.length = 0;
  await sameAnswers(it, [paid(0, 1), paid(1, 1)]);
  assert.deepEqual(it.hosts[0]!.calls.filter(({ door }) => door === 1).map(({ method, path }) => `${method} ${path}`), [0, 1].map((n) => `GET /v1/leases/${idOf(n)}`), 'one fresh read each, and no tick');
  it.hosts[1]!.next('hang', reads(2));
  it.hosts[2]!.next({ status: 500, body: { error: 'internal' } }, reads(3));
  it.hosts[3]!.next('leave', reads(4));
  await sameAnswers(it, [paid(2), paid(3), paid(4)], [], { settleMs: 40_000 });
  for (const door of [0, 1]) {
    assert.deepEqual([0, 1].map((n) => stateOf(it, n, door)), [[1, 1, false, '0'], [1, 1, false, '0']]);
    assert.deepEqual([2, 3, 4].map((n) => stateOf(it, n, door)), [nothing, nothing, nothing]);
    assert.deepEqual([paidCalls(it, door), settles(it, door)], [0, 0]);
  }
  assert.deepEqual(failed(it, 1), failed(it, 0));
  // A good one is read once, and then paid.
  for (const { calls } of it.hosts) calls.length = 0;
  await sameAnswers(it, [paid(3)]);
  assert.deepEqual(it.hosts[2]!.calls.filter(({ door }) => door === 1).map(({ method, path }) => `${method} ${path.replace(idOf(3), 'x')}`), ['GET /v1/leases/x', 'POST /v1/leases/x/ticks', 'POST /v1/leases/x/ticks']);
});

test('a host whose answer to that read is no JSON: nobody is paid, and the other door calls it its own fault', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}]);
  it.hosts[0]!.next({ status: 200, raw: 'no JSON' }, ({ method, path }) => method === 'GET' && path === `/v1/leases/${idOf(0)}`);
  const required = await asks(it, 0);
  const said = [];
  for (const door of [0, 1]) said.push(await sendTo(it, door, 0, 0, await exact(required)));
  assert.deepEqual(said.map(({ status, body }) => [status, body.error]), [[500, 'internal'], [502, 'host_unreachable']]);
  for (const door of [0, 1]) assert.deepEqual([stateOf(it, 0, door), paidCalls(it, door), settles(it, door)], [nothing, 0, 0]);
});

test('a host whose name has no address: nobody is paid, and nothing is held against it', { skip, timeout: 300_000 }, async () => {
  const url = 'https://nobody.invalid';
  const it = await withLeases([{}], { doors: ['rattle'] });
  await it.doors[0]!.stop();
  const file = join(it.doors[0]!.dataDir, LEDGER_FILE);
  const all = JSON.parse(readFileSync(file, 'utf8')) as DoorLease[];
  Object.assign(all[0]!, { offerId: `${hostIdOf(url)}:town`, offer: { ...all[0]!.offer, hostId: hostIdOf(url), url } });
  writeFileSync(file, JSON.stringify(all));
  await it.doors[0]!.start();
  await sleep(1000);
  const { status, body } = await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  assert.deepEqual([status, body, stateOf(it, 0, 0), settles(it, 0)], [502, { error: 'host_unreachable' }, nothing, 0]);
  assert.equal(existsSync(join(it.doors[0]!.dataDir, 'asked.jsonl')) && openIn(it, 'asked').length > 0, false);
});

test("a host's yes that cannot be written: one hour at one price, nothing is settled, and the next hour is as any other", { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}], { doors: ['rattle'] });
  const { dataDir } = it.doors[0]!;
  // Where the ledger writes its new self first.
  const inTheWay = join(dataDir, `${LEDGER_FILE}.tmp-rt`);
  const other = await exact(await asks(it, 1));
  it.hosts[0]!.next('leave', (call) => {
    if (isPaid(call) && !existsSync(inTheWay)) mkdirSync(join(inTheWay, 'x'), { recursive: true });
    return false;
  });
  const first = await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  it.hosts[0]!.dropped();
  assert.deepEqual([first.status, first.body, stateOf(it, 0, 0), paidCalls(it, 0), settles(it, 0)], [503, { error: 'retry_later' }, nothing, 1, 0]);
  // Until it is written no host is paid.
  const second = await sendTo(it, 0, 1, 0, other);
  assert.deepEqual([second.status, second.body, paidCalls(it, 0)], [503, { error: 'retry_later' }, 1]);
  rmSync(inTheWay, { recursive: true });
  for (const until = Date.now() + 15_000; leaseIn(it, 0, 0).ticksPaidToHost === 0; await sleep(100)) assert.ok(Date.now() < until);
  await sleep(200);
  await inTime(() => assert.deepEqual([stateOf(it, 0, 0), unpaid(it, 0), openIn(it, 'asked'), settles(it, 0)], [[1, 0, false, '0'], '10000', [], 0]));
  // The first paid hour of a home pins it to its host, also when it is written later.
  const homes = JSON.parse(readFileSync(join(dataDir, 'hosts.json'), 'utf8')).homes as Record<string, unknown>;
  assert.deepEqual(Object.keys(homes), [leaseIn(it, 0, 0).homeId]);
  assert.equal((await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)))).status, 200);
  // The line of that hour says how many the renter had paid, and not how many there were.
  assert.deepEqual(journal(it, 'settling').filter(({ end }) => end === undefined).map(({ index, paidBefore }) => [index, paidBefore]), [[1, 0]]);
  assert.deepEqual([stateOf(it, 0, 0), unpaid(it, 0), settles(it, 0)], [[2, 1, false, '0'], '10000', 1]);
  assert.equal((await sendTo(it, 0, 1, 0, other)).status, 200, 'its payment was not used');
});

test('while settling.jsonl cannot be written no host is paid, but for the hour that finds it out', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}, {}], { doors: ['rattle'] });
  const file = join(it.doors[0]!.dataDir, 'settling.jsonl');
  if (existsSync(file)) rmSync(file);
  mkdirSync(join(file, 'x'), { recursive: true });
  const payments = [];
  for (const n of [0, 1, 2]) payments.push(await exact(await asks(it, n)));
  const first = await sendTo(it, 0, 0, 0, payments[0]);
  assert.deepEqual([first.status, stateOf(it, 0, 0), unpaid(it, 0)], [503, [1, 0, false, '0'], '10000']);
  for (const n of [1, 2]) {
    const { status, body } = await sendTo(it, 0, n, 0, payments[n]);
    assert.deepEqual([status, body, paidCalls(it, 0), unpaid(it, 0)], [503, { error: 'retry_later' }, 1, '10000']);
  }
  rmSync(file, { recursive: true });
  for (const n of [1, 2]) assert.equal((await sendTo(it, 0, n, 0, payments[n])).status, 200);
  assert.deepEqual([paidCalls(it, 0), settles(it, 0), unpaid(it, 0)], [3, 2, '10000']);
});

test('the question of a settlement that does not go out is asked again, and settles once; one that never does is a loss', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, {}], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  // Without the key program there is no pass for Coinbase. The first one is for `verify`.
  let passes = 0;
  keys.how = (path) => (path === '/v1/coinbase' && passes++ >= 1 && passes <= 3 ? 'leave' : 'pass');
  const first = await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  assert.deepEqual([first.status, stateOf(it, 0, 0), passes, settles(it, 0), openIn(it, 'settling')], [200, [1, 1, false, '0'], 4, 1, []]);
  passes = 0;
  keys.how = (path) => (path === '/v1/coinbase' && passes++ >= 1 ? 'leave' : 'pass');
  const second = await sendTo(it, 0, 1, 0, await exact(await asks(it, 1), RENTER, { validBefore: String(seconds() + 125) }));
  t.diagnostic(`${Math.round(second.ms / 1000)} s, ${passes} times`);
  assert.deepEqual([second.status, stateOf(it, 1, 0), leaseIn(it, 1, 0).lossKind, settles(it, 0), openIn(it, 'settling')], [402, [1, 0, true, '10000'], 'settle_failed_transient', 1, []]);
  assert.ok(second.ms > 110_000 && second.ms < 135_000 && passes > 30);
});

test('the door has no money for a host, or a deposit there is undecided: 503 capacity, and nothing is held against the host', { skip, timeout: 600_000 }, async () => {
  const none = await withLeases([{}], { settings: { CHARTER_HOST_CAPITAL_CAP: '100000' } });
  await sameAnswers(none, [paid(0), paid(0)]);
  const it = await withLeases([{}, {}]);
  it.hosts[0]!.next('hang', isPaid);
  await sameAnswers(it, [paid(0)]);
  const before = [0, 1].map((door) => failed(it, door));
  await sameAnswers(it, [paid(1)]);
  assert.deepEqual([0, 1].map((door) => failed(it, door)), before);
  for (const [town, n] of [[none, 0], [it, 1]] as const) {
    for (const door of [0, 1]) {
      const payment = await exact(await asks(town, n));
      const { status, body } = await sendTo(town, door, n, 0, payment);
      assert.deepEqual([status, body, stateOf(town, n, door), settles(town, door)], [503, { error: 'capacity' }, nothing, 0]);
    }
  }
  assert.deepEqual([0, 1].map((door) => failed(none, door)), [[0], [0]]);
});

test('the deadline of a payment passes while its host is waited for', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, {}, {}, {}]);
  // From here on the hours of this host are paid by vouchers, and it has 30 seconds for each.
  await sameAnswers(it, [paid(0)]);
  const required = [];
  for (const n of [1, 2, 3]) required.push(await asks(it, n));
  for (let i = 0; i < 3; i++) it.hosts[0]!.next('hang', isPaid);
  it.coinbase.answer = 'slow';
  it.coinbase.slowMs = 20_000;
  const results = await Promise.all([0, 1].map(async (door) => {
    const all = [];
    for (const n of [1, 2, 3]) {
      // The first two take a minute, so the last one has some 20 seconds left when it is at its host. The nearest deadline goes first at both doors.
      all.push(sendTo(it, door, n, 0, await exact(required[n - 1]!, RENTER, { validBefore: String(seconds() + 118) })));
      await sleep(500);
    }
    return Promise.all(all);
  }));
  for (const [door, all] of results.entries()) {
    t.diagnostic(JSON.stringify([it.doors[door]!.kind, ...all.map(({ status, body, ms }) => `${status} ${body.error} ${Math.round(ms / 1000)} s`), ...[1, 2, 3].map((n) => stateOf(it, n, door)), unpaid(it, door), failed(it, door)]));
    const last = all[2]!;
    assert.deepEqual([last.status, last.body], [502, { error: 'host_timeout' }]);
    assert.ok(last.ms > 95_000 && last.ms < 108_000, `${last.ms} ms`);
    assert.deepEqual(stateOf(it, 3, door), [0, 0, true, '10000']);
    assert.equal(settles(it, door), 1);
  }
  assert.deepEqual(openIn(it, 'asked'), []);
});

test('a host that changes its price: an open lease pays what it was opened for, or less', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([{}, {}]);
  const { offer } = it.hosts[0]!;
  await sameAnswers(it, [paid(0)]);
  for (const [index, price] of [[1, 6000n], [2, 20_000n]] as const) {
    offer.tickPrice = price;
    await sameAnswers(it, [paid(0, index), paid(1, index - 1)]);
    t.diagnostic(`${price}: ${JSON.stringify([0, 1].map((n) => stateOf(it, n, 1)))}`);
  }
  for (const door of [0, 1]) assert.ok(micro(leaseIn(it, 0, door).offer.tickPrice) === '10000');
});

test('the record of a channel does not read: 500, and once it does the next try goes through', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}]);
  await sameAnswers(it, [paid(0, 0, 'batch')]);
  const files = it.doors.map(({ dataDir }) => { const folder = join(dataDir, 'x402-channels', 'server'); return join(folder, readdirSync(folder).find((name) => name.endsWith('.json'))!); });
  const modes = files.map((file) => statSync(file).mode & 0o777);
  files.forEach((file) => chmodSync(file, 0));
  const required = await asks(it, 0, 1);
  const config = configOf(5, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
  const voucher = await channelOf(required, 22_000n, undefined, config);
  for (const door of [0, 1]) assert.deepEqual([(await sendTo(it, door, 0, 1, voucher)).status, paidCalls(it, door)], [500, 1]);
  files.forEach((file, i) => chmodSync(file, modes[i]!));
  await fromHere(it);
  await sameAnswers(it, [signed(0, 1, voucher), tickOf(0, 2)]);
  assert.deepEqual([stateOf(it, 0, 0), stateOf(it, 0, 1)], [[2, 2, false, '0'], [2, 2, false, '0']]);
});

const SMALL_DISK = process.env.RATTLE_SMALL_DISK;
test('a journal with an end that does not fit: the open lines stay, and with the next end the file has no other', { skip: skip || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  const dir = mkdtempSync(join(SMALL_DISK!, 'journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const line = (n: number, more: object = {}): string => `${JSON.stringify({ n, at: 1, leaseId: idOf(n), index: 0, price: '10000', ...more })}\n`;
  const lines = line(1) + line(2);
  // The end of the first line crosses into a page that is not to be had.
  const text = lines + line(3, { more: 'x'.repeat(4096 - lines.length - line(3, { more: '' }).length - 5) });
  assert.equal(text.length, 4091);
  const file = join(dir, 'asked.jsonl');
  writeFileSync(file, text);
  const filler = join(dir, 'filler');
  for (let size = 65_536; size >= 1; size = Math.floor(size / 2)) {
    try {
      writeFileSync(filler, Buffer.alloc(size), { flag: 'a' });
    } catch {
      // What fits of it is there.
    }
  }
  // Ends the first, which does not fit, makes room, and ends the second.
  assert.equal(await askJson('J', [dir, 'asked.jsonl', 1, filler, 2]), null);
  assert.equal(readFileSync(file, 'utf8'), text.slice(lines.length));
});
