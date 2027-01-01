import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { asks, exact, isAsk, isPaid, isReport, journal, keysBetween, leaseIn, micro, openIn, paidCalls, sendTo, settles, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { LEDGER_FILE, skip } from './made.js';
import type { Town } from './town.js';

/** Hours of which the key program did not say how they ended, and that the door has to find out: with a key program that could not write that down, or is away when the door looks, and after a second try that ends the same way. */

const read = (it: Town, name: string): any => { const file = join(it.doors[0]!.dataDir, name); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined; };
const spent = (it: Town): unknown[] => { const l = leaseIn(it, 0, 0); return [read(it, `${LEDGER_FILE}.unpaid`)?.micro ?? '0', Object.values(read(it, `${LEDGER_FILE}.hostloss`)?.hosts ?? {}), micro(l.losses), l.stopped]; };
const isOver = async (it: Town, ms: number): Promise<void> => { for (const until = Date.now() + ms; openIn(it, 'asked').length > 0; await sleep(500)) assert.ok(Date.now() < until, JSON.stringify(openIn(it, 'asked'))); };
/** One hour that was had, so that the next is by a voucher alone. The host takes that and says nothing. */
const oneHour = async (): Promise<Town> => {
  const it = await withLeases([{}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
  it.hosts[0]!.next('hang', isPaid);
  return it;
};
const hostsLoss = ['0', ['10000'], '10000', true];

test('the key program can not write how an hour ended: its price is not lost', { skip, timeout: 600_000 }, async () => {
  const it = await oneHour();
  const inTheWay = join(it.doors[0]!.dataDir, 'key-answers.json.tmp');
  mkdirSync(join(inTheWay, 'x'), { recursive: true });
  const { status, body } = await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)));
  assert.deepEqual([status, body, openIn(it, 'asked').length], [503, { error: 'retry_later' }, 1]);
  await sleep(195_000);
  assert.deepEqual([openIn(it, 'asked').length, spent(it)], [1, ['0', [], '0', false]], 'not known yet, so the lease waits');
  rmSync(inTheWay, { recursive: true });
  await isOver(it, 20_000);
  assert.deepEqual([spent(it), paidCalls(it, 0), settles(it, 0), journal(it, 'asked').at(-1)], [hostsLoss, 2, 1, { n: 2, end: 'booked', cost: '10000' }]);
});

test('the key program is away when the door looks: an hour with no answer waits until it says that there is none', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '' }) });
  const keys = await keysBetween(t, it, 0);
  // It never gets the question, and the door can't know that.
  keys.how = (path) => (isAsk(path) ? 'leave' : 'pass');
  const { status } = await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  assert.deepEqual([status, openIn(it, 'asked').length], [503, 1]);
  await sleep(195_000);
  assert.equal(openIn(it, 'asked').length, 1, 'none in the file says nothing yet');
  keys.how = () => 'pass';
  await isOver(it, 20_000);
  assert.deepEqual([spent(it), paidCalls(it, 0), journal(it, 'asked').at(-1)], [['0', [], '0', false], 0, { n: 1, end: 'not_paid' }]);
  assert.equal((await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)))).status, 200);
});

for (const [name, reports, books, calls] of [
  ['what a host did stays known over a second try that ends unclear too, so its cost is the host\'s', 1, hostsLoss, 2],
  // The first report is of the host's 402. The voucher is in the answer to it, which the door does not get.
  ['a voucher that never got to the host is not the host\'s loss', 0, ['10000', [], '0', true], 1],
] as const) test(name, { skip, timeout: 600_000 }, async (t) => {
  const it = await oneHour();
  const keys = await keysBetween(t, it, 0);
  let [isSent, left] = [false, reports as number];
  keys.how = (path) => {
    if (isReport(path)) return left-- > 0 ? 'pass' : 'lost';
    if (!isAsk(path)) return 'pass';
    if (isSent) return 'lost';
    isSent = true;
    return 'pass';
  };
  const required = await asks(it, 0, 1);
  for (let i = 0; i < 2; i++) assert.equal((await sendTo(it, 0, 0, 1, await exact(required))).status, 503);
  assert.equal(openIn(it, 'asked').length, 1);
  keys.how = () => 'pass';
  await isOver(it, 260_000);
  assert.deepEqual([spent(it), paidCalls(it, 0), settles(it, 0)], [books, calls, 1]);
});

test('a host says no, and the key program, which was there all the time, gets that too late: the price is the host\'s loss', { skip, timeout: 600_000 }, async (t) => {
  const it = await oneHour();
  it.hosts[0]!.dropped();
  it.hosts[0]!.next({ status: 500, body: { error: 'internal' } }, isPaid);
  const keys = await keysBetween(t, it, 0);
  // It drops an answer that is in the books, so this looks before each question.
  let kept: string | undefined;
  keys.how = (path, body) => {
    kept ??= read(it, 'key-answers.json')?.find(({ index }: { index: number }) => index === 1)?.done.refused;
    return isReport(path) && JSON.parse(body).status === 500 ? 'leave' : 'pass';
  };
  await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)));
  await isOver(it, 260_000);
  assert.deepEqual([kept, spent(it), settles(it, 0)], ['no_answer', hostsLoss, 1]);
});

test('one question that gets no answer holds up no hour whose answer is in the file, and the others are not asked for in that round', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, { k: 1 }, { k: 2 }], { hosts: 3, doors: ['rattle'], files: () => ({ 'asked.jsonl': '' }) });
  const keys = await keysBetween(t, it, 0);
  const payments = await Promise.all([0, 1, 2].map(async (n) => exact(await asks(it, n))));
  // Of the first two the key program never hears.
  keys.how = (path) => (isAsk(path) ? 'leave' : 'pass');
  const first = await Promise.all([0, 1].map((n) => sendTo(it, 0, n, 0, payments[n])));
  assert.deepEqual(first.map(({ status }) => status), [503, 503]);
  // Of the third it keeps how it ended, and the door does not get that.
  it.hosts[2]!.next('hang', isPaid);
  let asked = 0;
  let reports = 0;
  keys.how = (path) => (isAsk(path) ? (asked++ === 0 ? 'pass' : 'leave') : isReport(path) && ++reports > 1 ? 'lost' : 'pass');
  assert.equal((await sendTo(it, 0, 2, 0, payments[2])).status, 503);
  assert.equal(openIn(it, 'asked').length, 3);
  for (const until = Date.now() + 200_000; openIn(it, 'asked').length === 3; await sleep(500)) assert.ok(Date.now() < until, 'the third is found in the file');
  // The two were asked for at once, so either may be the first in the file.
  assert.deepEqual(openIn(it, 'asked').map(({ leaseId }) => leaseId).sort(), [0, 1].map((n) => leaseIn(it, n, 0).leaseId).sort());
  const before = keys.asked.filter(isAsk).length;
  await sleep(20_000);
  const more = keys.asked.filter(isAsk).length - before;
  // A round begins each second, and both are open: were each asked for, there would be twice as many.
  assert.ok(more >= 10 && more <= 22, `${more} questions in 20 rounds`);
  keys.how = () => 'pass';
  await isOver(it, 20_000);
});

/** Two hours that were sold, and one that was the door's own. The end of the second is gone from one of the files. */
for (const name of ['asked', 'settling'] as const) test(`an end that is gone from ${name}.jsonl, with a later hour that was the door's own: nothing is booked again`, { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
  for (const index of [0, 1]) assert.equal((await sendTo(it, 0, 0, index, await exact(await asks(it, 0, index)))).status, 200);
  await sleep(300);
  await it.doors[0]!.stop();
  const at = (file: string): string => join(it.doors[0]!.dataDir, file);
  const own = { n: 3, at: Date.now(), leaseId: leaseIn(it, 0, 0).leaseId, index: 2, price: '10000', paidBefore: 2 };
  writeFileSync(at('asked.jsonl'), [...journal(it, 'asked'), own, { n: 3, end: 'booked', cost: '10000' }].filter((it) => name !== 'asked' || it.n !== 2 || it.end === undefined).map((it) => `${JSON.stringify(it)}\n`).join(''));
  if (name === 'settling') writeFileSync(at('settling.jsonl'), journal(it, 'settling').filter((it) => it.n !== 2 || it.end === undefined).map((it) => `${JSON.stringify(it)}\n`).join(''));
  const leases = JSON.parse(readFileSync(at(LEDGER_FILE), 'utf8'));
  Object.assign(leases[0], { nextIndex: 3, ticksPaidToHost: 3 });
  writeFileSync(at(LEDGER_FILE), JSON.stringify(leases));
  assert.equal(openIn(it, name).length, 1);
  await it.doors[0]!.start();
  await sleep(12_000);
  const lease = leaseIn(it, 0, 0);
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling'), lease.ticksPaidToHost, lease.ticksPaidByRenter, spent(it)], [[], [], 3, 2, ['0', [], '0', false]]);
});

test('an end that can not be written is made good before the next line', { skip: skip || (process.getuid?.() === 0 ? 'root may write every file' : false), timeout: 300_000 }, async () => {
  const it = await withLeases([{}, { k: 1 }], { hosts: 2, doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
  const [one, two] = [await exact(await asks(it, 0)), await exact(await asks(it, 1))];
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 1000;
  const first = sendTo(it, 0, 0, 0, one);
  for (const until = Date.now() + 10_000; settles(it, 0) === 0; await sleep(5)) assert.ok(Date.now() < until);
  // It can be put in the place of the old one, and not be added to.
  chmodSync(join(it.doors[0]!.dataDir, 'settling.jsonl'), 0o400);
  assert.equal((await first).status, 200);
  await sleep(300);
  assert.equal(openIn(it, 'settling').length, 1);
  it.coinbase.settles = undefined;
  assert.equal((await sendTo(it, 0, 1, 0, two)).status, 200);
  await sleep(300);
  await inTime(() => assert.deepEqual([openIn(it, 'settling'), journal(it, 'settling').filter(({ end }) => end === undefined).length], [[], 1]));
});
