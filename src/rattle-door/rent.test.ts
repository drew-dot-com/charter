import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { headerOf } from '../rattle-host/payments.js';
import { fromHere, sameAnswers, type Sent } from './both.js';
import { asks, exact, HOUR, idOf, isPaid, isTick, journal, openIn, paidCalls, seconds, sendTo, settles, signed, UNCLEAR, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { both, get, hostsFile, LEDGER_FILE, recordOf, skip } from './made.js';
import { asksRent, FETCH, home, homeOf, isOpen, keyOf, ledgerOf, offerId, opens, openOf, PYTHON, RATTLE, rentAt, rentOf, rentWith, standOf } from './rents.js';
import { DOOR, POOR, RENTER, type Call, type HostAnswer, type Town } from './town.js';

/** `POST /v1/rent` (rent.rt, ticks.rt) beside the TypeScript door. */

const EMPTY = { 'tick-txs.jsonl': '', 'optin-codes.jsonl': '', [LEDGER_FILE]: '[]' };
/** Before the first settlement there is no file of them. */
const settling = (it: Town): unknown[] => (existsSync(join(it.doors.at(-1)!.dataDir, 'settling.jsonl')) ? openIn(it, 'settling') : []);
const REFERRAL = '0x52908400098527886E0F7030069857D2E4169EE7';
/** No host is hidden for what it costs the door. */
const PATIENT = { CHARTER_HOST_DAILY_LOSS: '100000000' };
const next = (index: number, more: Partial<Sent> = {}): Sent => ({ method: 'POST', path: '/v1/leases/$lease/ticks', body: { index }, ...more });
const last = (it: Town, door = 1): unknown[] => standOf(ledgerOf(it, door).at(-1)!);
const nothingOpen = (it: Town): void => assert.deepEqual([openIn(it, 'asked'), settling(it)], [[], []]);

test('a rent opens a lease and pays its first hour, by exact and by a channel, and the lease goes on by ticks', { skip, timeout: 300_000 }, async () => {
  const it = await both({ hosts: 2, files: () => EMPTY });
  // Homes, since a job is over at once in this town.
  await sameAnswers(it, [
    rentOf({ offerId: offerId(it), ...home(1) }, { pays: 'exact', keep: { lease: 'leaseId' } }), next(1, { pays: 'batch' }), get('/v1/leases/$lease'),
    rentOf({ offerId: offerId(it, 1), ...home(2) }, { pays: 'batch', keep: { lease: 'leaseId' } }), next(1, { pays: 'batch' }), next(5),
    rentOf({ ...home(0), referral: REFERRAL }, { pays: 'batch', keep: { lease: 'leaseId' } }), next(1, { pays: 'exact' }), get('/v1/leases/$lease'), get(`/v1/referrals/${REFERRAL}`),
    ...[RATTLE, FETCH, PYTHON].map((job) => rentOf(job, { pays: 'exact' })),
  ]);
  assert.deepEqual([opens(it), paidCalls(it, 1), ledgerOf(it).map((l) => l.nextIndex)], [6, 9, [2, 2, 2, 1, 1, 1]]);
  nothingOpen(it);
  // The lease was on the disk before its host was paid, and no status was read.
  const [begun] = journal(it, 'asked');
  assert.deepEqual([begun.leaseId, begun.index, begun.paidBefore], [ledgerOf(it)[0]!.leaseId, 0, 0]);
  const calls = it.hosts[0]!.calls.filter((call) => call.door === 1).map(({ method, path }) => `${method} ${path.replace(/[0-9a-f]{32}/, 'id')}`);
  assert.deepEqual(calls.slice(calls.indexOf('POST /v1/leases'), calls.indexOf('POST /v1/leases') + 3), ['POST /v1/leases', 'POST /v1/leases/id/ticks', 'POST /v1/leases/id/ticks']);
});

test('what is refused before a payment, with one and without: the same words in the same order, and no host is asked', { skip, timeout: 600_000 }, async () => {
  const it = await both({ hosts: 2, files: (it) => {
    it.hosts[0]!.offer.images = ['charter-job-fetch'];
    it.hosts[1]!.offer.images = ['charter-job-fetch', 'charter-home'];
    return EMPTY;
  } });
  const good = headerOf(await exact(await asksRent(it, FETCH)));
  const bodies: unknown[] = [
    undefined, {}, [], [1], '7', '{"urls":', { offerId: offerId(it) }, { offerId: 7, ...FETCH }, { offerId: null, ...FETCH }, { ...FETCH, ...PYTHON }, { urls: ['ftp://x'] }, { other: 1 }, { referral: REFERRAL },
    { ...FETCH, referral: 7 }, { referral: DOOR.address }, { ...FETCH, referral: DOOR.address }, { ...FETCH, referral: REFERRAL.replace('E', 'e') },
    { offerId: 'nope:o1', ...FETCH }, { offerId: `${offerId(it)}x`, ...FETCH }, { offerId: offerId(it), ...PYTHON }, PYTHON, RATTLE, { offerId: offerId(it), ...home(0) },
  ];
  for (const payment of [undefined, 'x', good]) await sameAnswers(it, bodies.map((body) => (payment === undefined ? rentOf(body) : rentWith(body, payment))));
  // Of something that is no JSON only a bare probe gets the terms.
  await sameAnswers(it, [
    rentOf(undefined, { headers: { 'content-type': 'text/plain' } }), rentOf('x', { headers: { 'content-type': 'text/plain' } }), rentOf('', { headers: { 'content-type': 'text/plain' } }), rentOf(`{"a":"${'x'.repeat(170_000)}"}`),
    rentOf(FETCH), rentOf(FETCH, { headers: { 'x-forwarded-proto': 'https', origin: 'https://else.example' } }), rentOf(home(0)), rentOf({ ...FETCH, offerId: offerId(it, 1) }),
  ]);
  assert.deepEqual([opens(it), settles(it, 1), ledgerOf(it).length], [0, 0, 0]);
});

test('the offer that a body picks: the cheapest that fits, no large host unless for Rattle, and none whose host waits for money', { skip, timeout: 600_000 }, async () => {
  const it = await both({ hosts: 4, settings: { CHARTER_LARGE_HOSTS: '' }, files: (it) => {
    it.hosts[0]!.offer.images = ['charter-job-fetch'];
    return EMPTY;
  } });
  await sameAnswers(it, [rentOf({}), rentOf(undefined), rentOf(FETCH), rentOf(PYTHON), rentOf(home(0)), rentOf(PYTHON, { pays: 'exact' })]);
  assert.equal(ledgerOf(it)[0]!.offerId, offerId(it, 1));
  const large = await both({ hosts: 2, settings: { CHARTER_LARGE_HOSTS: it.hosts[0]!.id }, files: (it) => {
    it.hosts[0]!.offer.tickPrice = 300_000n;
    it.hosts[1]!.offer.images = ['charter-job-fetch'];
    return EMPTY;
  } });
  await sameAnswers(large, [
    rentOf({}), rentOf(FETCH), rentOf(PYTHON), rentOf(home(0)), rentOf(RATTLE), rentOf({ home: { sshKeys: [keyOf(1)], image: 'charter-rattle-home' } }), rentOf({ offerId: offerId(large), ...PYTHON }), openOf({ offerId: offerId(large), ...PYTHON }),
  ]);
  // With no room for a deposit the cheapest waits, which has passed a probe. The other one has not, and is a new host.
  const waits = await both({ hosts: 2, settings: { CHARTER_HOST_CAPITAL_CAP: '0' }, files: (it) => {
    it.hosts[1]!.offer.tickPrice = 40_000n;
    return { ...EMPTY, 'hosts.json': hostsFile([recordOf(it, 0), recordOf(it, 1, { probes: { passed: 0, failed: 0, consecutiveFailed: 0, lastAt: Date.now() } })]) };
  } });
  const [, hosts] = (await Promise.all(waits.doors.map(async ({ url }) => (await fetch(`${url}/v1/hosts`)).json()))) as { hostId: string; record: { funding?: string } }[][];
  assert.deepEqual(waits.hosts.map(({ id }) => hosts!.find(({ hostId }) => hostId === id)!.record.funding), ['waiting', undefined]);
  await sameAnswers(waits, [rentOf({}), rentOf(FETCH), rentOf(home(0)), rentOf({ ...FETCH, offerId: offerId(waits) })]);
  assert.equal((await asksRent(waits, FETCH)).accepts[0]!.amount, '41000');
});

test('no offer at all: 404, also for a bare probe', { skip, timeout: 300_000 }, async () => {
  const it = await both({ files: (it) => ({ ...EMPTY, 'hosts.json': hostsFile([recordOf(it, 0, { state: 'hidden' })]) }) });
  await sameAnswers(it, [rentOf(undefined), rentOf({}), rentOf(FETCH), openOf({ offerId: offerId(it), ...FETCH })]);
});

test('the offers have changed since the 402: a payment that does not fit any more buys nothing, and no host is asked', { skip, timeout: 600_000 }, async () => {
  const it = await both({ hosts: 2, files: () => EMPTY });
  const payment = await exact(await asksRent(it, FETCH));
  // The cheapest host has gone up, so the pick is another one that costs more.
  it.hosts[0]!.offer.tickPrice = 20_000n;
  await Promise.all(it.doors.map((door) => door.stop()));
  // With no offers in it, so that both doors ask the hosts anew.
  for (const { dataDir } of it.doors) writeFileSync(join(dataDir, 'hosts.json'), JSON.stringify(hostsFile([recordOf(it, 0), recordOf(it, 1)]), null, 2), { mode: 0o600 });
  await Promise.all(it.doors.map((door) => door.start()));
  await fromHere(it);
  await sameAnswers(it, [rentOf(FETCH), rentWith(FETCH, payment), rentWith({ ...FETCH, offerId: offerId(it) }, payment)]);
  assert.deepEqual([opens(it, 0), opens(it), settles(it, 0), settles(it, 1)], [0, 0, 0, 0]);
});

test('payments that are not good, or not for this, rent nothing', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{}, {}]);
  const body = { offerId: offerId(it), ...FETCH };
  const required = await asksRent(it, body);
  const good = await exact(required);
  const other = structuredClone(good);
  other.accepted.amount = '1';
  await sameAnswers(it, [
    rentWith(body, ''), rentWith(body, 'x'), rentWith(body, good, { 'x-payment': headerOf(good) }), rentWith(body, { ...good, payload: {} }), rentWith(body, other), rentWith(body, await exact(required, POOR)),
    rentWith(body, await exact(required, RENTER, { validBefore: String(seconds() + 60) })), rentWith(body, await exact(required, RENTER, { validAfter: String(seconds() + 60) })),
    // By the old name of the header it is seen, and still no payment.
    rentOf(body, { headers: { 'x-payment': headerOf(good) } }),
  ]);
  it.coinbase.answer = 'no';
  await sameAnswers(it, [rentWith(body, good)]);
  it.coinbase.answer = 'yes';
  assert.equal(opens(it), 0);
  // An `exact` payment buys one thing once: a rent, or an hour of a lease.
  const tick = await exact(await asks(it, 0));
  await sameAnswers(it, [rentWith(body, good), rentWith(body, good), rentWith({ ...PYTHON }, good), signed(0, 0, good), signed(1, 0, tick), signed(0, 0, tick), rentWith(body, tick)]);
  assert.deepEqual([opens(it), ledgerOf(it).map((l) => l.ticksPaidByRenter)], [1, [1, 0, 1]]);
  nothingOpen(it);
});

/** What a host may answer to an open. */
const OPENED: unknown[] = [
  null, [], {}, 'a text', { leaseId: 'x', state: 'awaiting_first_tick' }, { leaseId: '1'.repeat(32) }, { leaseId: '2'.repeat(32), state: 'closed', closedReason: 'boot_failed', error: 'no disk' },
  { leaseId: '3'.repeat(32), state: 'closed', closedReason: 'home_in_use', error: '' }, { leaseId: '4'.repeat(32), state: 'closed', closedReason: 'busy' }, { leaseId: '5'.repeat(32), state: { a: 1 }, closedReason: '', error: [0] },
  { leaseId: '6'.repeat(32), state: 'running', closedReason: null }, { leaseId: '7'.repeat(32), state: 'awaiting_first_tick', closedReason: 'x', error: 'y', offer: 'z' }, { leaseId: idOf(0), state: 'awaiting_first_tick' }, { leaseId: idOf(1), state: 'awaiting_first_tick' },
];

test('what a host may answer to the open of a rent: it is paid only for a new lease that waits for its first hour, and asked once', { skip, timeout: 900_000 }, async () => {
  const it = await withLeases([{}, { k: 1 }], { hosts: 2, settings: PATIENT });
  const answers: HostAnswer[] = [...OPENED.map((body) => ({ status: 200, body })), { status: 503, body: { error: 'busy' } }, { status: 500, raw: '<html>' }, { status: 200, raw: '' }, 'leave', 'lost', 'hang'];
  // A host that fails two leases is hidden, so the one that can't boot is at another.
  const at = (n: number): number => (n === 6 ? 1 : 0);
  for (const [n, answer] of answers.entries()) it.hosts[at(n)]!.next(answer, isOpen);
  await sameAnswers(it, answers.map((_, n) => rentOf({ offerId: offerId(it, at(n)), ...FETCH }, { pays: 'exact' })), [], { settleMs: 5000 });
  // Only of the one that says it waits for its first hour. The host does not know that lease, so the hour is refused.
  assert.deepEqual([opens(it), it.hosts[0]!.calls.filter((call) => call.door === 1 && isTick(call)).length, settles(it, 1)], [answers.length, 1, 0]);
  assert.deepEqual(ledgerOf(it).slice(0, 2).map((l) => [l.leaseId, l.ticksPaidToHost, l.stopped]), [[idOf(0), 0, false], [idOf(1), 0, false]]);
  nothingOpen(it);
});

test('what a host may answer to the first hour of a rent: each error names the lease, and the renter is charged only for a yes', { skip, timeout: 900_000 }, async (t) => {
  const yes = (more: object): HostAnswer => ({ status: 200, body: { paidIntervals: 1, paidThrough: Date.now() + HOUR, duplicate: false, ...more } });
  const all: [string, HostAnswer][] = [
    ['no count', { status: 200, body: {} }], ['null', { status: 200, body: null }], ['a page', { status: 200, raw: '<html>' }], ['for no hour', yes({ paidIntervals: 0 })], ['fields of the door', yes({ leaseId: 'b'.repeat(32), state: 'closed', next: 1, offer: 2, note: 3 })],
    ['a time that is none', yes({ paidThrough: 'tomorrow' })], ['it had it', yes({ duplicate: true })], ['500', { status: 500, body: { error: 'no_disk' } }], ['over', { status: 409, body: { error: 'not_running' } }], ['it leaves', 'leave'], ['it does it and leaves', 'lost'],
  ];
  // Two failures hide a host, so each answer has its own. And a door opens no more than thirty in an hour.
  for (const part of [all.slice(0, 6), all.slice(6)]) {
    const it = await both({ hosts: part.length, files: () => EMPTY, settings: PATIENT });
    for (const [k, [what, answer]] of part.entries()) {
      const body = { offerId: offerId(it, k), ...FETCH };
      // The first opens the door's channel to the host.
      await sameAnswers(it, [rentOf(body, { pays: 'exact' })]);
      for (const when of [isPaid, (call: Call) => isTick(call) && !isPaid(call)]) {
        it.hosts[k]!.dropped();
        it.hosts[k]!.next(answer, when);
        await sameAnswers(it, [rentOf(body, { pays: 'exact' })]).catch((e: Error) => { throw new Error(`${what}: ${e.message}`); });
        t.diagnostic(`${what}: ${JSON.stringify(last(it))}`);
      }
    }
    nothingOpen(it);
  }
});

test('a host that takes the first payment of a rent and is silent: the lease is named, and nothing settles', { skip, timeout: 600_000 }, async () => {
  const it = await both({ files: () => EMPTY, settings: PATIENT });
  it.hosts[0]!.next('hang', isPaid);
  await sameAnswers(it, [rentOf({ offerId: offerId(it), ...FETCH }, { pays: 'exact' })], [], { settleMs: 5000 });
  assert.deepEqual([settles(it, 1), last(it)], [0, [0, 0, true, '10000', 'deposit_timeout']]);
  nothingOpen(it);
});

test('the host has its hour, and the payment of the rent does not settle: by the fault of the payer, who is then turned away before any open', { skip, timeout: 600_000 }, async () => {
  const it = await both({ files: () => EMPTY });
  const body = { offerId: offerId(it), ...FETCH };
  it.coinbase.answer = 'liar';
  it.coinbase.settles = 'yes';
  await sameAnswers(it, [rentWith(body, await exact(await asksRent(it, body), POOR))]);
  assert.deepEqual([last(it), opens(it)], [[1, 0, true, '10000', 'settle_failed'], 1]);
  const again = await exact(await asksRent(it, body), POOR);
  await sameAnswers(it, [rentWith(body, again), rentWith(body, again)]);
  assert.equal(opens(it), 1);
  nothingOpen(it);
});

test('the settlement of a rent is slow, or its answer is lost and the money is found on the chain', { skip, timeout: 600_000 }, async () => {
  const it = await both({ files: () => EMPTY });
  const body = { offerId: offerId(it), ...home(0), referral: REFERRAL };
  it.coinbase.settles = 'slow';
  await sameAnswers(it, [rentOf({ ...body, home: { sshKeys: [keyOf(1)] } }, { pays: 'exact' })]);
  it.coinbase.settles = 'lost';
  await sameAnswers(it, [rentWith(body, await exact(await asksRent(it, body)))], [UNCLEAR], { settleMs: 30_000 });
  assert.deepEqual(last(it), [1, 1, false, '0', undefined]);
  it.coinbase.settles = undefined;
  await sameAnswers(it, [get(`/v1/referrals/${REFERRAL}`)]);
  nothingOpen(it);
});

// ---- At once

const words = (all: { status: number; body: any }[]): unknown[] => all.map(({ status, body }) => [status, body.error]).sort();

test('two rents by one payer at once take turns: the second is busy, and its payment is good still', { skip, timeout: 300_000 }, async () => {
  const it = await both({ hosts: 2, files: () => EMPTY });
  it.coinbase.answer = 'slow';
  const required = await asksRent(it, FETCH);
  for (const door of [0, 1]) {
    const payments = [await exact(required), await exact(required)];
    const all = await Promise.all(payments.map((payment) => rentAt(it, door, FETCH, payment)));
    assert.deepEqual(words(all), [[200, undefined], [409, 'busy']]);
    assert.deepEqual([opens(it, door), paidCalls(it, door), settles(it, door)], [1, 1, 1]);
    const left = payments[all.findIndex(({ status }) => status === 409)];
    assert.equal((await rentAt(it, door, FETCH, left)).status, 200);
  }
});

test('one payment twice at once, for two rents or for a rent and an hour: it buys one thing', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}]);
  it.coinbase.answer = 'slow';
  const body = { offerId: offerId(it), ...FETCH };
  const same = await exact(await asksRent(it, body));
  // It says of nothing what it is for.
  const { extensions: _, ...bare } = await exact(await asks(it, 0)) as unknown as Record<string, unknown>;
  for (const door of [0, 1]) {
    assert.deepEqual(words(await Promise.all([rentAt(it, door, body, same), rentAt(it, door, body, same)])), [[200, undefined], [409, 'payment_reused']]);
    const both = await Promise.all([rentAt(it, door, body, bare), sendTo(it, door, 0, 0, bare)]);
    assert.equal(both.filter(({ status }) => status === 200).length, 1, JSON.stringify(both));
    assert.equal(settles(it, door), 2);
  }
});

test('one home rented by two payers at once: its host opens it once, and the other one is told before they pay', { skip, timeout: 300_000 }, async () => {
  const it = await both({ files: () => EMPTY });
  for (const chain of it.base.chains) chain.balances.set(POOR.address.toLowerCase(), 1_000_000n);
  it.coinbase.answer = 'slow';
  const required = await asksRent(it, home(0));
  for (const door of [0, 1]) {
    const all = await Promise.all([await exact(required), await exact(required, POOR)].map((payment) => rentAt(it, door, home(0), payment)));
    assert.deepEqual(words(all), [[200, undefined], [409, 'home_in_use']]);
    const look = (): void => assert.deepEqual([settles(it, door), ledgerOf(it, door).map((l) => l.ticksPaidByRenter).sort()], [1, [0, 1]]);
    // The TypeScript door writes the hour after its answer, and the Rattle door before it.
    if (door === 0) await sleep(1000).then(() => inTime(look));
    else look();
    assert.match(all.find(({ status }) => status === 409)!.body.leaseId, /^[0-9a-f]{32}$/);
  }
});

test('a home that runs is not rented twice, and one whose time is over, that has stopped or sleeps is', { skip, timeout: 600_000 }, async () => {
  const at = Date.now();
  const mine = (n: number, more: object): object => ({ homeId: homeOf(n), paidThrough: at + HOUR, ...more });
  const it = await withLeases([
    { ticks: 1, more: mine(0, {}) }, { ticks: 1, more: mine(1, { paidThrough: at - 1000 }) }, { ticks: 1, more: mine(2, { stopped: true }) }, { ticks: 1, more: mine(3, { slept: true }) },
    { ticks: 1, more: mine(4, {}), host: { state: 'closed', closedReason: 'missed_tick' } }, { more: mine(5, { paidThrough: undefined }) },
  ]);
  await sameAnswers(it, [0, 1, 2, 3, 4, 5].flatMap((n) => [rentOf(home(n)), openOf({ offerId: offerId(it), ...home(n) })]));
  await sameAnswers(it, [get(`/v1/leases/${idOf(4)}`), rentOf(home(4)), rentWith(home(0), 'x')]);
});

// ---- Limits, and the door's own trouble

test('ten rents with a payment an hour for an address, thirty opens for the door, and a refusal here costs none of the thirty', { skip, timeout: 900_000 }, async () => {
  const it = await both({ hosts: 3, files: () => EMPTY });
  const body = (k: number): object => ({ offerId: offerId(it, k), ...FETCH });
  const from = (n: number): Record<string, string> => ({ 'x-forwarded-for': `203.0.113.${n}` });
  const short = await exact(await asksRent(it, body(0)), RENTER, { validBefore: String(seconds() + 30) });
  await sameAnswers(it, Array.from({ length: 31 }, (_, n) => rentWith(body(0), n % 2 ? short : 'x', from(20 + (n % 10)))));
  // Without a payment it costs nothing. With one the eleventh is refused, and an open counts as well.
  await sameAnswers(it, [
    ...Array.from({ length: 12 }, () => rentOf(body(0), { headers: from(1) })), ...Array.from({ length: 9 }, () => rentWith({}, 'x', from(1))), openOf({}, { headers: from(1) }), rentWith(body(0), 'x', from(1)), openOf({}, { headers: from(1) }), rentOf(body(0), { headers: from(1) }),
  ]);
  // One that the facilitator refuses has cost one of the thirty.
  it.coinbase.answer = 'no';
  await sameAnswers(it, [rentOf(body(0), { pays: 'exact' })]);
  it.coinbase.answer = 'yes';
  await sameAnswers(it, [...Array.from({ length: 28 }, (_, n) => openOf({ offerId: offerId(it, n % 3), ...FETCH })), rentOf(body(0), { pays: 'exact' })]);
  const good = await exact(await asksRent(it, body(1)));
  await sameAnswers(it, [rentWith(body(1), good), rentWith(body(1), good), openOf(body(1))]);
  assert.equal(opens(it), 29);
});

test('the lease of a rent cannot be written: nobody is paid, and the same payment is good once it can be', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const body = { offerId: offerId(it), ...FETCH };
  const payment = await exact(await asksRent(it, body));
  const inTheWay = join(it.doors[0]!.dataDir, `${LEDGER_FILE}.tmp-rt`);
  mkdirSync(join(inTheWay, 'x'), { recursive: true });
  const { status, body: said } = await rentAt(it, 0, body, payment);
  assert.deepEqual([status, said, paidCalls(it, 0), settles(it, 0), ledgerOf(it, 0).length], [503, { error: 'retry_later' }, 0, 0, 0]);
  rmSync(inTheWay, { recursive: true });
  assert.deepEqual([(await rentAt(it, 0, body, payment)).status, paidCalls(it, 0), settles(it, 0), last(it, 0)], [200, 1, 1, [1, 1, false, '0', undefined]]);
  assert.deepEqual(words([await rentAt(it, 0, body, payment)]), [[409, 'payment_reused']]);
});

test('asked.jsonl or settling.jsonl cannot be written: no host is paid, or the renter is not charged, and the answer names the lease', { skip, timeout: 300_000 }, async () => {
  for (const [name, paid] of [['asked.jsonl', 0], ['settling.jsonl', 1]] as const) {
    const it = await both({ doors: ['rattle'], files: () => EMPTY });
    const payment = await exact(await asksRent(it, FETCH));
    it.hosts[0]!.next('slow', (call) => {
      if (!isOpen(call)) return false;
      rmSync(join(it.doors[0]!.dataDir, name), { force: true });
      mkdirSync(join(it.doors[0]!.dataDir, name, 'x'), { recursive: true });
      return true;
    });
    const { status, body } = await rentAt(it, 0, FETCH, payment);
    assert.deepEqual([name, status, body.error, body.leaseId, paidCalls(it, 0), settles(it, 0)], [name, 503, 'retry_later', ledgerOf(it, 0)[0]!.leaseId, paid, 0]);
  }
});

test('the key program is away: 503, no host is asked, and the payment is good once it is back', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const body = { offerId: offerId(it), ...FETCH };
  const payment = await exact(await asksRent(it, body));
  await it.doors[0]!.keys!.stop();
  assert.deepEqual([words([await rentAt(it, 0, body, payment)]), opens(it, 0), ledgerOf(it, 0).length], [[[503, 'retry_later']], 0, 0]);
  await it.doors[0]!.keys!.start();
  await sleep(6000);
  assert.equal((await rentAt(it, 0, body, payment)).status, 200);
});

test('a renter who goes away in the middle holds up neither themselves nor the lease', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const required = await asksRent(it, FETCH);
  it.hosts[0]!.next('slow', isOpen);
  const gone = new AbortController();
  const first = fetch(`${it.doors[0]!.url}/v1/rent`, { method: 'POST', signal: gone.signal, headers: { 'content-type': 'application/json', 'payment-signature': headerOf(await exact(required)) }, body: JSON.stringify(FETCH) });
  for (const until = Date.now() + 10_000; opens(it, 0) === 0; await sleep(10)) assert.ok(Date.now() < until);
  gone.abort();
  await assert.rejects(first);
  for (const until = Date.now() + 10_000; ledgerOf(it, 0)[0]?.ticksPaidByRenter !== 1; await sleep(50)) assert.ok(Date.now() < until);
  await sleep(200);
  // Signed once. Until the first rent has let go of its payer, which it does right after the hour is in the ledger, the answer is `busy` and the payment stays good. One that was used gets `payment_reused`, so a try that took the money is seen.
  const payment = await exact(required);
  let second = await rentAt(it, 0, FETCH, payment);
  for (const until = Date.now() + 10_000; second.status === 409 && second.body.error === 'busy' && Date.now() < until; await sleep(100)) second = await rentAt(it, 0, FETCH, payment);
  assert.deepEqual([second.status, second.body.error], [200, undefined]);
  assert.deepEqual([opens(it, 0), paidCalls(it, 0), settles(it, 0), ledgerOf(it, 0).map((l) => l.ticksPaidByRenter)], [2, 2, 2, [1, 1]]);
  const { leaseId } = ledgerOf(it, 0)[0]!;
  assert.equal((await fetch(`${it.doors[0]!.url}/v1/leases/${leaseId}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":1}' })).status, 402);
});

test('a browser that asks for HTML gets the terms of a rent as JSON', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const ask = (headers: Record<string, string>) => fetch(`${it.doors[0]!.url}/v1/rent`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(FETCH) });
  const [plain, browser] = [await ask({}), await ask({ accept: 'text/html', 'user-agent': 'Mozilla/5.0' })];
  assert.deepEqual([browser.status, browser.headers.get('content-type'), browser.headers.get('payment-required')], [402, plain.headers.get('content-type'), plain.headers.get('payment-required')]);
  assert.equal(await browser.text(), await plain.text());
});
