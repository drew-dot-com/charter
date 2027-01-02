import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, type HostRecord } from '../door/hosts.js';
import { asks, exact, isPaid, leaseIn, micro, openIn, paidCalls, sendTo, settles, withLeases } from './hours.js';
import { LEDGER_FILE, skip } from './made.js';
import type { Town } from './town.js';

/** Paid hours of the Rattle door that wait for their turn at a host, and a key program that is away for longer than the door asks it again. */

const stateOf = (it: Town, n: number): unknown[] => { const l = leaseIn(it, n, 0); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)]; };

test('the key program is killed after a host said yes, and is away for 45 seconds, or for minutes: the next hour at that host is as any other', { skip, timeout: 900_000 }, async (t) => {
  await Promise.all(([[45_000, 0], [45_000, 1], [200_000, 0], [200_000, 1]] as const).map(async ([away, next]) => {
    // Two leases at one host, so one channel. The first hour carries a deposit.
    const it = await withLeases([{}, {}], { doors: ['rattle'] });
    const keys = it.doors[0]!.keys!;
    assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
    const indexes = [1, 0];
    let back: Promise<void> | undefined;
    it.hosts[0]!.next('leave', (call) => {
      if (isPaid(call)) back ??= keys.stop('SIGKILL').then(() => sleep(away)).then(() => keys.start());
      return false;
    });
    const first = await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)));
    it.hosts[0]!.dropped();
    assert.deepEqual([first.status, first.body.error, stateOf(it, 0)], [200, undefined, [2, 2, false, '0']]);
    indexes[0] = 2;
    await back;
    await sleep(6000);
    const { status, body, ms } = await sendTo(it, 0, next, indexes[next]!, await exact(await asks(it, next, indexes[next])));
    t.diagnostic(`away ${away / 1000} s, then lease ${next}: ${status} ${body.error ?? ''} after ${Math.round(ms)} ms`);
    assert.deepEqual([status, body.error], [200, undefined], `${away} ${next}`);
    assert.deepEqual([stateOf(it, 0), stateOf(it, 1)], next === 0 ? [[3, 3, false, '0'], [0, 0, false, '0']] : [[2, 2, false, '0'], [1, 1, false, '0']]);
    assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling'), settles(it, 0)], [[], [], 3]);
  }));
});

for (const away of [0, 200_000]) test(`the key program is killed while a voucher is at the host, which then says no, and is back ${away === 0 ? 'at once' : 'after minutes'}: the host is not blamed`, { skip, timeout: 900_000 }, async (t) => {
  await Promise.all(([[500, 'internal'], [409, 'lease_done']] as const).map(async ([says, error]) => {
    const it = await withLeases([{}, {}], { doors: ['rattle'], settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
    const { dataDir, keys } = it.doors[0]!;
    const read = (name: string): any => { const file = join(dataDir, name); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined; };
    assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
    let back: Promise<void> | undefined;
    it.hosts[0]!.next({ status: says, body: { error } }, (call) => {
      if (!isPaid(call)) return false;
      back ??= keys!.stop('SIGKILL').then(() => sleep(away)).then(() => keys!.start());
      return true;
    });
    const { status, body } = await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)));
    t.diagnostic(`${says}, away ${away / 1000} s: ${status} ${body.error}`);
    assert.ok(back, 'it was killed');
    assert.deepEqual([status, body.error], away > 0 ? [503, 'retry_later'] : says === 409 ? [409, 'lease_done'] : [502, 'internal']);
    await back;
    for (const until = Date.now() + 240_000; openIn(it, 'asked').length > 0; await sleep(500)) assert.ok(Date.now() < until, 'the hour is over');
    const host = read(HOSTS_FILE).hosts[0] as HostRecord;
    assert.deepEqual(
      [stateOf(it, 0), read(`${LEDGER_FILE}.unpaid`)?.micro, Object.values(read(`${LEDGER_FILE}.hostloss`)?.hosts ?? {}), host.state, host.leases.hostFailed, settles(it, 0)],
      [[1, 1, true, '0'], '10000', [], 'listed', 0, 1], `${says}`,
    );
    await sleep(6000);
    const next = await sendTo(it, 0, 1, 0, await exact(await asks(it, 1)));
    assert.deepEqual([next.status, next.body.error, stateOf(it, 1), read(`${LEDGER_FILE}.unpaid`).micro], [200, undefined, [1, 1, false, '0'], '10000'], `${says}`);
  }));
});

test('the key program is killed while a host is slow with a deposit: that wait is the door\'s own, as when it stays up', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, { k: 1 }], { hosts: 2, doors: ['rattle'] });
  const { dataDir, keys } = it.doors[0]!;
  const read = (name: string): any => { const file = join(dataDir, name); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined; };
  let back: Promise<void> | undefined;
  it.hosts[0]!.next('hang', isPaid);
  it.hosts[1]!.next('hang', (call) => { if (!isPaid(call)) return false; back = keys!.stop('SIGKILL').then(() => keys!.start()); return true; });
  // One with the key program up all the time, for what is to come out. The first hour at a host carries a deposit.
  const all: unknown[] = [];
  for (const n of [0, 1]) {
    const { status, body, ms } = await sendTo(it, 0, n, 0, await exact(await asks(it, n)));
    t.diagnostic(`${status} ${body.error} after ${Math.round(ms / 1000)} s`);
    const host = (read(HOSTS_FILE).hosts as HostRecord[]).find(({ hostId }) => hostId === it.hosts[n]!.id)!;
    all.push([status, body.error, stateOf(it, n), leaseIn(it, n, 0).lossKind, host.leases.hostFailed]);
  }
  await back;
  assert.ok(back, 'it was killed');
  assert.deepEqual(all[0], [502, 'host_timeout', [0, 0, true, '10000'], 'deposit_timeout', 0]);
  assert.deepEqual(all[1], [502, 'host_timeout', [0, 0, true, '11000'], 'deposit_timeout', 0]);
});

test('two hours at one slow host, and meanwhile the ledger or settling.jsonl can no longer be written: the second is not begun, and its payment is good still', { skip, timeout: 300_000 }, async () => {
  for (const name of [`${LEDGER_FILE}.tmp-rt`, 'settling.jsonl']) {
    const it = await withLeases([{}, {}], { doors: ['rattle'] });
    const inTheWay = join(it.doors[0]!.dataDir, name);
    const [one, two] = [await exact(await asks(it, 0)), await exact(await asks(it, 1))];
    let second: ReturnType<typeof sendTo> | undefined;
    it.hosts[0]!.next('slow', (call) => {
      if (!isPaid(call)) return false;
      if (existsSync(inTheWay)) rmSync(inTheWay);
      mkdirSync(join(inTheWay, 'x'), { recursive: true });
      second = sendTo(it, 0, 1, 0, two);
      return true;
    });
    const first = await sendTo(it, 0, 0, 0, one);
    it.hosts[0]!.dropped();
    const { status, body } = await second!;
    assert.deepEqual([name, first.status, status, body, paidCalls(it, 0), stateOf(it, 1)], [name, 503, 503, { error: 'retry_later' }, 1, [0, 0, false, '0']]);
    rmSync(inTheWay, { recursive: true });
    await sleep(6000);
    const again = await sendTo(it, 0, 1, 0, two);
    assert.deepEqual([name, again.status, again.body.error], [name, 200, undefined]);
  }
});

test('sixteen ticks wait over all hosts, and the next one is sent away', { skip, timeout: 600_000 }, async () => {
  // Six at each of four hosts: one of them at its host, and five that would wait.
  const it = await withLeases([...Array.from({ length: 24 }, (_, n) => ({ k: n % 4 })), { k: 4 }], { hosts: 5, doors: ['rattle'], files: () => ({ 'asked.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  const payments = await Promise.all(Array.from({ length: 25 }, async (_, n) => exact(await asks(it, n))));
  for (const host of it.hosts.slice(0, 4)) for (let i = 0; i < 6; i++) host.next('hang', isPaid);
  const early: number[] = [];
  const all: Promise<unknown>[] = [];
  const send = (n: number): void => void all.push(sendTo(it, 0, n, 0, payments[n]).then((said) => { early.push(said.status === 503 && said.body.error === 'retry_later' ? n : -1); }));
  for (let n = 0; n < 4; n++) send(n);
  for (const until = Date.now() + 5000; openIn(it, 'asked').length < 4; await sleep(20)) assert.ok(Date.now() < until);
  for (let n = 4; n < 24; n++) send(n);
  await sleep(3000);
  assert.deepEqual([early.length, early.includes(-1), openIn(it, 'asked').length], [4, false, 4]);
  // One at a host that nobody waits for has its turn at once.
  const other = await sendTo(it, 0, 24, 0, payments[24]);
  assert.deepEqual([other.status, other.body.error], [200, undefined]);
  assert.ok(other.ms < 3000, `${other.ms} ms`);
  await Promise.all(all);
});
