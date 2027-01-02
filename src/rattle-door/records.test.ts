// The books and the hosts of the door in Rattle (rattle/door/src/{ledger,lease,offer,registry,look}.rt), against DoorLedger and HostRegistry.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostRegistry } from '../door/hosts.js';
import { DoorLedger, snapshotOffer, type DoorLease, type LossKind } from '../door/ledger.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import type { Offer } from '../types.js';
import { Asker } from './ask.js';
import { ran } from './programs.js';

const skip = coreRunsHere();
const noStrace = !process.env.PATH?.split(':').some((at) => existsSync(join(at, 'strace'))) && 'there is no strace in PATH';
const SMALL_DISK = process.env.RATTLE_SMALL_DISK;
const [LEDGER, HOSTS] = ['door-ledger.json', 'hosts.json'];
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 27, 9);
const MOST = 100_000;

type Below = (n: number) => number;
type Step = [name: string, ...args: unknown[]];

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const HOST_IDS = Array.from({ length: 5 }, (_, i) => hash(`host ${i}`));
const PAYERS = Array.from({ length: 5 }, (_, i) => `0x${hash(`payer ${i}`).slice(0, 40)}`);

function folder(t: TestContext, under = tmpdir()): string {
  const dir = mkdtempSync(join(under, 'door-records-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** A program with the books of this folder open. */
async function opened(t: TestContext, dir: string, most = MOST, before: string[] = []): Promise<Asker> {
  // Long enough beside the tests of the host, which keep the disk busy.
  const it = new Asker(240_000, before);
  t.after(() => it.stop());
  assert.deepEqual(await it.ask('b', [dir, most, NOW]), []);
  return it;
}

/** Why the books of a folder do not open, or undefined. */
async function refusal(t: TestContext, dir: string): Promise<string | undefined> {
  const it = new Asker();
  t.after(() => it.stop());
  const said = await it.ask('b', [dir, MOST, NOW]);
  it.stop();
  return said?.bad;
}

/** As the ledger writes it: a bigint is a text. */
const json = (v: unknown): any => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)));
/** As the registry writes it. */
const tagged = (v: unknown): any => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? { $bigint: x.toString() } : x)));
const held = (dir: string, name: string): any => JSON.parse(readFileSync(join(dir, name), 'utf8'));
/** Every file of a folder and its bytes. */
const all = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, statSync(join(dir, name)).isDirectory() ? 'a folder' : readFileSync(join(dir, name), 'utf8')]));

// ---- Made-up records

const pick = <T>(below: Below, from: readonly T[]): T => from[below(from.length)]!;
const some = <T extends object>(below: Below, it: T): T | object => (below(2) ? it : {});

function randomOffer(below: Below): Offer {
  const n = (): number => 1 + below(1000);
  return {
    id: `offer-${n()}`, hostId: pick(below, HOST_IDS), url: `https://h${n()}.example`, payTo: pick(below, PAYERS) as `0x${string}`, cpu: n(), memoryMiB: n(), intervalSeconds: 3600, firstTickGraceSeconds: n(),
    // A stranger's host may ask any price.
    tickPrice: pick(below, [7000n, 1n, 2n ** 53n + 1n, 2n ** 64n - 1n, 2n ** 64n, 10n ** 40n]), openPrice: pick(below, [0n, 10n]), statusPrice: 0n,
    images: pick(below, [[], ['charter-home'], ['a', 'é"\\\n']]), hiddenHost: !below(2), hiddenEgress: !below(2), expiresAt: pick(below, [0, NOW]),
    ...some(below, { job: { cpu: n(), memoryMiB: n() } }),
    ...some(below, { home: { diskGiB: n(), retentionDays: 14, slots: n(), ...some(below, { free: 0 }), ...some(below, { root: true }), ...some(below, { shortRetentionDays: 2 }), ...some(below, { http: true, staticWeb: true }), ...some(below, { sleep: { hoursPerPaidHour: 12, places: n() } }) } }),
    ...some(below, { rattle: ['run', 'prove'] }), ...some(below, { xHandle: 'charterhomedev' }),
  } as Offer;
}

const KINDS: LossKind[] = ['settle_failed', 'settle_failed_transient', 'host_refused', 'deposit_timeout'];

function randomLease(below: Below, i: number): DoorLease {
  const offer = randomOffer(below);
  return {
    leaseId: hash(`lease ${i}`).slice(0, 32), offerId: `${offer.hostId}:${offer.id}`, ticksPaidByRenter: below(99), ticksPaidToHost: below(99), losses: pick(below, [0n, 7000n, 2n ** 53n + 1n, 2n ** 64n - 1n]),
    stopped: !below(2), createdAt: NOW - below(9 * DAY), nextIndex: below(99), hostReads: below(9), offer: snapshotOffer(offer),
    ...some(below, { payer: pick(below, PAYERS) }), ...some(below, { lossKind: pick(below, KINDS), lossAt: NOW - below(2 * DAY) }), ...some(below, { lossReversedAt: NOW }), ...some(below, { fee: '1000' }),
    ...some(below, { homeId: hash(`home ${below(20)}`), image: 'charter-home' }), ...some(below, { referral: pick(below, PAYERS) }), ...some(below, { lastTickAt: NOW, paidThrough: NOW + 1 }), ...some(below, { slept: true }),
    ...some(below, { sleeping: pick(below, [{ slept: 0 }, { slept: 5, since: NOW, wake: NOW + 1, every: 3_600_000, awake: 300_000 }, { slept: 7, unsure: NOW }]) }), ...some(below, { outcome: pick(below, ['finished', 'host_failed']) }),
  } as DoorLease;
}

/** Something at every level that no door knows. */
const LATER = { a: [1, null, 'é', 1.5, 1e21, 9007199254740993, { b: false }], $bigint: 'x' };

/** The leases as the ledgers since the first had them (git log src/door/ledger.ts). */
function earlier(): any[] {
  const base = (i: number) => ({ leaseId: `earlier-${i}`, offerId: `${HOST_IDS[0]}:x`, ticksPaidByRenter: 2, ticksPaidToHost: 3, losses: '7000', stopped: true, createdAt: NOW - 90 * DAY });
  const old = { id: 'x', hostPubkey: 'ab'.repeat(32), ilpBase: 'g.toon.x', sealKey: 'cd'.repeat(32), cpu: 1, memoryMiB: 512, intervalSeconds: 3600, tickPrice: '7000', openPrice: '0', statusPrice: '0', images: [], hiddenHost: false, hiddenEgress: false, expiresAt: NOW };
  const first = { id: 'x', hostId: HOST_IDS[0], url: 'https://h.example', payTo: PAYERS[0], cpu: 1, memoryMiB: 512, intervalSeconds: 3600, firstTickGraceSeconds: 300, tickPrice: '7000', openPrice: '0', statusPrice: '0', images: ['charter-home'], hiddenHost: false, hiddenEgress: false, expiresAt: NOW };
  return [
    base(0),
    { ...base(1), payer: PAYERS[0], lossKind: 'settle_failed', lossAt: NOW - 1 },
    { ...base(2), offer: old, nextIndex: 3, hostReads: 1 },
    { ...base(3), offer: { ...old, sealUrl: 'https://x.example/ilp', firstTickGraceSeconds: 300 }, nextIndex: 4, hostReads: 0 },
    { ...base(4), offer: first, nextIndex: 3, hostReads: 0 },
    { ...base(5), offer: { ...first, home: { diskGiB: 10, retentionDays: 14, slots: 2 } }, nextIndex: 3, hostReads: 0, homeId: hash('home 1') },
  ];
}

const strangeLease = (below: Below): any => {
  const l = json(randomLease(below, 900));
  return { later: LATER, ...l, sleeping: { slept: 1, later: LATER }, offer: { ...l.offer, later: LATER, job: { cpu: 1, memoryMiB: 1, later: LATER }, home: { diskGiB: 1, retentionDays: 1, slots: 1, later: LATER, sleep: { hoursPerPaidHour: 12, places: 1, later: LATER } } } };
};

function randomHost(below: Below, i: number): any {
  const url = `https://h${i}.example`;
  return tagged({
    hostId: hash(url), url, state: pick(below, ['probing', 'listed', 'hidden', 'dropped']), registeredAt: NOW - below(9 * DAY),
    probes: { passed: below(9), failed: below(9), consecutiveFailed: below(4), ...some(below, { lastAt: NOW - below(2 * DAY) }), ...some(below, { lastFailedAt: NOW }) },
    leases: { opened: below(99), finished: below(99), hostFailed: below(9), consecutiveHostFailed: below(3) }, intervalsPaid: below(999), homeTested: !below(2),
    ...some(below, { offer: randomOffer(below), offerFetchedAt: NOW, lastSeenAt: NOW }), ...some(below, { operatorDroppedAt: NOW - 1 }),
  });
}

// ---- The tests

test('read and written back: the ledger', { skip }, async (t) => {
  const below = seeded(51);
  const dir = folder(t);
  const file = join(dir, LEDGER);
  const leases = [...earlier(), strangeLease(below), ...Array.from({ length: 200 }, (_, i) => json(randomLease(below, i)))];
  writeFileSync(file, JSON.stringify(leases, null, 2));
  writeFileSync(`${file}.unpaid`, JSON.stringify({ later: LATER, day: '2026-12-27', micro: '9007199254740993' }));
  writeFileSync(`${file}.hostloss`, JSON.stringify({ day: '2026-12-27', hosts: { [HOST_IDS[0]!]: '18446744073709551615', [HOST_IDS[1]!]: 5, [HOST_IDS[2]!]: '7' }, event: 3, later: LATER }));
  // The first form had no sum.
  writeFileSync(`${file}.deposittimeouts`, JSON.stringify({ day: '2026-12-27', hosts: { [HOST_IDS[0]!]: 2, [HOST_IDS[1]!]: -1, [HOST_IDS[2]!]: '2' }, later: LATER }));
  const keys = Array.from({ length: 200 }, (_, i) => hash(`payment ${i}`));
  writeFileSync(`${file}.payments`, `${keys.join('\n')}\nnot a key\n${'AB'.repeat(32)}\n${keys[0]!.slice(0, 40)}`);
  const before = all(dir);

  // What the TypeScript door has of it, with the members that nobody knows.
  const theirs = new DoorLedger(file);
  const want = json(theirs.all());
  const door = await opened(t, dir);
  assert.deepEqual(await door.ask('q', ['all']), want);
  assert.deepEqual(want[6].offer.home.sleep.later, json(LATER));
  const sums: Step[] = [['unpaidToday', NOW], ...HOST_IDS.flatMap((id): Step[] => [['hostLossToday', id, NOW], ['depositTimeoutsToday', id, NOW]]), ['depositTimeoutSpendToday', NOW], ['unpaidToday', NOW + DAY], ['hostLossToday', HOST_IDS[0], NOW + DAY]];
  const same = async (it: DoorLedger): Promise<void> => {
    for (const [name, ...args] of sums) assert.equal(await door.ask('q', [name, ...args]), String((it as any)[name](...args)), name);
    for (const payer of PAYERS) assert.equal(await door.ask('q', ['payerHasLoss', payer.toUpperCase().replace('X', 'x'), NOW]), it.payerHasLoss(payer, NOW));
    for (const key of [...keys, hash('none')]) assert.equal(await door.ask('q', ['hasPayment', key]), it.hasPayment(key));
  };
  await same(theirs);
  // To read changes no file.
  assert.deepEqual(all(dir), before);

  // Every file is written, with one more in each. TypeScript then reads the same.
  const fresh = hash('fresh');
  const [id, host] = [leases[9].leaseId, HOST_IDS[3]];
  const steps: Step[] = [['read', id], ['addUnpaid', '7', NOW], ['hostClaimed', host, '8', NOW, 4, NOW], ['countDepositTimeout', host, NOW], ['addPayment', fresh]];
  assert.deepEqual(await door.ask('l', steps), [null, null, null, '1', true]);
  want[9].hostReads += 1;
  keys.push(fresh);
  const again = new DoorLedger(file);
  assert.deepEqual(json(again.all()), want);
  assert.equal(again.unpaidToday(NOW), 9007199254741000n);
  assert.equal(again.hasPayment(fresh), true);
  await same(again);
  // The members at the top of each file are there, and after those that are known.
  for (const name of ['unpaid', 'hostloss', 'deposittimeouts']) assert.deepEqual([held(dir, `${LEDGER}.${name}`).later, Object.keys(held(dir, `${LEDGER}.${name}`)).at(-1)], [json(LATER), 'later']);
  // The number that JavaScript can't hold is there with all its digits, and the first ledger has got the members it lacked.
  assert.ok(readFileSync(file, 'utf8').includes('9007199254740993'));
  assert.deepEqual(held(dir, LEDGER)[0], { ...earlier()[0], nextIndex: 3, hostReads: 0 });
  // The torn line was ended before the new one.
  assert.deepEqual(readFileSync(`${file}.payments`, 'utf8').split('\n').slice(-3), [keys[0]!.slice(0, 40), fresh, '']);
  for (const name of readdirSync(dir)) assert.ok(name.startsWith(LEDGER) && !name.includes('tmp'), name);

  // And what TypeScript then writes, Rattle reads.
  again.read(id);
  again.addUnpaid(5n, NOW);
  assert.deepEqual(await door.ask('b', [dir, MOST, NOW]), []);
  assert.deepEqual(await door.ask('q', ['all']), json(again.all()));
  await same(again);
});

test('read and written back: the hosts', { skip }, async (t) => {
  const below = seeded(52);
  const dir = folder(t);
  const file = join(dir, HOSTS);
  const strange = randomHost(below, 900);
  const hosts = [
    { ...strange, later: LATER, probes: { ...strange.probes, later: LATER }, leases: { ...strange.leases, later: LATER }, offer: { ...tagged(randomOffer(below)), later: LATER } },
    // The first registry had the time of the next probe.
    { ...randomHost(below, 901), probes: { passed: 1, failed: 0, consecutiveFailed: 0, dueAt: NOW } },
    ...Array.from({ length: 200 }, (_, i) => randomHost(below, i)),
  ];
  const homes = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [hash(`home ${i}`), pick(below, HOST_IDS)]));
  writeFileSync(file, JSON.stringify({ later: LATER, hosts, homes, firstProbes: { day: '2026-12-27', count: 4, later: LATER } }, null, 2));
  const before = all(dir);
  const theirs = new HostRegistry(file);
  const door = await opened(t, dir);
  assert.deepEqual(await door.ask('g', ['all']), tagged(theirs.all()));
  for (const per of [0, 4, 7, 1000]) assert.deepEqual(await door.ask('g', ['dueProbes', NOW, per]), theirs.dueProbes(NOW, theirs.firstProbesToday(NOW), per));
  assert.deepEqual(all(dir), before);

  const id = hosts[5].hostId;
  assert.deepEqual(await door.ask('G', [['leaseOpened', id], ['setHomeHost', hash('home new'), id], ['countFirstProbe', NOW]]), [null, null, null]);
  theirs.leaseOpened(id);
  theirs.setHomeHost(hash('home new'), id);
  theirs.countFirstProbe(NOW);
  // `theirs` has written its own over the same file, so this has Rattle write once more.
  assert.deepEqual(await door.ask('G', [['leaseOpened', id]]), [null]);
  theirs.leaseOpened(id);
  const [ours, text] = [held(dir, HOSTS), readFileSync(file, 'utf8')];
  const both = new HostRegistry(file);
  assert.deepEqual(tagged(both.all()), tagged(theirs.all()));
  assert.equal(both.homeHost(hash('home new')), id);
  assert.equal(both.firstProbesToday(NOW), 5);
  assert.equal(ours.hosts[0].probes.later.a[4], 1e21);
  assert.ok(text.includes('10000000000000000000000000000000000000000'));
});

/** A door in TypeScript that takes the steps of `charter-door ask`. */
function takeLedger(it: DoorLedger, [name, ...a]: Step): unknown {
  if (name === 'open') {
    const [leaseId, offerId, createdAt, offer, fee, homeId, image, referral] = a as any[];
    return it.open({ leaseId, offerId, createdAt, offer, ...(fee ? { fee } : {}), ...(homeId ? { homeId } : {}), ...(image ? { image } : {}), ...(referral ? { referral } : {}) });
  }
  const amounts: Record<string, number> = { loss: 1, addUnpaid: 0, hostClaimed: 1 };
  const args = a.map((v, i) => (v === null ? undefined : i === amounts[name] ? BigInt(v as string) : v));
  return (it as any)[name](...args);
}

test('5,000 random steps: the ledger answers and holds as the one in TypeScript, after a start too', { skip }, async (t) => {
  const below = seeded(53);
  const [mine, other] = [folder(t), folder(t)];
  let theirs = new DoorLedger(join(other, LEDGER), 20);
  const door = await opened(t, mine, 20);
  const ids: string[] = [];
  let at = NOW;
  const next = (): Step => {
    const [id, host] = [pick(below, ids.length ? ids : ['none']), pick(below, HOST_IDS)];
    const amount = pick(below, ['0', '1', '7000', '9007199254740993']);
    const payer = pick(below, [null, null, ...PAYERS, PAYERS[0]!.toUpperCase().replace('X', 'x')]);
    return pick<() => Step>(below, [
      () => { const l = json(randomLease(below, ids.length)); ids.push(l.leaseId); return ['open', l.leaseId, l.offerId, at, l.offer, l.fee ?? null, l.homeId ?? null, l.image ?? null, payer]; },
      () => ['hostTick', id, at, pick(below, [null, at + 5, 0])], () => ['renterTick', id, payer], () => ['outcome', id, pick(below, ['finished', 'host_failed'])],
      () => ['loss', ids.length ? id : 'none', amount, pick(below, KINDS), at, payer], () => ['loss', ids.length ? id : 'none', amount, 'deposit_timeout', at, null],
      () => ['addUnpaid', amount, at], () => ['depositSigned', host], () => ['depositLapsed', host, at], () => ['countDepositTimeout', host, at],
      () => ['hostClaimed', host, amount, at, pick(below, [null, below(200)]), at], () => ['read', id], () => ['addPayment', hash(`p${below(300)}`)],
      () => ['stop', id], () => ['markSlept', id], () => ['unmarkSlept', id], () => ['setSleeping', id, pick(below, [null, { slept: below(9), since: at }])],
    ])();
  };
  let errors = 0;
  for (let i = 0; i < 5000; i++) {
    at += below(40) ? below(60_000) : below(DAY);
    const step = next();
    if (ids.length === 0 && step[0] === 'loss') continue;
    // Whether it was new is what Rattle says besides.
    const isNew = step[0] === 'addPayment' && !theirs.hasPayment(step[1] as string);
    let want: unknown;
    try { want = [step[0] === 'addPayment' ? (takeLedger(theirs, step), isNew) : takeLedger(theirs, step) ?? null]; } catch { want = { bad: 'NoLease' }; errors++; }
    if (step[0] === 'countDepositTimeout') want = json(want).map(String);
    assert.deepEqual(await door.ask('l', [step]), want, JSON.stringify(step));
    for (const [name, ...args] of [['unpaidToday', at], ['depositTimeoutSpendToday', at], ['hostLossToday', pick(below, HOST_IDS), at], ['depositTimeoutsToday', pick(below, HOST_IDS), at]] as Step[]) {
      assert.equal(await door.ask('q', [name, ...args]), String((theirs as any)[name](...args)), `${name} after ${JSON.stringify(step)}`);
    }
    const who = pick(below, PAYERS);
    assert.equal(await door.ask('q', ['payerHasLoss', who, at]), theirs.payerHasLoss(who, at));
    if (i % 250 === 249) {
      for (const name of ['', '.unpaid', '.hostloss', '.deposittimeouts']) if (existsSync(join(other, LEDGER + name))) assert.deepEqual(held(mine, LEDGER + name), held(other, LEDGER + name), name);
      assert.equal(readFileSync(join(mine, `${LEDGER}.payments`), 'utf8'), readFileSync(join(other, `${LEDGER}.payments`), 'utf8'));
      const home = hash(`home ${below(20)}`);
      assert.equal(await door.ask('q', ['homeHasPaidHour', home]), theirs.homeHasPaidHour(home));
      theirs = new DoorLedger(join(other, LEDGER), 20);
      assert.deepEqual(await door.ask('b', [mine, 20, at]), []);
    }
  }
  assert.ok(errors > 0 && ids.length > 200, String(ids.length));
});

test('3,000 random steps: the hosts are as in TypeScript', { skip }, async (t) => {
  const below = seeded(54);
  const [mine, other] = [folder(t), folder(t)];
  let theirs = new HostRegistry(join(other, HOSTS));
  const door = await opened(t, mine);
  const ids = ['none'];
  const states = new Set<string>();
  let [at, forgotten] = [NOW, 0];
  for (let i = 0; i < 3000; i++) {
    at += below(DAY / 4) + (below(100) === 0 ? 31 * DAY : 0);
    const id = pick(below, ids);
    const url = pick(below, [`https://h${below(30)}.example`, `https://H${below(30)}.example:443/`, 'http://h.example', 'https://10.0.0.1', 'x']);
    const step = pick<() => Step>(below, [
      () => ['register', url, at], () => ['setOffer', id, randomOffer(below), at], () => ['probeResult', id, !!below(2), at], () => ['probeResult', id, false, at], () => ['leaseOpened', id], () => ['leaseFinished', id, below(9)],
      () => ['leaseHostFailed', id], () => ['hide', id], () => ['markHomeTested', id], () => ['setHomeHost', hash(`home ${below(9)}`), id], () => ['countFirstProbe', at],
      () => ['forget', pick(below, [[id], ids]), at], () => ['forget', theirs.unheard(at), at],
    ])();
    let want: any;
    try { want = [(theirs as any)[step[0]](...step.slice(1)) ?? null]; } catch { want = { bad: 'NoHost' }; }
    if (want[0]?.hostId) ids.push(want[0].hostId);
    assert.deepEqual(await door.ask('G', [tagged(step)]), want, JSON.stringify(tagged(step)));
    if (step[0] === 'forget' && want[0] > 0) forgotten += want[0];
    assert.deepEqual(await door.ask('g', ['unheard', at]), theirs.unheard(at));
    if (i % 20 === 0) assert.deepEqual(await door.ask('g', ['dueProbes', at, 3]), theirs.dueProbes(at, theirs.firstProbesToday(at), 3));
    if (i % 100 === 99) {
      if (existsSync(join(other, HOSTS))) assert.deepEqual(held(mine, HOSTS), held(other, HOSTS));
      if (below(3) === 0 && ids.length > 1) for (const dir of [mine, other]) HostRegistry.drop(join(dir, HOSTS), pick(seeded(i), ids.slice(1)), at);
      assert.deepEqual(await door.ask('g', ['all']), tagged(theirs.all()));
      for (const { state } of theirs.all()) states.add(state);
      theirs = new HostRegistry(join(other, HOSTS));
      assert.deepEqual(await door.ask('b', [mine, MOST, at]), []);
    }
  }
  assert.deepEqual([...states].sort(), ['dropped', 'hidden', 'listed', 'probing']);
  assert.ok(forgotten > 10, String(forgotten));
});

test('hosts are forgotten in one change with others or not at all, and 300 that wait keep a new one out', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  const url = (i: number): string => `https://h${i}.example`;
  const register = (i: number, at = NOW): Step => ['register', url(i), at];
  await door.ask('G', Array.from({ length: 299 }, (_, i) => register(i, NOW + i)));
  assert.deepEqual(await door.ask('G', [register(299), register(300), register(5), ['probeResult', hash(url(7)), false, NOW], register(300), register(301)]),
    [{ hostId: hash(url(299)), state: 'probing' }, 'full', { hostId: hash(url(5)), state: 'probing' }, null, { hostId: hash(url(300)), state: 'probing' }, 'full']);
  const before = [all(dir), await door.ask('g', ['all'])];
  const later = NOW + 40 * DAY;
  const some = [3, 299, 0, 7, 5, 9000].map((i) => hash(url(i)));
  assert.deepEqual(await door.ask('G', [['setHomeHost', hash('home'), hash(url(5))], ['forget', some, later], register(9000, later), ['setOffer', hash(url(4)), tagged(randomOffer(seeded(1))), later], ['forget', [hash(url(6))], later], ['decline']]), { bad: 'declined' });
  assert.deepEqual([all(dir), await door.ask('g', ['all'])], before);
  chmodSync(dir, 0o500);
  assert.match(((await door.ask('G', [['forget', some, later], register(9000, later)])) as { bad: string }).bad, /^Unwritten/);
  chmodSync(dir, 0o700);
  assert.deepEqual([all(dir), await door.ask('g', ['all'])], before);
  // The one that was probed stays, and one that is not there counts for nothing.
  assert.deepEqual(await door.ask('G', [['forget', some, later]]), [4]);
  const there = new Set(new HostRegistry(join(dir, HOSTS)).all().map(({ hostId }) => hostId));
  assert.deepEqual([there.size, ...some.map((id) => there.has(id))], [297, false, false, false, true, false, false]);
});

test('unblock and hosts drop, run beside it, take effect as with the TypeScript door', { skip }, async (t) => {
  const dir = folder(t);
  const [ledger, hosts] = [join(dir, LEDGER), join(dir, HOSTS)];
  const door = await opened(t, dir);
  const lease = json(randomLease(seeded(1), 1));
  const isBlocked = (now = NOW + 9): Promise<unknown> => door.ask('q', ['payerHasLoss', PAYERS[0], now]);
  await door.ask('l', [['open', 'a', 'x', NOW, lease.offer, null, null, null, null], ['loss', 'a', '5', 'settle_failed', NOW, PAYERS[0]]]);
  assert.equal(await isBlocked(), true);
  // The command is a second DoorLedger on the same file, as in src/door/main.ts.
  new DoorLedger(ledger).unblock(PAYERS[0]!, NOW + 1);
  assert.equal(await isBlocked(), false);
  // A later loss keeps them out again, and lines that are not whole are passed over.
  await door.ask('l', [['loss', 'a', '5', 'settle_failed', NOW + 2, null]]);
  assert.equal(await isBlocked(), true);
  appendFileSync(`${ledger}.unblocks`, `${PAYERS[0]}\n${PAYERS[0]} x\n\n${PAYERS[0]} ${NOW + 1}`);
  assert.equal(await isBlocked(), true);
  appendFileSync(`${ledger}.unblocks`, `\n${PAYERS[0]} ${NOW + 2} later`);
  assert.equal(await isBlocked(), false);
  assert.equal(new DoorLedger(ledger).payerHasLoss(PAYERS[0]!, NOW + 9), false);

  const [{ hostId }] = await door.ask('G', [['register', 'https://a.example', NOW]]);
  await door.ask('G', [['probeResult', hostId, true, NOW]]);
  // A drop for a host that is not here is passed over.
  HostRegistry.drop(hosts, hash('nobody'), NOW + 1);
  HostRegistry.drop(hosts, hostId, NOW + 2);
  assert.deepEqual([(await door.ask('g', ['get', hostId])).state, held(dir, HOSTS).hosts[0].operatorDroppedAt], ['dropped', NOW + 2]);
  // It stays dropped, whatever comes.
  assert.deepEqual(await door.ask('G', [['register', 'https://a.example', NOW + 3], ['probeResult', hostId, true, NOW + 4]]), [{ hostId, state: 'dropped' }, null]);
  assert.deepEqual(tagged(new HostRegistry(hosts).all()), await door.ask('g', ['all']));

  // A drop counts at once also if hosts.json can't be written, and is in it after the next change that can be.
  const [{ hostId: second }] = await door.ask('G', [['register', 'https://b.example', NOW]]);
  chmodSync(dir, 0o500);
  appendFileSync(`${hosts}.drops`, `${second} ${NOW + 5}\n`);
  assert.equal((await door.ask('g', ['get', second])).state, 'dropped');
  assert.equal(held(dir, HOSTS).hosts[1].state, 'probing');
  chmodSync(dir, 0o700);
  assert.deepEqual(await door.ask('G', [['hide', second]]), [null]);
  assert.equal(held(dir, HOSTS).hosts[1].state, 'dropped');
});

/** A change of every file of the ledger. */
const every = (key: string): Step[] => [['read', 'a'], ['open', 'b', 'x', NOW, json(randomLease(seeded(2), 2)).offer, null, null, null, null], ['loss', 'a', '5', 'deposit_timeout', NOW, PAYERS[0]], ['loss', 'b', '6', 'host_refused', NOW, null], ['loss', 'a', '7', 'settle_failed', NOW, PAYERS[1]], ['addPayment', key]];
async function seen(door: Asker): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const it of [['all'], ['unpaidToday', NOW], ['depositTimeoutSpendToday', NOW], ...HOST_IDS.map((id) => ['hostLossToday', id, NOW]), ['payerHasLoss', PAYERS[1], NOW], ['hasPayment', hash('k')], ['hasPayment', hash('first')]]) out.push(await door.ask('q', it));
  return out;
}

test('a change that is declined, or whose write fails, is seen by nobody, in memory or in a file', { skip }, async (t) => {
  const files = ['', '.unpaid', '.hostloss', '.deposittimeouts'].map((it) => LEDGER + it);
  for (const at of ['declined', 'folder', ...files, `${LEDGER}.payments`]) {
    const dir = folder(t);
    // One payment is kept, so that a second forgets the first.
    const door = await opened(t, dir, 1);
    await door.ask('l', [['open', 'a', 'x', NOW, json(randomLease(seeded(1), 1)).offer, null, null, null, null], ['addUnpaid', '1', NOW], ['hostClaimed', HOST_IDS[0], '1', NOW, 1, NOW], ['countDepositTimeout', HOST_IDS[0], NOW], ['addPayment', hash('first')]]);
    const [was, before] = [await seen(door), all(dir)];
    if (at === 'folder') chmodSync(dir, 0o500);
    else if (at.endsWith('.payments')) chmodSync(join(dir, at), 0o400);
    else if (at !== 'declined') mkdirSync(join(dir, `${at}.tmp-rt`, 'x'), { recursive: true });
    for (let i = 0; i < 2; i++) {
      const said = await door.ask('l', at === 'declined' ? [...every(hash('k')), ['decline']] : every(hash('k')));
      assert.match(said.bad, at === 'declined' ? /^declined$/ : /^Unwritten (PermissionDenied|IsADirectory)$/, at);
      assert.deepEqual(await seen(door), was, at);
    }
    chmodSync(dir, 0o700);
    if (at.endsWith('.payments')) chmodSync(join(dir, at), 0o600);
    else if (at !== 'declined') rmSync(join(dir, `${at}.tmp-rt`), { recursive: true, force: true });
    assert.deepEqual(all(dir), before, at);
    // Then it can be written, once, and a start reads what memory has.
    assert.equal((await door.ask('l', every(hash('k')))).length, 6);
    const now = await seen(door);
    assert.notDeepEqual(now, was);
    await door.ask('b', [dir, 1, NOW]);
    assert.deepEqual(await seen(door), now);
  }
});

test('the last file can not be put in its place when the others are: they go back, and the payment is cut out again', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await door.ask('l', [['open', 'a', 'x', NOW, json(randomLease(seeded(1), 1)).offer, null, null, null, null], ['addUnpaid', '1', NOW], ['hostClaimed', HOST_IDS[0], '1', NOW, 1, NOW], ['countDepositTimeout', HOST_IDS[0], NOW], ['addPayment', hash('first')]]);
  const [was, before] = [await seen(door), all(dir)];
  // A folder in the place of the ledger: only the rename fails, after the rest.
  renameSync(join(dir, LEDGER), join(dir, 'aside'));
  mkdirSync(join(dir, LEDGER, 'x'), { recursive: true });
  for (let i = 0; i < 2; i++) assert.match((await door.ask('l', every(hash('k')))).bad, /^Unwritten/);
  assert.deepEqual(await seen(door), was);
  rmSync(join(dir, LEDGER), { recursive: true });
  renameSync(join(dir, 'aside'), join(dir, LEDGER));
  assert.deepEqual(all(dir), before);
  // The next change of anything writes the ledger too, since it is not known what is there.
  rmSync(join(dir, LEDGER));
  assert.deepEqual(await door.ask('l', [['addUnpaid', '1', NOW]]), [null]);
  assert.deepEqual(held(dir, LEDGER), was[0]);
});

test('a full disk: nothing is changed, and what fits is then saved', { skip: skip || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  const dir = folder(t, SMALL_DISK);
  const door = await opened(t, dir);
  const offer = { ...json(randomLease(seeded(1), 1)).offer, images: [] as string[] };
  const open = (id: string, images: string[]): Step => ['open', id, 'x', NOW, { ...offer, images }, null, null, null, null];
  await door.ask('l', [open('a', []), ['addUnpaid', '1', NOW], ['addPayment', hash('first')]]);
  const [was, before] = [await seen(door), all(dir)];
  assert.deepEqual(await door.ask('l', [open('large', ['x'.repeat(100_000)]), ['addUnpaid', '1', NOW], ['addPayment', hash('k')]]), { bad: 'Unwritten StorageFull' });
  assert.deepEqual(await seen(door), was);
  assert.deepEqual(all(dir), before);
  // The disk is filled to the last byte: a payment alone does not fit either.
  writeFileSync(join(dir, 'filler'), Buffer.alloc(1));
  try { for (;;) appendFileSync(join(dir, 'filler'), Buffer.alloc(4096)); } catch { /* It is full. */ }
  assert.deepEqual(await door.ask('l', [['addUnpaid', '1', NOW], ['addPayment', hash('k')]]), { bad: 'Unwritten StorageFull' });
  assert.deepEqual(await door.ask('G', [['register', 'https://a.example', NOW]]), { bad: 'Unwritten StorageFull' });
  assert.deepEqual(await door.ask('g', ['all']), []);
  assert.deepEqual(await seen(door), was);
  rmSync(join(dir, 'filler'));
  assert.deepEqual(all(dir), before);
  assert.deepEqual(await door.ask('l', [open('b', []), ['addPayment', hash('k')]]), [null, true]);
  assert.equal(new DoorLedger(join(dir, LEDGER)).all().length, 2);
});

// ---- The day of the sums

const SUMS = ['unpaid', 'hostloss', 'deposittimeouts'].map((it) => `${LEDGER}.${it}`);
const H = HOST_IDS[0]!;
/** The four sums of a time. */
const sumsAt = async (door: Asker, at: number): Promise<unknown[]> => [await door.ask('q', ['unpaidToday', at]), await door.ask('q', ['hostLossToday', H, at]), await door.ask('q', ['depositTimeoutsToday', H, at]), await door.ask('q', ['depositTimeoutSpendToday', at])];
/** The files as they are after 500 was spent, 40 lost by the host, and 3 hours ran out of time that cost 20, on a day. */
const writeSums = (dir: string, day: string): void => [{ day, micro: '500' }, { day, hosts: { [H]: '40' }, event: 3 }, { day, hosts: { [H]: 3 }, micro: '20' }].forEach((it, i) => writeFileSync(join(dir, SUMS[i]!), JSON.stringify(it)));
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const openLease = (id: string): Step => ['open', id, 'x', NOW, { ...json(randomLease(seeded(1), 1)).offer, hostId: H }, null, null, null, null];
/** Something of each sum: 6 spent, 7 lost by the host, and an hour out of time that cost 5. */
const spend = (at: number): Step[] => [['addUnpaid', '6', at], ['loss', 'a', '7', 'host_refused', at, null], ['countDepositTimeout', H, at], ['loss', 'a', '5', 'deposit_timeout', at, null]];
const [KEPT, ANEW] = [['511', '47', '4', '25'], ['11', '7', '1', '5']];

test('sums of a later day: those of tomorrow go on, those further ahead or of no day begin anew, before and after a start', { skip }, async (t) => {
  const cases: [day: string, now: unknown[], then: unknown[], note: RegExp | null][] = [
    [dayOf(NOW), ['500', '40', '3', '20'], KEPT, null],
    [dayOf(NOW + DAY), ['500', '40', '3', '20'], KEPT, /the day after today by this clock/],
    [dayOf(NOW - DAY), ['0', '0', '0', '0'], ANEW, null],
    ...[dayOf(NOW + 2 * DAY), dayOf(NOW + 365 * DAY), 'zzz', '000', '2026-12-27T', '2026-13-01'].map((day): [string, unknown[], unknown[], RegExp] => [day, ['0', '0', '0', '0'], ANEW, /begin anew/]),
  ];
  for (const [day, now, then, note] of cases) {
    const dir = folder(t);
    writeSums(dir, day);
    const door = new Asker();
    t.after(() => door.stop());
    const notes = await door.ask('b', [dir, MOST, NOW]);
    if (note === null) assert.deepEqual(notes, [], day);
    else {
      assert.equal(notes.length, 3, day);
      SUMS.forEach((name) => assert.ok(notes.some((it: string) => it.startsWith(`${name} `) && note.test(it) && !it.includes(day)), `${day}: ${notes}`));
    }
    assert.deepEqual(await sumsAt(door, NOW), now, day);
    await door.ask('l', [openLease('a')]);
    assert.ok(Array.isArray(await door.ask('l', spend(NOW))), day);
    assert.deepEqual(await sumsAt(door, NOW), then, day);
    const kept = then === KEPT ? day : dayOf(NOW);
    SUMS.forEach((name) => assert.equal(held(dir, name).day, kept, day));
    assert.equal(held(dir, SUMS[1]!).event, 3);
    assert.equal((await door.ask('b', [dir, MOST, NOW])).length, day === dayOf(NOW + DAY) ? 3 : 0);
    assert.deepEqual(await sumsAt(door, NOW), then, day);
    // And when that day comes, by a right clock, its sums are there.
    if (then === KEPT && note) assert.deepEqual(await sumsAt(door, NOW + DAY), then);
  }
});

test('each of the three files alone may have a day that is ahead', { skip }, async (t) => {
  for (const [i, name] of SUMS.entries()) for (const [ahead, sums] of [[1, KEPT], [365, ANEW]] as const) {
    const dir = folder(t);
    writeSums(dir, dayOf(NOW));
    const it = held(dir, name);
    writeFileSync(join(dir, name), JSON.stringify({ ...it, day: dayOf(NOW + ahead * DAY) }));
    const door = new Asker();
    t.after(() => door.stop());
    assert.match(String(await door.ask('b', [dir, MOST, NOW])), new RegExp(`^${name.replaceAll('.', '\\.')} [^,]*$`));
    await door.ask('l', [openLease('a'), ...spend(NOW)]);
    const want = [[0], [1], [2, 3]][i]!;
    assert.deepEqual(await sumsAt(door, NOW), KEPT.map((sum, k) => (want.includes(k) ? sums[k] : sum)), `${name} ${ahead}`);
  }
});

test('a clock that was ahead and is right again', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await door.ask('l', [openLease('a'), ...spend(NOW + 365 * DAY)]);
  assert.deepEqual(await sumsAt(door, NOW), ['0', '0', '0', '0']);
  await door.ask('l', spend(NOW));
  await door.ask('l', spend(NOW));
  assert.deepEqual(await sumsAt(door, NOW), ['22', '14', '2', '10']);
  // Across midnight: what comes late is in the sums of the day that has begun, and takes nothing away.
  const midnight = Date.UTC(2026, 11, 28);
  await door.ask('l', spend(midnight + 1));
  assert.deepEqual(await sumsAt(door, midnight + 1), ANEW);
  await door.ask('l', spend(midnight - 1));
  for (const at of [midnight - 1, midnight + 2]) assert.deepEqual(await sumsAt(door, at), ['22', '14', '2', '10']);
  await door.ask('b', [dir, MOST, midnight + 3]);
  assert.deepEqual(await sumsAt(door, midnight + 3), ['22', '14', '2', '10']);
  // The lease has each loss, whatever the day.
  assert.equal((await door.ask('q', ['get', 'a'])).losses, String(5 * 12));
});

test('sums further ahead than tomorrow are gone for good: they do not stand again when their day comes near', { skip }, async (t) => {
  const far = NOW + 365 * DAY;
  const none = ['0', '0', '0', '0'];
  // Found at a start. The number of the last event stays.
  const dir = folder(t);
  writeSums(dir, dayOf(far));
  const door = new Asker();
  t.after(() => door.stop());
  assert.equal((await door.ask('b', [dir, MOST, NOW])).length, 3);
  assert.deepEqual(SUMS.map((name) => held(dir, name)), [{ day: dayOf(NOW), micro: '0' }, { day: dayOf(NOW), hosts: {}, event: 3 }, { day: dayOf(NOW), hosts: {}, micro: '0' }]);
  assert.deepEqual(await sumsAt(door, far - DAY), none);
  // Found by a question, when the clock is right again.
  await door.ask('l', [openLease('a'), ...spend(far)]);
  assert.deepEqual(await sumsAt(door, far), ANEW);
  assert.deepEqual(await sumsAt(door, NOW), none);
  for (const name of SUMS) assert.equal(held(dir, name).day, dayOf(NOW));
  assert.deepEqual(await sumsAt(door, far), none);
  assert.deepEqual(await door.ask('b', [dir, MOST, far - DAY]), []);
  assert.deepEqual(await sumsAt(door, far - DAY), none);
  // Where the files can't be written they are gone in memory, and in the files with the next change.
  await door.ask('l', spend(far));
  chmodSync(dir, 0o500);
  assert.deepEqual(await sumsAt(door, NOW), none);
  assert.deepEqual(await sumsAt(door, far), none);
  chmodSync(dir, 0o700);
  assert.deepEqual(await door.ask('l', [['read', 'a']]), [null]);
  for (const name of SUMS) assert.equal(held(dir, name).day, dayOf(NOW));
});

test('a deposit that lapsed is credited to the sums that its loss is in, and to no others', { skip }, async (t) => {
  const midnight = Date.UTC(2026, 11, 28);
  const lapse: Step = ['depositLapsed', H, midnight + 9];
  const loss = (at: number): Step => ['loss', 'a', '5', 'deposit_timeout', at, null];
  const spent = async (door: Asker): Promise<unknown[]> => { const [unpaid, , , timeouts] = await sumsAt(door, midnight + 9); return [unpaid, timeouts]; };
  const cases: [steps: Step[], want: string[]][] = [
    // A late call, counted into the new day.
    [[['addUnpaid', '6', midnight + 1], ['countDepositTimeout', H, midnight + 1], loss(midnight - 1), lapse], ['6', '0']],
    // Counted into the day before, which is over.
    [[loss(midnight - 1), ['addUnpaid', '6', midnight + 1], loss(midnight + 1), ['open', 'b', 'x', NOW, { ...json(randomLease(seeded(1), 1)).offer, hostId: HOST_IDS[1] }, null, null, null, null], ['depositSigned', H], lapse], ['11', '5']],
    [[loss(midnight - 1), ['addUnpaid', '6', midnight + 1], lapse], ['6', '0']],
    // The day was begun anew between the two.
    [[loss(midnight + 1), ['addUnpaid', '1', midnight + 400 * DAY], ['addUnpaid', '6', midnight + 2], lapse], ['6', '0']],
  ];
  for (const [steps, want] of cases) {
    const door = await opened(t, folder(t));
    await door.ask('l', [openLease('a')]);
    for (const step of steps) assert.ok(Array.isArray(await door.ask('l', [step])));
    assert.deepEqual(await spent(door), want, JSON.stringify(steps));
  }
});

test('an event of the key program from a day that is over counts nothing and takes nothing away, however old', { skip }, async (t) => {
  for (const [ago, sum] of [[0, '45'], [1, '40'], [2, '40'], [30, '40']] as const) for (const stored of [NOW, NOW + DAY]) {
    const dir = folder(t);
    writeSums(dir, dayOf(stored));
    const door = new Asker();
    t.after(() => door.stop());
    await door.ask('b', [dir, MOST, NOW]);
    assert.deepEqual(await door.ask('l', [['hostClaimed', H, '5', NOW - ago * DAY, 9, NOW], ['hostClaimed', H, '5', NOW, 9, NOW]]), [null, null]);
    assert.equal(await door.ask('q', ['hostLossToday', H, NOW]), sum, `${ago} ${dayOf(stored)}`);
    assert.equal(held(dir, SUMS[1]!).event, 9);
  }
});

test('such an event does not replace the sums of an older day either: it is noted', { skip }, async (t) => {
  for (const ago of [1, 2, 30]) for (const stored of [NOW - DAY, NOW - 5 * DAY]) {
    const dir = folder(t);
    writeSums(dir, dayOf(stored));
    const door = await opened(t, dir);
    assert.deepEqual(await door.ask('l', [['hostClaimed', H, '5', NOW - ago * DAY, 9, NOW]]), [null]);
    assert.deepEqual(held(dir, SUMS[1]!), { day: dayOf(stored), hosts: { [H]: '40' }, event: 9 }, `${ago}`);
  }
});

test('look says when the day of a sum is ahead of the clock', { skip }, async (t) => {
  for (const [day, status, word] of [[dayOf(Date.now()), 0, null], [dayOf(Date.now() + DAY), 0, 'note'], [dayOf(Date.now() + 9 * DAY), 1, 'wrong'], ['zzz', 1, 'wrong']] as const) {
    const dir = folder(t);
    writeSums(dir, day);
    const it = await ran(['look', dir], {});
    assert.equal(it.status, status, it.output);
    const said = JSON.parse(it.output);
    for (const name of SUMS) assert.deepEqual(Object.keys(said[name]).filter((key) => key === 'note' || key === 'wrong'), word ? [word] : [], it.output);
    assert.ok(!it.output.includes(day));
  }
});

test('a file that can not be read stops the start, by its name, and is left as it is', { skip }, async (t) => {
  const secret = 'words-of-a-renter';
  const lease = json(randomLease(seeded(1), 1));
  const host = { ...randomHost(seeded(1), 1), offer: tagged(randomOffer(seeded(3))) };
  const registry = (it: object): string => JSON.stringify({ hosts: [host, { ...host, ...it }], homes: {}, firstProbes: { day: '', count: 0 } });
  // The file, its text, whether TypeScript starts with it, and what Rattle says.
  const cases: [name: string, text: string, theyStart: boolean, why: RegExp | null][] = [
    ...[LEDGER, `${LEDGER}.unpaid`, `${LEDGER}.hostloss`, `${LEDGER}.deposittimeouts`, HOSTS].flatMap((name) => ['', `[{"${secret}`, `${secret}`].map((text): [string, string, boolean, RegExp] => [name, text, false, /it is not JSON$/])),
    // A file of another shape counts as an empty one in both.
    ...['unpaid', 'hostloss', 'deposittimeouts'].map((it): [string, string, boolean, null] => [`${LEDGER}.${it}`, `{"day":5,"micro":"${secret}"}`, true, null]),
    [LEDGER, '{}', false, /it is not a list$/], [LEDGER, 'null', false, /it is not a list$/],
    [LEDGER, JSON.stringify([lease, { ...lease, losses: secret }]), false, /record 2 has a wrong or missing losses$/],
    [LEDGER, JSON.stringify([lease, { ...lease, losses: undefined }]), false, /record 2 has a wrong or missing losses$/],
    [HOSTS, '[]', false, /it is not an object$/], [HOSTS, '{}', false, /it has no list `hosts`$/], [HOSTS, '{"hosts":[]}', false, /it has no object `homes`$/],
    // The TypeScript door starts with these and goes wrong later, when it counts with them.
    [HOSTS, '{"hosts":[],"homes":{}}', true, /`firstProbes`$/],
    [LEDGER, JSON.stringify([{ ...lease, losses: '-5' }]), true, /record 1 .* losses$/],
    [LEDGER, JSON.stringify([{ ...lease, losses: '18446744073709551616' }]), true, /record 1 .* losses$/],
    [LEDGER, JSON.stringify([{ ...lease, ticksPaidToHost: secret }]), true, /record 1 .* ticksPaidToHost$/],
    [LEDGER, JSON.stringify([{ ...lease, ticksPaidByRenter: -1 }]), true, /record 1 .* ticksPaidByRenter$/],
    [LEDGER, JSON.stringify([{ ...lease, createdAt: 1.5 }]), true, /record 1 .* createdAt$/],
    [LEDGER, JSON.stringify([{ ...lease, lossKind: secret }]), true, /record 1 .* lossKind$/],
    [LEDGER, JSON.stringify([{ ...lease, stopped: undefined }]), true, /record 1 .* stopped$/],
    [LEDGER, JSON.stringify([{ ...lease, leaseId: undefined }]), true, /record 1 .* leaseId$/],
    [LEDGER, JSON.stringify([{ ...lease, offer: { ...lease.offer, tickPrice: secret } }]), true, /record 1 .* tickPrice$/],
    [LEDGER, JSON.stringify([{ ...lease, offer: secret }]), true, /record 1 .* offer$/],
    [HOSTS, registry({ state: secret }), true, /host 2 .* state$/], [HOSTS, registry({ url: 5 }), true, /host 2 .* url$/], [HOSTS, registry({ probes: {} }), true, /host 2 .* probes\.passed$/],
    [HOSTS, registry({ offer: { ...host.offer, tickPrice: '7000' } }), true, /host 2 .* tickPrice$/],
  ];
  for (const [name, text, theyStart, why] of cases) {
    const dir = folder(t);
    writeFileSync(join(dir, name), text);
    const before = all(dir);
    const start = (): unknown => (name === HOSTS ? new HostRegistry(join(dir, name)) : new DoorLedger(join(dir, LEDGER)));
    if (theyStart) start();
    else assert.throws(start, undefined, `${name}: ${text}`);
    const said = await refusal(t, dir);
    if (why === null) assert.equal(said, undefined, `${name}: ${text}`);
    else {
      assert.match(said ?? 'it starts', why, `${name}: ${text}`);
      assert.ok(said!.startsWith(`can't read ${name} in CHARTER_DATA_DIR: `) && !said!.includes(secret), said);
    }
    // `look` says the same, writes nothing and quotes nothing.
    const looked = await ran(['look', dir], {});
    const shown = JSON.parse(looked.output)[name];
    if (why !== null) assert.deepEqual([looked.status, shown.wrong], [1, said]);
    else assert.match(shown.wrong, /count from 0$/);
    assert.ok(!looked.output.includes(secret));
    assert.deepEqual(all(dir), before);
  }
  for (const name of [LEDGER, `${LEDGER}.payments`, HOSTS]) {
    const dir = folder(t);
    mkdirSync(join(dir, name));
    assert.match((await refusal(t, dir)) ?? 'it starts', new RegExp(`^can't read ${name.replaceAll('.', '\\.')} in CHARTER_DATA_DIR: `));
  }
});

test('the paid hours with their transactions: added beside the ledger, and counted as in TypeScript', { skip }, async (t) => {
  const [mine, other] = [folder(t), folder(t)];
  const door = await opened(t, mine);
  const theirs = new DoorLedger(join(other, LEDGER));
  const offer = json(randomLease(seeded(1), 1)).offer;
  for (const id of ['a', 'ab']) {
    for (const step of [['open', id, 'x', NOW, offer, null, null, null, null], ['renterTick', id, null], ['renterTick', id, null]] as Step[]) { await door.ask('l', [step]); takeLedger(theirs, step); }
  }
  const file = 'tick-txs.jsonl';
  for (const dir of [mine, other]) writeFileSync(join(dir, file), `{"leaseId":"a","tick":1,"tx":"0x0","at":${NOW}}\n{"leaseId":"a","tick":\n{"leaseId":"a","tx":5,"at":${NOW}}\n`);
  for (const [id, tx, at] of [['a', '0x1', NOW + 1], ['ab', '0x2', NOW + 1], ['a', '0x1', NOW + 2], ['a', '0x3', NOW + 3], ['none', '0x4', NOW + 3]] as [string, string, number][]) {
    assert.equal(await door.ask('x', ['tickTx', id, tx, at]), null);
    theirs.tickTx(id, tx, at);
  }
  assert.equal(readFileSync(join(mine, file), 'utf8'), readFileSync(join(other, file), 'utf8'));
  for (const [id, from, to] of [['a', NOW, NOW + 3], ['a', NOW, NOW + 4], ['a', NOW + 1, NOW + 2], ['ab', 0, NOW * 2], ['none', 0, NOW * 2], ['b', 0, NOW * 2]] as [string, number, number][]) {
    assert.equal(await door.ask('x', ['ticksSettledIn', id, from, to]), String(theirs.ticksSettledIn(id, from, to)));
  }
  // One that can't be written is dropped: a receipt never fails a payment.
  rmSync(join(mine, file));
  mkdirSync(join(mine, file));
  assert.equal(await door.ask('x', ['tickTx', 'a', '0x9', NOW]), null);
  assert.deepEqual(await door.ask('x', ['ticksSettledIn', 'a', 0, NOW * 2]), { bad: 'Unread' });
  assert.throws(() => { rmSync(join(other, file)); mkdirSync(join(other, file)); theirs.ticksSettledIn('a', 0, NOW * 2); });
});

test('look counts the records of a folder, names none, and changes nothing', { skip }, async (t) => {
  const below = seeded(55);
  const dir = folder(t);
  const none = await ran(['look', join(dir, 'none')], {});
  assert.deepEqual([none.status, JSON.parse(none.output), existsSync(join(dir, 'none'))], [1, { wrong: 'there is no such folder' }, false]);
  const leases = [...earlier(), strangeLease(below), ...Array.from({ length: 142 }, (_, i) => json(randomLease(below, i)))];
  writeFileSync(join(dir, LEDGER), JSON.stringify(leases, null, 2));
  writeFileSync(join(dir, `${LEDGER}.unpaid`), '{"day":"2026-12-27","micro":"9007199254740993"}');
  writeFileSync(join(dir, `${LEDGER}.payments`), `${hash('1')}\nx\n${hash('2')}\n${hash('3').slice(9)}`);
  writeFileSync(join(dir, `${LEDGER}.unblocks`), `${PAYERS[0]} 5\n`);
  const hosts = Array.from({ length: 20 }, (_, i) => randomHost(below, i));
  writeFileSync(join(dir, HOSTS), JSON.stringify({ hosts, homes: { [hash('home')]: HOST_IDS[0] }, firstProbes: { day: '', count: 0 } }));
  const before = all(dir);
  const [{ status, output, error }, times] = [await ran(['look', dir], {}), readdirSync(dir).map((name) => statSync(join(dir, name)).mtimeMs)];
  assert.deepEqual([status, error], [0, '']);
  const said = JSON.parse(output);
  const sum = (it: (l: any) => number | bigint): string => leases.reduce((n, l) => n + BigInt(it(l)), 0n).toString();
  const total = BigInt(sum((l) => BigInt(l.losses)));
  assert.deepEqual({ ...said[LEDGER], bytesAsWritten: '' }, {
    leases: '149', stopped: sum((l) => (l.stopped ? 1 : 0)), ofHomes: sum((l) => (l.homeId ? 1 : 0)), fromBeforeHttps: '4', withUnknownMembers: '1', ticksPaidByRenter: sum((l) => l.ticksPaidByRenter), ticksPaidToHost: sum((l) => l.ticksPaidToHost),
    losses: String(total > 2n ** 64n - 1n ? 2n ** 64n - 1n : total), hostReads: sum((l) => l.hostReads ?? 0), bytesAsWritten: '',
  });
  assert.deepEqual([said[`${LEDGER}.payments`], said[`${LEDGER}.unblocks`], said[`${LEDGER}.unpaid`], said[`${LEDGER}.hostloss`], said[`${HOSTS}.drops`]], [{ lines: '2', passedOver: ['2', '4'] }, { lines: '1' }, { micro: '9007199254740993' }, null, null]);
  assert.deepEqual([said[HOSTS].hosts, said[HOSTS].homes, said[HOSTS].listed, said[HOSTS].withOtherUrl, said[HOSTS].withOtherId], ['20', '1', String(hosts.filter((h) => h.state === 'listed').length), '0', '0']);
  for (const word of [...leases.map((l) => l.leaseId), ...PAYERS, ...HOST_IDS, ...hosts.flatMap((h) => [h.hostId, h.url]), hash('1'), '2026-12-27', 'later']) assert.ok(!output.includes(word), word);
  assert.deepEqual(all(dir), before);
  assert.deepEqual(readdirSync(dir).map((name) => statSync(join(dir, name)).mtimeMs), times);
});

test('look counts the hosts whose URL does not read back as itself, and those whose id is not that of their URL', { skip }, async (t) => {
  const below = seeded(56);
  const dir = folder(t);
  const urls = ['https://h1.example', 'https://H2.example', 'https://h3.example/', 'http://h4.example', 'https://10.0.0.1', 'https://h5.example:8443'];
  const hosts = urls.map((url, i) => ({ ...randomHost(below, i), url, hostId: hash(url) }));
  hosts.push({ ...randomHost(below, 9), hostId: hash('another') });
  writeFileSync(join(dir, HOSTS), JSON.stringify({ hosts, homes: {}, firstProbes: { day: '', count: 0 } }));
  const { status, output } = await ran(['look', dir], {});
  const said = JSON.parse(output)[HOSTS];
  assert.deepEqual([status, said.hosts, said.withOtherUrl, said.withOtherId], [0, '7', '4', '1'], output);
  for (const { url, hostId } of hosts) assert.ok(!output.includes(url) && !output.includes(hostId));
});

test('32 threads change one lease at once, and no hour is lost', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await door.ask('l', [['open', 'a', 'x', NOW, json(randomLease(seeded(1), 1)).offer, null, null, null, null]]);
  assert.match(await door.ask('M', [32, 50, 'a', null]), /^\d+$/);
  assert.equal((await door.ask('q', ['get', 'a'])).ticksPaidByRenter, 1600);
  assert.equal(new DoorLedger(join(dir, LEDGER)).get('a')!.ticksPaidByRenter, 1600);
});

test('killed at any moment of a change: the ledger is whole, and no hour that was booked is gone', { skip }, async (t) => {
  const below = seeded(56);
  const dir = folder(t);
  const first = await opened(t, dir);
  await first.ask('l', [['open', 'a', 'x', NOW, json(randomLease(seeded(1), 1)).offer, null, null, null, null]]);
  first.stop();
  let had = 0;
  for (let i = 0; i < 40; i++) {
    const door = await opened(t, dir);
    // Those that were answered before it was killed have to be there.
    for (let k = below(5); k > 0; k--) { await door.ask('l', [['renterTick', 'a', null]]); had++; }
    const cut = door.ask('M', [4, 100_000, 'a', null]).then(() => 'done', () => 'killed');
    await new Promise((resolve) => setTimeout(resolve, below(30)));
    door.stop();
    assert.equal(await cut, 'killed');
    const now = new DoorLedger(join(dir, LEDGER)).get('a')!.ticksPaidByRenter;
    assert.ok(now >= had, `${now} of ${had}`);
    had = now;
  }
  assert.ok(had > 100, String(had));
});

test('where the two doors read a file in another way', { skip }, async (t) => {
  const lease = { ...json(randomLease(seeded(1), 1)), losses: '0' };
  const day = '2026-12-27';
  const over = (2n ** 64n).toString();
  const dir = folder(t);
  const file = join(dir, LEDGER);
  // Half of a surrogate pair, and sums over 64 bits.
  writeFileSync(file, JSON.stringify([{ ...lease, image: 'a\ud800' }]));
  writeFileSync(`${file}.unpaid`, JSON.stringify({ day, micro: over }));
  writeFileSync(`${file}.hostloss`, JSON.stringify({ day, hosts: { [HOST_IDS[0]!]: over } }));
  const [door, theirs] = [await opened(t, dir), new DoorLedger(file)];
  assert.deepEqual([(await door.ask('q', ['all']))[0].image, theirs.all()[0]!.image], ['a\ufffd', 'a\ud800']);
  assert.deepEqual([await door.ask('q', ['unpaidToday', NOW]), await door.ask('q', ['hostLossToday', HOST_IDS[0], NOW])], Array(2).fill((2n ** 64n - 1n).toString()));
  assert.equal(theirs.unpaidToday(NOW), 2n ** 64n);
  // A sum at the largest number stays there. For Rattle nothing has changed, so the file is not written.
  assert.deepEqual(await door.ask('l', [['addUnpaid', '5', NOW]]), [null]);
  assert.equal(await door.ask('q', ['unpaidToday', NOW]), (2n ** 64n - 1n).toString());
  assert.equal(held(dir, `${LEDGER}.unpaid`).micro, over);

  // A loss of a lease that is not there.
  const was = theirs.unpaidToday(NOW);
  assert.throws(() => theirs.loss('none', 1n, 'settle_failed', NOW));
  assert.equal(theirs.unpaidToday(NOW), was + 1n);
  const before = all(dir);
  assert.deepEqual(await door.ask('l', [['loss', 'none', '1', 'settle_failed', NOW, null]]), { bad: 'NoLease' });
  assert.deepEqual(all(dir), before);

  // Many arrays one inside another, and bytes that are not UTF-8.
  for (const text of [JSON.stringify([{ ...lease, later: JSON.parse('['.repeat(70) + ']'.repeat(70)) }]), Buffer.concat([Buffer.from('[{"leaseId":"'), Buffer.from([0xff]), Buffer.from(JSON.stringify(lease).replace('{"leaseId":"', '') + ']')])]) {
    const other = folder(t);
    writeFileSync(join(other, LEDGER), text);
    assert.equal(new DoorLedger(join(other, LEDGER)).all().length, 1);
    assert.match((await refusal(t, other)) ?? 'it starts', /door-ledger\.json in CHARTER_DATA_DIR: it is not JSON$/);
  }
});

test('killed during changes that write several files: no sum is below what the leases have, and no hour is without its payment', { skip }, async (t) => {
  const below = seeded(57);
  const dir = folder(t);
  const first = await opened(t, dir);
  await first.ask('l', [openLease('a')]);
  first.stop();
  let had = 0n;
  // On a busy machine less is written before each kill, so it may take more of them.
  for (let i = 0; i < 150 || (had <= 100n && i < 1000); i++) {
    const door = await opened(t, dir);
    const cut = door.ask('M', [2, 100_000, 'a', NOW + i]).then(() => 'done', () => 'killed');
    await new Promise((resolve) => setTimeout(resolve, 5 + below(20)));
    door.stop();
    assert.equal(await cut, 'killed');
    const theirs = new DoorLedger(join(dir, LEDGER));
    const { losses, ticksPaidByRenter } = theirs.get('a')!;
    assert.equal(losses, BigInt(ticksPaidByRenter));
    assert.ok(losses >= had && theirs.unpaidToday(NOW) >= losses, `${theirs.unpaidToday(NOW)} of ${losses}, after ${i}`);
    const keys = existsSync(join(dir, `${LEDGER}.payments`)) ? readFileSync(join(dir, `${LEDGER}.payments`), 'utf8').split('\n').length - 1 : 0;
    assert.ok(keys >= ticksPaidByRenter, `${keys} keys for ${ticksPaidByRenter}`);
    had = losses;
  }
  assert.ok(had > 100n, String(had));
});

test('files that go back do so in reverse, the leases first', { skip: skip || noStrace }, async (t) => {
  const dir = folder(t);
  const log = join(folder(t), 'log');
  const door = await opened(t, dir, MOST, ['strace', '-f', '-e', 'trace=rename,renameat,renameat2', '-o', log]);
  await door.ask('l', [openLease('a'), ['addUnpaid', '1', NOW], ['hostClaimed', H, '1', NOW, 1, NOW], ['countDepositTimeout', H, NOW]]);
  rmSync(join(dir, LEDGER));
  mkdirSync(join(dir, LEDGER, 'x'), { recursive: true });
  const names = (): string[] => [...readFileSync(log, 'utf8').matchAll(/", (?:AT_FDCWD, )?"([^"]+)"/g)].map((m) => m[1]!.split('/').at(-1)!);
  const before = names().length;
  assert.match((await door.ask('l', [...spend(NOW)])).bad, /^Unwritten/);
  await door.end();
  const [unpaid, hostLoss, timeouts] = SUMS;
  assert.deepEqual(names().slice(before), [timeouts, hostLoss, unpaid, LEDGER, LEDGER, unpaid, hostLoss, timeouts]);
});

test('the leases can not go back: the sums put before them stay, so they are not below the losses', { skip: skip || noStrace }, async (t) => {
  const setUp: Step[] = [openLease('a'), ['addUnpaid', '1', NOW], ['hostClaimed', H, '1', NOW, 1, NOW], ['countDepositTimeout', H, NOW]];
  const log = join(folder(t), 'log');
  const count = await opened(t, folder(t), MOST, ['strace', '-f', '-e', 'trace=fsync', '-o', log]);
  await count.ask('l', setUp);
  await count.ask('l', spend(NOW));
  await count.end();
  // The last sync is that of the folder, after the leases got their name. It fails, and so does the next, of the old leases.
  const last = readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('fsync(')).length;
  const dir = folder(t);
  const door = await opened(t, dir, MOST, ['strace', '-f', '-o', '/dev/null', '-e', 'trace=fsync', '-e', `inject=fsync:error=EIO:when=${last}..${last + 1}`]);
  await door.ask('l', setUp);
  const was = await door.ask('q', ['all']);
  assert.match((await door.ask('l', spend(NOW))).bad, /^Unwritten/);
  assert.deepEqual(await door.ask('q', ['all']), was);
  assert.equal(held(dir, LEDGER)[0].losses, '12');
  assert.deepEqual(SUMS.map((name) => held(dir, name)), [{ day: dayOf(NOW), micro: '12' }, { day: dayOf(NOW), hosts: { [H]: '8' }, event: 1 }, { day: dayOf(NOW), hosts: { [H]: 2 }, micro: '5' }]);
  // The next change that can be written has what memory has.
  assert.deepEqual(await door.ask('l', [['addUnpaid', '1', NOW]]), [null]);
  assert.deepEqual([held(dir, LEDGER)[0].losses, held(dir, SUMS[0]!).micro, held(dir, SUMS[1]!).hosts[H]], ['0', '2', '1']);
});

test('a sleep whose period is too large for a file: the largest is kept, and the change is written', { skip }, async (t) => {
  const most = 9_007_199_254_740_000;
  for (const minutes of [150_119_987_579, 150_119_987_580, 2 ** 53 - 1]) {
    const dir = folder(t);
    const sleeping = { slept: 5, since: NOW, wake: NOW + 1, every: minutes * 60_000, awake: 300_000 };
    const door = await opened(t, dir);
    const [period, most64] = [BigInt(minutes) * 60_000n, 2n ** 64n - 1n];
    assert.deepEqual(await door.ask('l', [openLease('a'), ['setSleeping', 'a', { ...sleeping, every: 1 }, String(period > most64 ? most64 : period)]]), [null, null]);
    const want = { ...sleeping, every: most };
    assert.deepEqual(held(dir, LEDGER)[0].sleeping, want);
    // TypeScript writes it, and Rattle starts with that.
    new DoorLedger(join(dir, LEDGER)).setSleeping('a', sleeping);
    assert.equal(held(dir, LEDGER)[0].sleeping.every, sleeping.every);
    assert.deepEqual(await door.ask('b', [dir, MOST, NOW]), []);
    assert.deepEqual((await door.ask('q', ['get', 'a'])).sleeping, want);
    assert.deepEqual(await door.ask('l', [['read', 'a']]), [null]);
    assert.deepEqual(held(dir, LEDGER)[0].sleeping, want);
  }
});

test('a host that names a paid time too large for a file: the hour is booked without it', { skip }, async (t) => {
  const [mine, other] = [folder(t), folder(t)];
  const [door, theirs] = [await opened(t, mine), new DoorLedger(join(other, LEDGER))];
  for (const step of [openLease('a'), ['hostTick', 'a', NOW, NOW + 5]] as Step[]) { await door.ask('l', [step]); takeLedger(theirs, step); }
  for (const until of ['9007199254740992', '18446744073709551615']) {
    assert.deepEqual(await door.ask('l', [['hostTick', 'a', NOW + 1, until]]), [null]);
    theirs.hostTick('a', NOW + 1, Number(until));
  }
  assert.deepEqual(held(mine, LEDGER), held(other, LEDGER));
  assert.deepEqual([held(mine, LEDGER)[0].ticksPaidToHost, held(mine, LEDGER)[0].paidThrough], [3, NOW + 5]);
});

test('members of a new offer that nobody knows are not kept, so a host can not make a file that does not open', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  const [{ hostId }] = await door.ask('G', [['register', 'https://a.example', NOW]]);
  const offer = tagged(randomOffer(seeded(3)));
  const deep = JSON.parse('['.repeat(61) + ']'.repeat(61));
  assert.deepEqual(await door.ask('G', [['setOffer', hostId, { ...offer, later: deep, job: { cpu: 1, memoryMiB: 1, later: 1 }, home: { diskGiB: 1, retentionDays: 1, slots: 1, later: 1, sleep: { hoursPerPaidHour: 12, places: 1, later: 1 } } }, NOW]]), [null]);
  assert.deepEqual(await door.ask('b', [dir, MOST, NOW]), []);
  const known = { ...offer, job: { cpu: 1, memoryMiB: 1 }, home: { diskGiB: 1, retentionDays: 1, slots: 1, sleep: { hoursPerPaidHour: 12, places: 1 } } };
  assert.deepEqual(held(dir, HOSTS).hosts[0].offer, known);
  // The ledger does not keep them either.
  const { offer: terms } = json(randomLease(seeded(1), 1));
  const open: Step = ['open', 'a', 'x', NOW, { ...terms, later: deep, job: { cpu: 1, memoryMiB: 1, later: 1 }, home: { ...known.home, later: 1, sleep: { ...known.home.sleep, later: 1 } } }, null, null, null, null];
  assert.deepEqual(await door.ask('l', [open]), [null]);
  assert.deepEqual(held(dir, LEDGER)[0].offer, { ...terms, job: known.job, home: known.home });
});

test('the paid hours of a file of 60 MiB are counted as in TypeScript, in little memory', { skip }, async (t) => {
  const below = seeded(58);
  const dir = folder(t);
  const file = join(dir, 'tick-txs.jsonl');
  const ids = Array.from({ length: 40 }, (_, i) => hash(`lease ${i}`).slice(0, 32));
  // Lines of many lengths, so that they are cut at each place by whatever is read at once. Some are torn, and one is far too long.
  const lines: string[] = [];
  for (let size = 0, i = 0; size < 60 << 20; i++) {
    const line = JSON.stringify({ leaseId: pick(below, ids), tick: i, tx: `0x${hash(String(below(300_000)))}${'0'.repeat(below(200))}`, at: NOW + below(1000) });
    lines.push(below(50) ? line : line.slice(0, below(line.length)));
    size += line.length + 1;
  }
  lines.splice(1000, 0, `{"leaseId":"${ids[0]}","later":"${'x'.repeat(300_000)}`);
  writeFileSync(file, lines.join('\n'));
  const door = await opened(t, dir);
  const theirs = new DoorLedger(join(dir, LEDGER));
  for (const id of ids.slice(0, 2)) assert.equal(await door.ask('x', ['ticksSettledIn', id, NOW + 100, NOW + 900]), String(theirs.ticksSettledIn(id, NOW + 100, NOW + 900)));
  const peak = Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${door.pid}/status`, 'utf8'))![1]);
  assert.ok(peak < 20_000, `${peak} kB`);
});

test('a ledger over 8 MiB says so and takes another lease', { skip }, async (t) => {
  const dir = folder(t);
  const lease = json(randomLease(seeded(1), 1));
  writeFileSync(join(dir, LEDGER), JSON.stringify([lease]));
  const door = await opened(t, dir);
  assert.equal(await door.ask('x', ['alertLength']), null);
  writeFileSync(join(dir, LEDGER), JSON.stringify([{ ...lease, image: 'x'.repeat(9 << 20) }]));
  assert.deepEqual(await door.ask('b', [dir, MOST, NOW]), []);
  assert.ok(Number(await door.ask('x', ['alertLength'])) > 9 << 20);
  assert.deepEqual(await door.ask('l', [openLease('new')]), [null]);
});
