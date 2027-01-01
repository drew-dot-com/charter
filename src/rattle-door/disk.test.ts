import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { USDC_BASE } from '../door/allowances.js';
import { BOUNTY_CLAIMS_FILE } from '../door/bounties.js';
import { RESIDENTS_FILE } from '../door/residents.js';
import type { Lease } from '../types.js';
import { alone } from '../rattle-base/serve.js';
import type { Sent } from './both.js';
import { asks, exact, idOf, isPaid, leaseIn, micro, openIn, paidCalls, sendTo, settles, withLeases } from './hours.js';
import { inTime, quickly } from './in-time.js';
import { both, get, LEDGER_FILE, skip } from './made.js';
import { ALLOWANCES, allowanceOf, allows, BILLER, DAY, FUND, FUND_FILE, GRANTS, grantOf, homes, lines, madeId, pitch, pitchOf, reports, says, stopsIt, tell, tokenOf } from './papers.js';
import { homeOf } from './rents.js';
import { BILLER_ADDRESS, FUND_ADDRESS, RENTER, type Call, type Town } from './town.js';

/**
 * A disk that is really full at each part of a paid hour, and has room again later. All of the data folder is on it, that of the key program too. It is the memory file system that a container has for itself, of 64 MiB: nothing else of the tests uses it,
 * and a larger one is never filled. The tests of this file run one after the other, and a second run of it at the same time in one container waits for the first: each would fill the disk of the other.
 */
const DISK = '/dev/shm';
const isSmall = (): boolean => { try { const { blocks, bsize } = statfsSync(DISK); return blocks * bsize <= 128 * 1024 * 1024; } catch { return false; } };
const noDisk = skip || (process.env.RATTLE_SMALL_DISK && isSmall() ? false : 'needs a container with a small /dev/shm of its own, and RATTLE_SMALL_DISK set to say so');

before(async () => { if (!noDisk) await alone(join(DISK, 'charter-disk.lock')); }, { timeout: 3_100_000 });

/** Fills the disk by a file in `dir`, and makes room again. */
function filling(dir: string): { fill(): void; room(): void } {
  const filler = join(dir, 'filler');
  return {
    fill: () => {
      for (let size = 1 << 20; size >= 1; size = Math.floor(size / 2)) {
        try {
          for (;;) writeFileSync(filler, Buffer.alloc(size), { flag: 'a' });
        } catch {
          // What fits of it is there.
        }
      }
      assert.equal(statfsSync(DISK).bfree, 0);
    },
    room: () => rmSync(filler),
  };
}

test('the disk is full at each part of a paid hour: nobody pays for nothing, pages and reads go on, and with room again so do the hours', { skip: noDisk, timeout: 600_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill, room } = filling(dir);
  const it: Town = await withLeases([{}, {}, {}, {}, {}, {}], { doors: ['rattle'], dataDir: join(dir, 'data'), files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  const { dataDir, url } = it.doors[0]!;
  const unpaid = (): string => { const file = join(dataDir, `${LEDGER_FILE}.unpaid`); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).micro : '0'; };
  const stateOf = (n: number): unknown[] => { const l = leaseIn(it, n, 0); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)]; };
  const pay = await Promise.all([0, 1, 2, 3, 4, 5].map(async (n) => exact(await asks(it, n))));
  // Not the list of offers: both doors note there what each host offers, and give 502 if they can't.
  const goesOn = async (): Promise<void> => {
    for (const path of ['/', '/v1/hosts', get(`/v1/leases/${idOf(4)}`).path]) {
      // One that waited for room would wait each time, since there is none until the test makes some.
      let slowest = 0;
      const { ms } = await quickly(2000, async () => {
        const began = performance.now();
        assert.equal((await fetch(`${url}${path}`)).status, 200, path);
        const ms = performance.now() - began;
        slowest = Math.max(slowest, ms);
        return { ms };
      });
      assert.ok(ms < 2000, `${path}: ${ms} ms`);
      // Also the first did not wait for something: a host or the key program would have 10 seconds or more.
      assert.ok(slowest < 10_000, `${path}: ${slowest} ms`);
    }
  };

  // A read of the host's is counted first, so with a full disk both doors have a lease only as they read it last.
  await goesOn();

  // Before a payment is noted as used.
  fill();
  const first = await sendTo(it, 0, 0, 0, pay[0]);
  assert.deepEqual([first.status, first.body, paidCalls(it, 0), settles(it, 0)], [503, { error: 'retry_later' }, 0, 0]);
  await goesOn();
  room();
  assert.equal((await sendTo(it, 0, 0, 0, pay[0])).status, 200, 'the same payment is good still');

  // Before the host is paid.
  it.hosts[0]!.next('slow', (call: Call) => { if (call.method !== 'GET') return false; fill(); return true; });
  const [paidThen, settledThen] = [paidCalls(it, 0), settles(it, 0)];
  const second = await sendTo(it, 0, 1, 0, pay[1]);
  it.hosts[0]!.dropped();
  t.diagnostic(`before the host is paid: ${second.status} ${JSON.stringify(second.body)}`);
  assert.deepEqual([second.status, second.body, paidCalls(it, 0) - paidThen, settles(it, 0) - settledThen, stateOf(1)], [503, { error: 'retry_later' }, 0, 0, [0, 0, false, '0']]);
  await goesOn();
  room();
  await sleep(6000);
  assert.equal((await sendTo(it, 0, 1, 0, await exact(await asks(it, 1)))).status, 200);

  // With the host's yes on its way: the payment code, which both doors have, can't write down what it was charged. So it says that there was no answer, and the renter pays nothing.
  it.hosts[0]!.next('slow', (call: Call) => { if (!isPaid(call)) return false; fill(); return true; });
  const third = await sendTo(it, 0, 2, 0, pay[2]);
  it.hosts[0]!.dropped();
  t.diagnostic(`with the host's yes on its way: ${third.status} ${JSON.stringify(third.body)}`);
  assert.deepEqual([third.status, third.body, paidCalls(it, 0) - paidThen, settles(it, 0) - settledThen], [502, { error: 'host_unreachable' }, 2, 1]);
  const other = await sendTo(it, 0, 3, 0, pay[3]);
  assert.deepEqual([other.status, other.body, paidCalls(it, 0) - paidThen], [503, { error: 'retry_later' }, 2], 'nothing is paid with a full disk');
  await goesOn();
  room();
  // That price is in the books with the next hour at this host, which finds out that its voucher is used. It is the host's loss, as at the other door.
  const found = await sendTo(it, 0, 3, 0, await exact(await asks(it, 3)));
  assert.deepEqual([found.status, found.body, stateOf(2), stateOf(3), unpaid(), openIn(it, 'asked')], [502, { error: 'unexpected_payment' }, [0, 0, false, '0'], [0, 0, true, '10000'], '0', []]);
  assert.equal((await sendTo(it, 0, 5, 0, pay[5])).status, 200);

  // While the payment settles.
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 1500;
  const before = settles(it, 0);
  const last = sendTo(it, 0, 4, 0, pay[4]);
  for (const until = Date.now() + 10_000; settles(it, 0) === before; await sleep(10)) assert.ok(Date.now() < until);
  fill();
  assert.equal((await last).status, 200);
  assert.deepEqual(stateOf(4), [1, 0, false, '0']);
  it.coinbase.settles = undefined;
  await goesOn();
  room();
  for (const until = Date.now() + 15_000; stateOf(4)[1] === 0; await sleep(100)) assert.ok(Date.now() < until, 'the hour is written by itself');
  await sleep(300);
  await inTime(() => assert.deepEqual([openIn(it, 'settling'), unpaid(), stateOf(4)], [[], '0', [1, 1, false, '0']]));
  assert.equal((await sendTo(it, 0, 4, 1, await exact(await asks(it, 4, 1)))).status, 200);
});

test('a door that starts on a full disk with hours open: pages and reads are there, and with room again it goes on by itself', { skip: noDisk, timeout: 600_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill, room } = filling(dir);
  const it: Town = await withLeases([{}, { k: 1 }, { k: 2 }], { hosts: 3, doors: ['rattle'], dataDir: join(dir, 'data'), files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
  const door = it.doors[0]!;
  for (const n of [0, 1]) assert.equal((await sendTo(it, 0, n, 0, await exact(await asks(it, n)))).status, 200);
  const pay = await Promise.all([[0, 1], [1, 1], [2, 0]].map(async ([n, index]) => exact(await asks(it, n!, index))));
  // One hour is at its host, which says nothing, and one settles.
  it.hosts[0]!.next('hang', isPaid);
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 3000;
  const cut = [sendTo(it, 0, 0, 1, pay[0]), sendTo(it, 0, 1, 1, pay[1])].map((one) => one.catch(() => undefined));
  // The line of the second comes before its question. Killed between the two, its payment never arrives, and the line stays open until that has lapsed.
  for (const until = Date.now() + 15_000; settles(it, 0) < 3 || openIn(it, 'settling').length === 0 || paidCalls(it, 0) < 4; await sleep(10)) assert.ok(Date.now() < until);
  process.kill(door.pid()!, 'SIGKILL');
  await Promise.all(cut);
  for (const until = Date.now() + 10_000; door.pid() !== undefined; await sleep(20)) assert.ok(Date.now() < until);
  it.hosts[0]!.dropped();
  it.coinbase.settles = undefined;
  assert.deepEqual([openIn(it, 'asked').length, openIn(it, 'settling').length], [1, 1]);
  // A torn line that ends with its page, so that its line feed needs a new one. And events that the door has not booked.
  const grants = join(door.dataDir, 'grants.jsonl');
  writeFileSync(grants, `{"grantId":"${'x'.repeat(4096 - 12)}`);
  assert.equal(statSync(grants).size, 4096);
  assert.ok(readFileSync(join(door.dataDir, 'key-events.jsonl'), 'utf8').includes('deposit_signed'));
  writeFileSync(join(door.dataDir, 'key-events.at'), '0');
  fill();
  await door.start();
  for (const path of ['/', '/v1/hosts', ...[0, 1, 2].map((n) => get(`/v1/leases/${idOf(n)}`).path)]) assert.equal((await fetch(`${door.url}${path}`)).status, 200, path);
  const refused = await sendTo(it, 0, 2, 0, pay[2]);
  assert.deepEqual([refused.status, refused.body, openIn(it, 'asked').length], [503, { error: 'retry_later' }, 1]);
  room();
  await sleep(6000);
  assert.equal((await sendTo(it, 0, 2, 0, pay[2])).status, 200);
  assert.notEqual(readFileSync(join(door.dataDir, 'key-events.at'), 'utf8'), '0');
  for (const until = Date.now() + 240_000; openIn(it, 'asked').length + openIn(it, 'settling').length > 0; await sleep(500)) assert.ok(Date.now() < until, 'each is over');
  const [first, second] = [leaseIn(it, 0, 0), leaseIn(it, 1, 0)];
  // The first is the door's own, as after any kill. The renter of the second paid.
  assert.deepEqual([first.ticksPaidByRenter, first.stopped, second.ticksPaidByRenter, second.ticksPaidToHost], [1, true, 2, 2]);
  assert.equal(JSON.parse(readFileSync(join(door.dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro, '10000');
});

test('a full disk, and a host that fails: free reads of a lease ask it once in 30 seconds', { skip: noDisk, timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill, room } = filling(dir);
  const it: Town = await withLeases([{}], { doors: ['rattle'], dataDir: join(dir, 'data') });
  const reads = (): number => it.hosts[0]!.calls.filter(({ method, path }) => method === 'GET' && path === `/v1/leases/${idOf(0)}`).length;
  const read = async (): Promise<unknown[]> => { const res = await fetch(`${it.doors[0]!.url}${get(`/v1/leases/${idOf(0)}`).path}`); return [res.status, await res.json()]; };
  for (let i = 0; i < 8; i++) it.hosts[0]!.next({ status: 500, body: { error: 'internal' } }, ({ method }) => method === 'GET');
  fill();
  const before = reads();
  const first = await read();
  assert.notEqual(first[0], 200);
  for (let i = 0; i < 4; i++) assert.deepEqual(await read(), first);
  assert.equal(reads() - before, 1);
  await sleep(31_000);
  assert.deepEqual([await read(), await read(), reads() - before], [first, first, 2]);
  // With room again a read is counted, and asks at once.
  it.hosts[0]!.dropped();
  room();
  assert.equal((await read())[0], 200);
});

test('a full disk, and a host that is never reached: the next free read asks it at once', { skip: noDisk, timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill } = filling(dir);
  const it: Town = await withLeases([{}], { doors: ['rattle'], dataDir: join(dir, 'data') });
  const door = it.doors[0]!;
  const read = async (): Promise<number> => (await fetch(`${door.url}/v1/leases/${idOf(0)}`)).status;
  fill();
  door.namesAreAway = true;
  assert.equal(await read(), 502);
  assert.equal(it.hosts[0]!.calls.filter(({ method, path }) => method === 'GET' && path === `/v1/leases/${idOf(0)}`).length, 0);
  door.namesAreAway = false;
  assert.equal(await read(), 200);
});

test('the disk is full when a grant or an allowance is to be written: a 500, nothing is changed in memory or in the file, and with room again it goes on', { skip: noDisk, timeout: 600_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill, room } = filling(dir);
  // A full disk still has room in the last page of a file. So these end just before the end of one.
  const full = (text: string): string => { const left = 4096 - 8 - ((Buffer.byteLength(text) + 1) % 4096); return `${text}${'x'.repeat((left + 4096) % 4096)}\n`; };
  const long = '\u3042'.repeat(2000);
  const it: Town = await both({ doors: ['rattle'], dataDir: join(dir, 'data'), files: (it) => homes(it, [{ ticks: 1 }, { ticks: 1 }, { ticks: 1 }], {
    [GRANTS]: full(lines([grantOf(5, { pitch: long }), grantOf(1, { state: 'active', paidHours: 700, leaseId: idOf(1) })])), [ALLOWANCES]: full(lines([allowanceOf(2), allowanceOf(7, { state: 'active' }), allowanceOf(8, {}, Date.now() - 8 * DAY)])),
  }) });
  const { dataDir } = it.doors[0]!;
  const files = (): string[] => [GRANTS, ALLOWANCES, FUND_FILE].map((name) => readFileSync(join(dataDir, name), 'utf8'));
  const owner: Sent = { method: 'GET', path: `/v1/grants/${madeId(1)}`, headers: { 'x-grant-token': tokenOf(1) } };
  const permission = { signature: `0x${'ab'.repeat(65)}`, chainId: 8453, permission: { account: RENTER.address, spender: BILLER_ADDRESS, token: USDC_BASE, allowance: '5208000', period: 2_592_000, start: 1, end: 2 ** 47, salt: '0x1', extraData: '0x' } };
  const reads: Sent[] = [{ method: 'GET', path: '/v1/grants' }, { method: 'GET', path: '/v1/fund/grants', headers: FUND }, { method: 'GET', path: `/v1/allowances/${madeId(2)}` }];
  const writes: Array<[Sent, number]> = [
    [pitch(pitchOf(6, { pitch: long })), 201], [says(madeId(5), { state: 'declined', reason: 'r' }), 200], [allows(0), 201], [owner, 200],
    [{ method: 'POST', path: `/v1/allowances/${madeId(2)}/permission`, body: permission }, 200], [stopsIt(madeId(7), { 'x-allowance-token': tokenOf(7) }), 200], [{ method: 'GET', path: '/v1/biller/allowances', headers: BILLER }, 200],
  ];
  const told = async (sent: Sent[]): Promise<Array<[number, string]>> => { const out: Array<[number, string]> = []; for (const one of sent) { const { status, body } = await tell(it, 0, one); out.push([status, body]); } return out; };
  const [filesBefore, readsBefore] = [files(), await told(reads)];
  fill();
  assert.deepEqual(await told(writes.map(([sent]) => sent)), writes.map(() => [500, '{"error":"internal"}']));
  // What the fund says goes to a file of its own first.
  assert.deepEqual(await told([reports({ address: FUND_ADDRESS, balanceMicro: '9', grantsLeft: 9, open: false })]), [[500, '{"error":"internal"}']]);
  assert.deepEqual([files(), await told(reads)], [filesBefore, readsBefore]);
  for (const path of ['/', '/v1/hosts']) assert.equal((await fetch(`${it.doors[0]!.url}${path}`)).status, 200);
  room();
  assert.deepEqual((await told(writes.map(([sent]) => sent))).map(([status]) => status), writes.map(([, status]) => status));
  assert.equal((await told([reports({ address: FUND_ADDRESS, balanceMicro: '9', grantsLeft: 9, open: true })]))[0]![0], 200);
  // Each file still begins with what it had, and a door that starts anew reads the same.
  files().slice(0, 2).forEach((text, i) => assert.ok(text.startsWith(filesBefore[i]!)));
  const then = await told(reads);
  await it.doors[0]!.stop();
  await it.doors[0]!.start();
  assert.deepEqual(await told(reads), then);
  assert.match(it.doors[0]!.said!(), /listening/);
});

test('the disk is full when a listing or a claim for a bounty is to be written: a 500, nothing is changed in memory or in the file, and with room again it goes on', { skip: noDisk, timeout: 600_000 }, async (t) => {
  const dir = mkdtempSync(join(DISK, 'charter-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fill, room } = filling(dir);
  const wallet = RENTER.address.toLowerCase();
  const claimed = { claimId: 'a'.repeat(32), bountyId: 'rent-cold', state: 'pending', payoutWallet: FUND_ADDRESS, leaseId: idOf(9), report: 'x', tokenHash: 'b'.repeat(64), createdAt: 1, updatedAt: 1 };
  // To just before the end of a page of the disk, as above.
  const old = `${JSON.stringify(claimed)}\n`;
  const home = (n: number): object => ({ ticks: 24, host: { homeId: homeOf(n) } as Partial<Lease> });
  const it: Town = await both({ doors: ['rattle'], dataDir: join(dir, 'data'), files: (it) => homes(it, [home(0), home(1)], {
    [BOUNTY_CLAIMS_FILE]: `${old.slice(0, -1)}${' '.repeat(4096 - 8 - old.length)}\n`, [RESIDENTS_FILE]: JSON.stringify([{ homeId: homeOf(1), leaseId: idOf(1), web: 'https://a.example', category: 'data', wallet, listedAt: 1, selfPaidHours: 2 }]),
  }) });
  const { dataDir } = it.doors[0]!;
  // Where a claim could not be written there are spaces, since the operator's command writes that file too (rattle/README.md).
  const files = (): string[] => [BOUNTY_CLAIMS_FILE, RESIDENTS_FILE].map((name) => readFileSync(join(dataDir, name), 'utf8').replace(/\s+/g, ''));
  const writes: Array<[Sent, number]> = [
    [{ method: 'POST', path: `/v1/leases/${idOf(0)}/listing`, body: { category: 'data', wallet } }, 201], [{ method: 'DELETE', path: `/v1/leases/${idOf(1)}/listing` }, 200],
    [{ method: 'POST', path: '/v1/bounties/rent-cold/claims', body: { payoutWallet: wallet, leaseId: idOf(0), report: 'x'.repeat(300) } }, 201],
  ];
  const told = async (sent: Sent[]): Promise<Array<[number, string]>> => { const out: Array<[number, string]> = []; for (const one of sent) { const { status, body } = await tell(it, 0, one); out.push([status, body]); } return out; };
  const reads = [get('/v1/residents'), get('/v1/bounties')];
  const [filesBefore, readsBefore] = [files(), await told(reads)];
  // What the host says is known for some seconds, so that it is not asked, for which there is no room either.
  await told([get(`/v1/leases/${idOf(0)}`)]);
  fill();
  assert.deepEqual(await told(writes.map(([sent]) => sent)), writes.map(() => [500, '{"error":"internal"}']));
  assert.deepEqual([files(), await told(reads)], [filesBefore, readsBefore]);
  room();
  assert.deepEqual((await told(writes.map(([sent]) => sent))).map(([status]) => status), writes.map(([, status]) => status));
  const then = await told(reads);
  assert.deepEqual([JSON.parse(then[0]![1]).map(({ web }: { web: string }) => web), JSON.parse(then[1]![1]).bounties[0].pendingClaims], [[`https://h${homeOf(0)}.host0.example`], 2]);
  await it.doors[0]!.stop();
  await it.doors[0]!.start();
  assert.deepEqual(await told(reads), then);
});
