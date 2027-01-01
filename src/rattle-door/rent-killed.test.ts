import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { DoorLease } from '../door/ledger.js';
import { headerOf } from '../rattle-host/payments.js';
import { exact, isPaid, micro, openIn, seconds, settles } from './hours.js';
import { inTime } from './in-time.js';
import { each, killedBefore, logged, nameOf, noStrace, writesIn } from './killed.js';
import { both, LEDGER_FILE, skip } from './made.js';
import { channelOf, configOf } from './paying.js';
import { asksRent, FETCH, home, homeOf, isOpen, ledgerOf, rentAt } from './rents.js';
import { DOOR, RENTER, type HostAnswer, type Town } from './town.js';

/** A Rattle door that is killed in the middle of a rent, and started again: at once, or after the TypeScript door ran on its folder. What the renter paid, what the host counted and what the books say has to agree in the end. */

/** What the renter pays for an hour, and what of it is the host's. */
const [PAID, PRICE] = [11_000, 10_000];
const logs = mkdtempSync(join(tmpdir(), 'charter-rent-killed-'));
after(() => rmSync(logs, { recursive: true, force: true }));

interface Case {
  name: string;
  pays: 'exact' | 'batch';
  next: 'rattle' | 'ts';
  /** What the renter does then: the same rent with the same payment, or an hour of the lease, whose id only this test knows. */
  tries?: 'rent' | 'tick';
  /** The host does not count the voucher that it has. The Rattle door books its price all the same, since the host can claim it. */
  isUncounted?: boolean;
  /** What the renter then gets for it: status and word. */
  gets?: string;
  /** What is rented. A home of its own, if it is not said. */
  job?: Record<string, unknown>;
  under?: (dataDir: string) => string[];
  kill?: (it: Town, end: () => void) => void;
}
const FILES = { 'tick-txs.jsonl': '', 'optin-codes.jsonl': '', [LEDGER_FILE]: '[]', 'asked.jsonl': '', 'settling.jsonl': '' };
const read = (path: string): any => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined);
const sum = (all: Iterable<number>): number => [...all].reduce((a, b) => a + b, 0);

/** What there is of money, over all leases. */
function standing(it: Town): Record<'renter' | 'host' | 'toHost' | 'byRenter' | 'unpaid' | 'hostLoss', number> {
  const { dataDir } = it.doors[0]!;
  const folder = join(dataDir, 'x402-channels', 'server');
  const charged = existsSync(folder) ? sum(readdirSync(folder).filter((name) => name.endsWith('.json')).map((name) => Number(read(join(folder, name)).chargedCumulativeAmount))) : 0;
  const exactly = sum([...it.base.chains[0]!.nonces.values()].filter(({ to }) => to.toLowerCase() === DOOR.address.toLowerCase()).map(({ value }) => Number(value)));
  const leases = ledgerOf(it, 0);
  return {
    renter: (exactly + charged) / PAID, host: sum(it.hosts[0]!.leases[0]!.all().map(({ paidIntervals }) => paidIntervals)), toHost: sum(leases.map((l) => l.ticksPaidToHost)), byRenter: sum(leases.map((l) => l.ticksPaidByRenter)),
    unpaid: Number(read(join(dataDir, `${LEDGER_FILE}.unpaid`))?.micro ?? 0), hostLoss: sum(leases.map((l) => Number(micro(l.losses)))),
  };
}
const isSecond = ({ homeId }: { homeId?: string }): boolean => homeId !== homeOf(0) && homeId !== homeOf(2);
const second = (it: Town): DoorLease | undefined => ledgerOf(it, 0).find(isSecond);
let clients = 0;
/** Asks what the hour of a lease costs, and pays that. */
async function tickAt(it: Town, id: string, index: number): Promise<{ status: number; body: any }> {
  const send = (headers: Record<string, string>): Promise<Response> => fetch(`${it.doors[0]!.url}/v1/leases/${id}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.4.0.${++clients % 250}`, ...headers }, body: JSON.stringify({ index }) });
  let res = await send({});
  const terms = res.headers.get('payment-required');
  if (res.status === 402 && terms) {
    await res.text();
    res = await send({ 'payment-signature': headerOf(await exact(decodePaymentRequiredHeader(terms))) });
  }
  return { status: res.status, body: await res.json() };
}

/** Rents one home, has the door killed in the rent of another one, starts it again, and looks at the books. Gives a line of the table, or null if the door was not killed. */
async function killedAt(one: Case): Promise<string | null> {
  const it = await both({ doors: ['rattle'], files: () => FILES });
  const mine = it.doors[0]!;
  const required = await asksRent(it, home(0));
  const config = configOf(7, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
  const job = one.job ?? home(1);
  let signed = 0n;
  // One that is sent again has to be good for 110 seconds more by then, also where the doors take long to start.
  const pay = async (deposit = false): Promise<unknown> => (one.pays === 'exact' ? exact(required, RENTER, { validBefore: String(seconds() + (one.tries === 'rent' ? 170 : 125)) }) : channelOf(required, (signed += BigInt(PAID)), deposit ? 200_000n : undefined, config));
  const first = await rentAt(it, 0, home(0), await pay(true));
  assert.deepEqual([first.status, first.body.error], [200, undefined], one.name);
  let isAtStart = false;
  if (one.under) {
    await mine.stop();
    for (const name of ['asked.jsonl', 'settling.jsonl']) writeFileSync(join(mine.dataDir, name), '');
    mine.under = one.under(mine.dataDir);
    await mine.start().catch(() => { isAtStart = true; });
    delete mine.under;
  }
  const pid = mine.pid();
  const isGone = (): boolean => pid === undefined || mine.pid() !== pid;
  one.kill?.(it, () => { if (!isGone()) process.kill(pid!, 'SIGKILL'); });
  const payment = await pay();
  const said = isAtStart ? 'killed' : await rentAt(it, 0, job, payment).then(({ status }) => status, () => 'killed');
  // It may be killed after the answer, as it writes on.
  if (said !== 'killed') for (let i = 0; i < 50 && !isGone(); i++) await sleep(20);
  if (said !== 'killed' && !isGone()) return null;
  for (const until = Date.now() + 10_000; !isGone(); await sleep(20)) assert.ok(Date.now() < until, `${one.name}: it goes on`);
  // What is at the host or a facilitator goes on there.
  await sleep(3500);
  it.hosts[0]!.dropped();
  it.coinbase.answer = 'yes';
  it.coinbase.settles = undefined;
  const then = standing(it);
  const at = second(it);
  const had = at ? `the ledger has it, ${at.ticksPaidToHost}/${at.ticksPaidByRenter}` : it.hosts[0]!.leases[0]!.all().some(isSecond) ? 'only the host has it' : 'nobody has it';
  let there = '';
  if (one.next === 'ts') {
    await mine.keys!.stop();
    await mine.other!.start();
    assert.equal((await fetch(`${mine.url}/v1/offers`)).status, 200);
    // It is asked for the next hour of the lease. Without that a voucher which was at the host is forgotten there: at its start it drops the mark that the key program has for such a one.
    const lease = second(it);
    if (lease && !lease.stopped) {
      const { status, body } = await tickAt(it, lease.leaseId, lease.nextIndex);
      there = `, there ${status} ${body.error ?? ''}`.trimEnd();
    }
    await mine.other!.stop();
  }
  await mine.start();
  let tried = '';
  for (const until = Date.now() + 230_000; one.tries && Date.now() < until; await sleep(3000)) {
    const lease = second(it);
    if (one.tries === 'tick' && (!lease || lease.stopped)) { tried = lease ? ', tick stopped' : ', no lease'; break; }
    const { status, body } = one.tries === 'tick' ? await tickAt(it, lease!.leaseId, lease!.nextIndex) : await rentAt(it, 0, job, payment);
    tried = `, ${one.tries} ${status} ${body.error ?? ''}`.trimEnd();
    if (status !== 503) break;
  }
  if (one.tries) assert.equal(tried, `, ${one.tries === 'tick' && one.gets === 'no lease' ? '' : `${one.tries} `}${one.gets ?? 'nothing was expected'}`, `${one.name}, ${one.pays}, ${one.next}`);
  for (const until = Date.now() + 420_000; openIn(it, 'asked').length + openIn(it, 'settling').length > 0; await sleep(500)) {
    assert.equal((await fetch(`${mine.url}/v1/hosts`)).status, 200);
    assert.ok(Date.now() < until, `${one.name}: a line stays open: ${JSON.stringify([openIn(it, 'asked'), openIn(it, 'settling')])}`);
  }
  await sleep(300);
  const now = standing(it);
  // The renter is not kept from another home, nor that host from another lease.
  const other = await rentAt(it, 0, home(2), await exact(required));
  assert.deepEqual([one.name, other.status, other.body.error], [one.name, 200, undefined], JSON.stringify(now));
  const last = standing(it);
  const row = `${one.name}${isAtStart ? ' of the start' : said === 'killed' ? '' : ` after the ${said}`} | ${one.pays}, ${one.next} | then ${had}${there}${tried} | renter ${now.renter}, host ${now.host} | ledger ${now.toHost}/${now.byRenter}, door's own ${now.unpaid}, host's loss ${now.hostLoss}`;
  for (const at of [now, last]) {
    assert.equal(at.renter, at.byRenter, `what the renter paid is what the ledger has: ${row}`);
    assert.equal(at.byRenter * PRICE + at.unpaid + at.hostLoss, (at.host + (one.isUncounted && one.next !== 'ts' ? 1 : 0)) * PRICE, `what the host got is in the books, once: ${row}`);
    assert.ok(at.toHost >= then.toHost && at.byRenter >= then.byRenter && at.unpaid >= then.unpaid && at.host >= then.host, `no total goes down: ${row}`);
  }
  // The rents, and an hour that was bought after: no payment bought two things.
  assert.ok(now.renter <= 2 + (one.tries === 'tick' ? 1 : 0) + (there ? 1 : 0), row);
  await it.close();
  return row;
}

/** For each write of a file in a rent, which door is started after the kill before it, and what the renter then gets: for the same rent with the same payment, or for a tick of the lease. */
const THEN: Record<Case['pays'], Record<string, [next: Case['next'], tries: Case['tries'], gets: string]>> = {
  exact: {
    'before fdatasync 1 of asked.jsonl': ['rattle', 'rent', '200'],
    'before fdatasync 1 of settling.jsonl': ['rattle', 'rent', '200'],
    'before fsync 1 of door-ledger.json.tmp-rt': ['rattle', 'tick', 'no lease'],
    'before renameat2 1 of door-ledger.json': ['rattle', 'rent', '409 home_in_use'],
    'before fdatasync 1 of door-ledger.json.payments': ['rattle', 'rent', '409 payment_reused'],
    'before renameat2 1 of hosts.json': ['rattle', 'tick', '200'],
    'before write 1 of asked.jsonl': ['rattle', 'rent', '409 payment_reused'],
    'before fsync 1 of hosts.json.tmp-rt': ['ts', 'rent', '409 home_in_use'],
    'before fsync 2 of door-ledger.json.tmp-rt': ['rattle', 'tick', '200'],
    'before fsync 2 of hosts.json.tmp-rt': ['rattle', 'rent', '409 home_in_use'],
    'before renameat2 2 of hosts.json': ['rattle', 'tick', '200'],
    'before write 1 of settling.jsonl': ['rattle', 'rent', '409 home_in_use'],
    'before renameat2 3 of door-ledger.json': ['rattle', 'rent', '409 home_in_use'],
    'before fsync 3 of door-ledger.json.tmp-rt': ['ts', 'tick', '200'],
    'before fdatasync 1 of tick-txs.jsonl': ['rattle', 'rent', '409 home_in_use'],
    'before write 2 of settling.jsonl': ['rattle', 'tick', '200'],
    'before write 2 of asked.jsonl': ['rattle', 'rent', '409 home_in_use'],
    'before renameat2 2 of door-ledger.json': ['ts', 'rent', '409 payment_reused'],
  },
  batch: {
    'before fdatasync 1 of asked.jsonl': ['rattle', 'rent', '200'],
    'before fdatasync 1 of settling.jsonl': ['rattle', 'rent', '200'],
    'before renameat2 1 of x402-channels/server/a channel.json': ['rattle', 'tick', 'no lease'],
    // The lock of the channel's record stays for a minute or so after a kill here (rattle/README.md). Until then the channel takes no payment, after a wait of 5 seconds.
    'before fsync 1 of x402-channels/server': ['rattle', 'rent', '500 internal'],
    'before renameat2 1 of door-ledger.json': ['rattle', 'tick', 'no lease'],
    'before fsync 1 of hosts.json.tmp-rt': ['rattle', 'rent', '402 invalid_batch_settlement_evm_channel_busy'],
    'before renameat2 1 of hosts.json': ['rattle', 'rent', '402 invalid_batch_settlement_evm_channel_busy'],
    'before fsync 1 of door-ledger.json.tmp-rt': ['ts', 'rent', '402 invalid_batch_settlement_evm_channel_busy'],
    'before write 1 of asked.jsonl': ['rattle', 'tick', '200'],
    'before fsync 2 of hosts.json.tmp-rt': ['rattle', 'tick', '200'],
    'before renameat2 2 of hosts.json': ['rattle', 'rent', '409 home_in_use'],
    'before write 1 of settling.jsonl': ['rattle', 'rent', '409 home_in_use'],
    'before renameat2 2 of x402-channels/server/a channel.json': ['rattle', 'rent', '409 home_in_use'],
    'before write 2 of asked.jsonl': ['ts', 'tick', '200'],
    'before fsync 2 of x402-channels/server': ['rattle', 'rent', '409 home_in_use'],
    'before fsync 3 of door-ledger.json.tmp-rt': ['rattle', 'tick', '200'],
    'before renameat2 3 of door-ledger.json': ['rattle', 'rent', '409 home_in_use'],
    'before write 2 of settling.jsonl': ['ts', 'rent', '409 home_in_use'],
    'before renameat2 2 of door-ledger.json': ['rattle', 'rent', '402 invalid_batch_settlement_evm_channel_busy'],
    'before fsync 2 of door-ledger.json.tmp-rt': ['ts', 'rent', '402 invalid_batch_settlement_evm_channel_busy'],
  },
};

const run = (t: { diagnostic(line: string): void }, cases: Case[]): Promise<Array<string | null>> => each(t, cases, ({ name, pays, next, tries }) => `${name}, ${pays}, ${next}, ${tries}`, killedAt);
const atHost = (answer: HostAnswer, is: typeof isOpen) => (it: Town, end: () => void): void => it.hosts[0]!.next(answer, (call) => {
  if (!is(call)) return false;
  end();
  return true;
});
/** Kills the door while the facilitator looks at the payment, or settles it. */
const atFacilitator = (path: '/verify' | '/settle') => (it: Town, end: () => void): void => {
  if (path === '/settle') it.coinbase.settles = 'slow'; else it.coinbase.answer = 'slow';
  const count = (): number => (path === '/settle' ? settles(it, 0) : it.coinbase.calls.filter((call) => call.path === path).length);
  const before = count();
  void (async () => {
    while (count() === before) await sleep(5);
    end();
  })();
};

test('killed while somebody is asked in a rent: nobody pays twice, and the books have what was paid', { skip, timeout: 1_150_000 }, async (t) => {
  const kills: Array<[string, NonNullable<Case['kill']>]> = [
    ['before the open, while the payment is looked at', atFacilitator('/verify')],
    ['with the open at the host, which does nothing', atHost('hang', isOpen)],
    ['with the open at the host, which opens the lease', atHost('slow', isOpen)],
    ['with the voucher at the host, which counts it', atHost('slow', isPaid)],
    ['with the voucher at the host, which does nothing', atHost('hang', isPaid)],
    ['while the payment settles', atFacilitator('/settle')],
  ];
  const [again, isUsed, runs] = ['200', '409 payment_reused', '409 home_in_use'];
  /** What the renter gets for the same rent, for a tick, and for the same rent once the TypeScript door was there. */
  const then = [[again, 'no lease', again], [again, 'no lease', again], [runs, 'no lease', runs], [isUsed, '502 host_unreachable', isUsed], [isUsed, '502 host_unreachable', runs], [runs, '200', runs]] as const;
  const cases: Case[] = [];
  for (const [n, [name, kill]] of kills.entries()) {
    for (const [next, tries, gets] of [['rattle', undefined, undefined], ['rattle', 'rent', then[n]![0]], ['rattle', 'tick', then[n]![1]], ['ts', 'rent', then[n]![2]]] as const) cases.push({ name, pays: 'exact', next, tries, gets, kill, isUncounted: name.endsWith('voucher at the host, which does nothing') });
  }
  // Of a home its host says that it has it. Of anything else it opens another one, and the payment is good for that.
  for (const next of ['rattle', 'ts'] as const) cases.push({ name: `${kills[2]![0]} of a job that is no home`, pays: 'exact', next, tries: 'rent', gets: '200', job: FETCH, kill: kills[2]![1] });
  assert.ok((await run(t, cases)).every((row) => row !== null), 'each was killed');
});

// One for each way to pay, since each takes minutes.
for (const [pays, how] of [['exact', 'exact'], ['batch', 'a channel']] as const) test(`killed before each write of a file in a rent that is paid by ${how}: nobody pays twice, and the books have what was paid`, { skip: noStrace, timeout: 1_150_000 }, async (t) => {
  const log = join(logs, pays);
  const it = await both({ doors: ['rattle'], files: () => FILES });
  const mine = it.doors[0]!;
  const required = await asksRent(it, home(0));
  const config = configOf(7, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
  const pay = (n: number): Promise<unknown> => (pays === 'exact' ? exact(required) : channelOf(required, BigInt(PAID * (n + 1)), n === 0 ? 200_000n : undefined, config));
  assert.equal((await rentAt(it, 0, home(0), await pay(0))).status, 200);
  await mine.stop();
  for (const name of ['asked.jsonl', 'settling.jsonl']) writeFileSync(join(mine.dataDir, name), '');
  mine.under = logged(log);
  await mine.start();
  assert.equal((await rentAt(it, 0, home(1), await pay(1))).status, 200);
  await sleep(300);
  const { writes, names } = await inTime(() => {
    const writes = writesIn(log, mine.dataDir);
    const names = writes.map(nameOf);
    assert.deepEqual([...names].sort(), Object.keys(THEN[pays]).sort(), 'the places that the table has');
    return { writes, names };
  });
  await it.close();
  const cases = writes.map((write, n): Case => { const [next, tries, gets] = THEN[pays][names[n]!]!; return { name: names[n]!, pays, next, tries, gets, under: killedBefore(write) }; });
  // The rent once more after each kill between the open and the ledger, by a job that is no home.
  for (const write of writes.filter(({ file, nth }) => file.startsWith('door-ledger.json') && !file.endsWith('.payments') && nth === 1)) cases.push({ name: `${nameOf(write)}, a job that is no home`, pays, next: 'rattle', tries: 'rent', gets: pays === 'exact' ? '200' : '402 invalid_batch_settlement_evm_channel_busy', job: FETCH, under: killedBefore(write) });
  const rows = await run(t, cases);
  t.diagnostic(`${cases.length} places`);
  assert.ok(cases.length >= 12);
  assert.deepEqual(cases.filter((_, n) => rows[n] === null).map(({ name }) => name), [], 'each was killed');
});

test('going back to the TypeScript door after a kill with a voucher at the host: with the key program started once before it the next rent there is as any other, and without it is refused', { skip, timeout: 600_000 }, async () => {
  const rows = await Promise.all([false, true].map(async (isStep) => {
    const it = await both({ doors: ['rattle'], files: () => FILES });
    const mine = it.doors[0]!;
    const required = await asksRent(it, home(0));
    assert.equal((await rentAt(it, 0, home(0), await exact(required))).status, 200);
    const pid = mine.pid()!;
    atHost('slow', isPaid)(it, () => process.kill(pid, 'SIGKILL'));
    await assert.rejects(rentAt(it, 0, home(1), await exact(required)));
    for (const until = Date.now() + 10_000; mine.pid() === pid; await sleep(20)) assert.ok(Date.now() < until);
    // The key program ends with the door, as when a machine is switched off.
    await mine.keys!.stop('SIGKILL');
    await sleep(3500);
    if (isStep) {
      await mine.keys!.start();
      await mine.keys!.stop();
    }
    await mine.other!.start();
    const { status, body } = await rentAt(it, 0, home(2), await exact(required));
    // It books the hour after its answer.
    await sleep(1000);
    await inTime(() => assert.equal(standing(it).byRenter, status === 200 ? 2 : 1));
    const after = standing(it);
    await mine.other!.stop();
    await mine.keys!.start();
    await mine.start();
    for (const until = Date.now() + 420_000; openIn(it, 'asked').length > 0; await sleep(500)) assert.ok(Date.now() < until);
    await sleep(300);
    const last = standing(it);
    await it.close();
    return [status, body.error, ...[after, last].map((at) => [at.host, at.toHost, at.byRenter, at.unpaid, at.hostLoss])];
  }));
  assert.deepEqual(rows, [
    // The host has two hours. The next rent is refused, and the host blamed for it.
    [502, 'unexpected_payment', [2, 1, 1, 0, PRICE], [2, 1, 1, 0, PRICE]],
    // It has three. The TypeScript door does not know of the second, and the Rattle door books its price once it runs again.
    [200, undefined, [3, 2, 2, 0, 0], [3, 2, 2, PRICE, 0]],
  ]);
});
