import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PaymentRequired } from '@x402/core/types';
import { asks, exact, idOf, isPaid, isReport, keysBetween, leaseIn, micro, openIn, seconds, sendTo, settles, withLeases } from './hours.js';
import { each, killedBefore, logged, nameOf, noStrace, writesIn } from './killed.js';
import { LEDGER_FILE, skip } from './made.js';
import { channelOf, configOf } from './paying.js';
import { DOOR, RENTER, type HostAnswer, type Town } from './town.js';

/** A Rattle door that is killed in the middle of a paid hour, and started again: at once, or after the TypeScript door ran on its folder. What the renter paid, what the host counted and what the books say has to agree in the end. */

/** What the renter pays for an hour, and what of it is the host's. */
const [PAID, PRICE] = [11_000, 10_000];
const logs = mkdtempSync(join(tmpdir(), 'charter-killed-'));
after(() => rmSync(logs, { recursive: true, force: true }));

/**
 * How long a page or a free read may take while a payment is under way. One that waited for that would wait until its line has an end. For a payment that was never sent that is 30 seconds after the 125 for which it is good, and for an hour
 * that was the host's 175 seconds after the start. A read that waited for a host that says nothing would take 30. A machine that stands still, or a disk that takes seconds for one write, stays far below.
 */
const READ_MS = 15_000;
/** One that takes longer than this is slow. A machine or a disk that stands still makes some so, and a read that waits by design, as for the door's next look after 5 seconds, is so most times. */
const SLOW_MS = 2_000;
/** The longest that a line was open while pages and reads were asked. */
let longest = 0;

type Pays = 'exact' | 'batch';
type Next = 'rattle' | 'ts';
interface Case {
  name: string;
  pays: Pays;
  /** Which door comes next. After the TypeScript door the Rattle door comes too. */
  next: Next;
  /** The host does not count the voucher that it has. The Rattle door books its price all the same, since the host can claim it. */
  isUncounted?: boolean;
  /** The key program is killed too, and this one starts first. */
  both?: 'keys' | 'door';
  /** The renter tries again. */
  tries: boolean;
  /** What the door is started by, with its folder. */
  under?: (dataDir: string) => string[];
  /** Has the door killed later on, and says when it was. */
  kill?: (it: Town, end: () => Promise<void>) => void | Promise<void>;
}

const read = (path: string): any => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined);
const door = (it: Town): Town['doors'][number] => it.doors[0]!;

/** What there is of money in the end, in hours or in micro-USDC. */
function standing(it: Town): { renter: number; host: number; toHost: number; byRenter: number; unpaid: number; hostLoss: number; stopped: boolean } {
  const { dataDir } = door(it);
  const exactly = [...it.base.chains[0]!.nonces.values()].filter(({ to }) => to.toLowerCase() === DOOR.address.toLowerCase()).reduce((sum, { value }) => sum + Number(value), 0);
  const folder = join(dataDir, 'x402-channels', 'server');
  const charged = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.json')).reduce((sum, name) => sum + Number(read(join(folder, name)).chargedCumulativeAmount), 0) : 0;
  const lease = leaseIn(it, 0, 0);
  const lost = read(join(dataDir, `${LEDGER_FILE}.hostloss`))?.hosts ?? {};
  return {
    renter: (exactly + charged) / PAID, host: it.hosts[0]!.leases[0]!.get(idOf(0))!.paidIntervals, toHost: lease.ticksPaidToHost, byRenter: lease.ticksPaidByRenter,
    unpaid: Number(read(join(dataDir, `${LEDGER_FILE}.unpaid`))?.micro ?? 0), hostLoss: Object.values(lost).reduce((sum: number, it) => sum + Number(it), 0), stopped: lease.stopped,
  };
}

const configFor = (required: PaymentRequired): ReturnType<typeof configOf> => configOf(7, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
const next = (it: Town): number => leaseIn(it, 0, 0).nextIndex;

/** Sells one hour, has the door killed in the next, starts it again, and looks at the books. Gives a line of the table, or null if the door was not killed. */
async function killedAt(one: Case): Promise<string | null> {
  const it = await withLeases(one.both ? [{}, {}] : [{}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
  const mine = door(it);
  const required = await asks(it, 0);
  const config = configFor(required);
  let signed = 0n;
  // It lapses soon, so that one which was never sent is known to be that soon.
  const pay = async (pays: Pays, deposit = false): Promise<unknown> => (pays === 'exact' ? exact(required, RENTER, { validBefore: String(seconds() + 125) }) : channelOf(required, (signed += BigInt(PAID)), deposit ? 100_000n : undefined, config));
  const first = await sendTo(it, 0, 0, 0, await pay(one.pays, true));
  assert.deepEqual([first.status, first.body.error], [200, undefined], `${one.name}: the first payment got ${first.status} ${first.body.error}`);
  let isAtStart = false;
  if (one.under) {
    // Started once more, so that a start with nothing to do is what counts.
    await mine.stop();
    for (const name of ['asked.jsonl', 'settling.jsonl']) writeFileSync(join(mine.dataDir, name), '');
    mine.under = one.under(mine.dataDir);
    // It writes at its start too, and then it is that which is broken off.
    await mine.start().catch(() => { isAtStart = true; });
    delete mine.under;
  }
  const pid = mine.pid();
  const isGone = (): boolean => pid === undefined || mine.pid() !== pid;
  await one.kill?.(it, async () => {
    if (isGone()) return;
    process.kill(pid!, 'SIGKILL');
    if (one.both) await mine.keys!.stop('SIGKILL');
    await sleep(50);
  });
  const before = settles(it, 0);
  const said = isAtStart ? 'killed' : await sendTo(it, 0, 0, 1, await pay(one.pays)).then(({ status }) => status, () => 'killed');
  // It may be killed after the answer, as it writes on.
  if (said !== 'killed') for (let i = 0; i < 50 && !isGone(); i++) await sleep(20);
  if (said !== 'killed' && !isGone()) return null;
  for (const until = Date.now() + 10_000; !isGone() || (one.both && mine.keys!.pid() !== undefined); await sleep(20)) assert.ok(Date.now() < until, `${one.name}: it goes on 10 seconds after it was to be killed`);
  it.hosts[0]!.dropped();
  it.coinbase.settles = undefined;
  const then = standing(it);
  let there = '';
  if (one.next === 'ts') {
    await mine.keys!.stop();
    await mine.other!.start();
    // In an hour of its own time it is asked for what comes next in the ledger, by a payment that is good for sure.
    if (!leaseIn(it, 0, 0).stopped) {
      const { status, body } = await sendTo(it, 0, 0, next(it), await exact(required));
      there = `, there ${status} ${body.error ?? ''}`.trimEnd();
    }
    await mine.other!.stop();
  }
  if (one.both === 'door') {
    await mine.startAlone!();
    await sleep(8000);
    await mine.keys!.start();
    // It looks for it every 5 seconds.
    await sleep(6000);
  } else await mine.start();
  const began = Date.now();
  let tried = '';
  if (one.tries) {
    for (const until = Date.now() + 230_000; Date.now() < until; await sleep(3000)) {
      if (leaseIn(it, 0, 0).stopped) break;
      const { status, body } = await sendTo(it, 0, 0, next(it), await exact(required));
      tried = `, tried ${status} ${body.error ?? ''}`.trimEnd();
      if (status !== 503) break;
    }
  }
  const asked = Date.now();
  const isOpen = (): boolean => openIn(it, 'asked').length + openIn(it, 'settling').length > 0;
  // Each has a count of its own, so that the quick ones of one don't hide the slow ones of the other.
  const reads = ['/', `/v1/leases/${idOf(0)}`].map((path) => ({ path, count: 0, slow: [] as number[] }));
  for (const until = Date.now() + 420_000; isOpen(); await sleep(500)) {
    // Pages and free reads never wait for it.
    // A slow one is asked again at once, up to twice. So also a case whose line is open for a few reads only has enough of them: after a stall the next is quick, and one that waits by design is slow three times.
    for (const read of reads) for (let tries = 0; tries < 3; tries++) {
      const { path } = read;
      const began = performance.now();
      const { status } = await fetch(`${mine.url}${path}`, { headers: { 'x-forwarded-for': `10.7.0.${Math.floor(Math.random() * 250)}` } });
      const ms = Math.round(performance.now() - began);
      assert.equal(status, 200, `${one.name}: ${path} got ${status} while a line was open`);
      assert.ok(ms < READ_MS, `${one.name}: ${path} took ${ms} ms while a line was open`);
      read.count++;
      if (ms < SLOW_MS) break;
      read.slow.push(ms);
      if (!isOpen()) break;
    }
    assert.ok(Date.now() < until, `${one.name}: a line stays open: ${JSON.stringify([openIn(it, 'asked'), openIn(it, 'settling')])}`);
  }
  longest = Math.max(longest, Date.now() - asked);
  for (const { path, count, slow } of reads) assert.ok(slow.length <= 2 + count / 10, `${one.name}: ${slow.length} of ${count} reads of ${path} were slow while a line was open: ${slow.join(', ')} ms`);
  const took = Math.round((Date.now() - began) / 1000);
  await sleep(300);
  const now = standing(it);
  let more = '';
  if (one.both) {
    // The next hour at that host, by another lease.
    const { status, body } = await sendTo(it, 0, 1, 0, await exact(await asks(it, 1)));
    assert.deepEqual([one.name, status, body.error, standing(it).hostLoss], [one.name, 200, undefined, 0], `${one.name}: the other lease got ${status} ${body.error}, after ${JSON.stringify(now)}`);
    more = ', another lease 200';
  }
  if (!now.stopped) {
    const { status, body } = await sendTo(it, 0, 0, next(it), await exact(required));
    assert.deepEqual([one.name, status, body.error], [one.name, 200, undefined], `${one.name}: the next hour got ${status} ${body.error}, after ${JSON.stringify(now)}`);
    more += ', then 200';
  }
  const last = standing(it);
  const row = `${one.name}${one.both ? `, both killed, ${one.both} first` : ''}${isAtStart ? ' of the start' : said === 'killed' ? '' : ` after the ${said}`} | ${one.pays}, ${one.next}${there}${tried}${more} | renter ${now.renter}, host ${now.host} | ledger ${now.toHost}/${now.byRenter}, door's own ${now.unpaid}, host's loss ${now.hostLoss}${now.stopped ? ', stopped' : ''} | ${took} s`;
  // Of another lease that is one hour more.
  if (one.both) last.renter--;
  for (const at of [now, last]) {
    assert.equal(at.renter, at.byRenter, `what the renter paid is what the ledger has, ${at.renter} and ${at.byRenter}: ${row}`);
    const booked = at.byRenter * PRICE + at.unpaid + at.hostLoss;
    // After the TypeScript door has sold the hour by that very voucher the host has counted it.
    assert.equal(booked, (at.host + (one.isUncounted && one.next !== 'ts' ? 1 : 0)) * PRICE, `what the host got is in the books, once, ${at.host} hours and ${booked}: ${row}`);
    assert.ok(at.toHost >= then.toHost && at.byRenter >= then.byRenter && at.unpaid >= then.unpaid && at.host >= then.host, `no total goes down, from ${JSON.stringify(then)} to ${JSON.stringify(at)}: ${row}`);
  }
  assert.ok(settles(it, 0) - before <= 4, `${settles(it, 0) - before} settlements: ${row}`);
  await it.close();
  return row;
}

const run = (t: { diagnostic(line: string): void }, cases: Case[]): Promise<Array<string | null>> => each(t, cases, ({ name, pays, next }) => `${name}, ${pays}, ${next}`, killedAt);

/** Has the host's next call of this kind kill the door before it answers. */
const atHost = (answer: HostAnswer, is: 'paid' | 'status') => (it: Town, end: () => Promise<void>): void => it.hosts[0]!.next(answer, (call) => {
  const isIt = is === 'paid' ? isPaid(call) : call.method === 'GET';
  if (isIt) void end();
  return isIt;
});
/** Kills the door while the facilitator settles, which it does all the same, so long after. */
const whileSettling = (ms: number) => (it: Town, end: () => Promise<void>): void => {
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = ms;
  const before = settles(it, 0);
  void (async () => {
    while (settles(it, 0) === before) await sleep(5);
    await end();
  })();
};

test('killed while somebody is asked, and started as either door: nobody pays twice, and the books have what was paid', { skip, timeout: 1_100_000 }, async (t) => {
  const kills: Array<[string, Pays, NonNullable<Case['kill']>]> = [
    ['while the host is asked for its status', 'exact', atHost('hang', 'status')],
    ['with the voucher at the host, which counts it', 'exact', atHost('slow', 'paid')],
    ['with the voucher at the host, which counts it', 'batch', atHost('slow', 'paid')],
    ['with the voucher at the host, which does nothing', 'exact', atHost('hang', 'paid')],
    ['while the payment settles', 'exact', whileSettling(1000)],
    ['while the payment settles, which takes minutes', 'exact', whileSettling(100_000)],
  ];
  const cases: Case[] = [];
  for (const [name, pays, kill] of kills) for (const [next, tries] of [['rattle', false], ['rattle', true], ['ts', false]] as const) cases.push({ name, pays, next, tries, kill, isUncounted: name.endsWith('does nothing') });
  const rows = await run(t, cases);
  assert.ok(rows.every((row) => row !== null), 'each was killed');
});

test('killed together with the key program, as when the machine starts anew: the price is in the books, once, and the host is not blamed', { skip, timeout: 1_100_000 }, async (t) => {
  /** The key program is told of the yes, and can't keep it any more. */
  const beforeItIsKept = async (it: Town, end: () => Promise<void>): Promise<void> => {
    const inTheWay = join(door(it).dataDir, 'key-answers.json.tmp');
    mkdirSync(join(inTheWay, 'x'), { recursive: true });
    const keys = await keysBetween(t as never, it, 0);
    let reports = 0;
    keys.how = (path) => {
      // The first is of the host's 402.
      if (!isReport(path) || ++reports < 2) return 'pass';
      if (reports === 2) setTimeout(() => { void end().then(() => { keys.end(); rmSync(inTheWay, { recursive: true }); }); }, 500);
      return 'lost';
    };
  };
  const kills: Array<[string, NonNullable<Case['kill']>]> = [
    ['with the voucher at the host, which counts it', atHost('slow', 'paid')],
    ['with the voucher at the host, which does nothing', atHost('hang', 'paid')],
    ["after the host's yes, before the answer is kept", beforeItIsKept],
  ];
  const cases: Case[] = [];
  for (const [name, kill] of kills) for (const both of ['keys', 'door'] as const) for (const tries of [false, true]) cases.push({ name, pays: 'exact', next: 'rattle', tries, kill, both, isUncounted: name.endsWith('does nothing') });
  const rows = await run(t, cases);
  assert.ok(rows.every((row) => row !== null), 'each was killed');
});

test('killed before each write of a file: nobody pays twice, and the books have what was paid', { skip: noStrace, timeout: 2_400_000 }, async (t) => {
  const cases: Case[] = [];
  for (const pays of ['exact', 'batch'] as const) {
    const log = join(logs, pays);
    const it = await withLeases([{}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
    const required = await asks(it, 0);
    const config = configFor(required);
    const pay = (n: number): Promise<unknown> => (pays === 'exact' ? exact(required) : channelOf(required, BigInt(PAID * (n + 1)), n === 0 ? 100_000n : undefined, config));
    assert.equal((await sendTo(it, 0, 0, 0, await pay(0))).status, 200);
    await door(it).stop();
    const { dataDir } = door(it);
    for (const name of ['asked.jsonl', 'settling.jsonl']) writeFileSync(join(dataDir, name), '');
    door(it).under = logged(log);
    await door(it).start();
    assert.equal((await sendTo(it, 0, 0, 1, await pay(1))).status, 200);
    await sleep(300);
    const writes = writesIn(log, dataDir);
    await it.close();
    for (const [n, write] of writes.entries()) cases.push({ name: nameOf(write), pays, next: (n % 2 === 0) === (pays === 'exact') ? 'ts' : 'rattle', tries: n % 4 < 2, under: killedBefore(write) });
  }
  longest = 0;
  const rows = await run(t, cases);
  t.diagnostic(`${cases.length} places, and a line was open for ${Math.round(longest / 1000)} s at the most`);
  assert.ok(cases.length >= 20);
  // Else the bound of the reads would say nothing.
  assert.ok(longest > 5 * READ_MS, `no line was open for longer than ${longest} ms`);
  assert.deepEqual(cases.filter((_, n) => rows[n] === null).map(({ name, pays }) => `${pays}: ${name}`), [], 'each was killed');
});

test('the reservation of a channel that a killed door leaves runs out after 5 minutes, and the renter can pay in another way meanwhile', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{}, {}, { k: 1 }], { hosts: 2, doors: ['rattle'] });
  const required = await asks(it, 0);
  const config = configFor(required);
  assert.equal((await sendTo(it, 0, 0, 0, await channelOf(required, 11_000n, 100_000n, config))).status, 200);
  const pid = door(it).pid()!;
  const began = Date.now();
  it.hosts[0]!.next('hang', (call) => { if (!isPaid(call)) return false; process.kill(pid, 'SIGKILL'); return true; });
  await assert.rejects(sendTo(it, 0, 0, 1, await channelOf(required, 22_000n, undefined, config)));
  await sleep(200);
  await door(it).start();
  // The next voucher, for an hour at a host that has nothing under way. Its hour costs 12,000.
  const voucher = await channelOf(await asks(it, 2), 23_000n, undefined, config);
  assert.equal((await sendTo(it, 0, 2, 0, voucher)).status, 402);
  assert.equal((await sendTo(it, 0, 2, 0, await exact(await asks(it, 2)))).status, 200);
  for (const until = began + 310_000; ; await sleep(5000)) {
    const { status } = await sendTo(it, 0, 2, 1, voucher);
    if (status === 200) break;
    assert.equal(status, 402);
    assert.ok(Date.now() < until, 'it runs out');
  }
  assert.ok(Date.now() - began > 200_000);
});
