import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import type { PrivateKeyAccount } from 'viem/accounts';
import { hostIdOf } from '../door/hosts.js';
import type { DoorLease } from '../door/ledger.js';
import { freePort } from '../rattle-base/serve.js';
import { headerOf } from '../rattle-host/payments.js';
import { askJson } from './ask.js';
import { fromHere, sameAnswers, type Sent } from './both.js';
import { HOUR, idOf, tickOf, paid, filesFor, withLeases, leaseIn, journal, openIn, seconds, asks, longer, nonce, exact, signed, UNCLEAR, only, micro, isPaid, isTick, bases, sendTo, paidCalls, settles, keysBetween, isAsk, isReport } from './hours.js';
import { inTime } from './in-time.js';
import { logged, noStrace } from './killed.js';
import { both, get, hash, LEDGER_FILE, skip } from './made.js';
import { channelOf, configOf, type Paid } from './paying.js';
import { DOOR, POOR, RENTER, type Call, type HostAnswer } from './town.js';

/** A paid hour of the Rattle door: its rules (hour.rt, day.rt), and `POST /v1/leases/:id/ticks` (ticks.rt) beside the door in TypeScript. */

// ---- The rules

test('the day has room for an hour while what it has cost and what is undecided are under the cap, whatever the hour costs', { skip }, async () => {
  const most = '18446744073709551615';
  const may = (what: 'spend' | 'lose', spent: unknown[], undecided: unknown[], amount: unknown, cap: unknown): unknown[] => [what, spent, undecided, amount, cap];
  assert.deepEqual(await askJson('D', [
    may('spend', [], [], 1, 1), may('spend', [], [], 2, 1), may('spend', [], [], 0, 0), may('spend', [499_999], [], 300_000, 500_000), may('spend', [500_000], [], 1, 500_000), may('spend', [500_000], [], 0, 500_000),
    may('spend', [100_000, 100_000], [150_000, 149_999], 300_000, 500_000), may('spend', [100_000, 100_000], [150_000, 150_000], 1, 500_000), may('spend', [], [499_999], 1, 500_000), may('spend', [], [500_000], 1, 500_000),
    // A sum that would wrap round is no.
    may('spend', [most], [1], 1, most), may('spend', [], [most, 1], 0, most), may('spend', [], [String(2n ** 64n - 2n)], most, most),
    may('lose', [9], [], 1, 10), may('lose', [10], [], 1, 10), may('lose', [4, 5], [], 2, 10), may('lose', [most], [], most, most),
  ]), [true, true, false, true, false, false, true, false, true, false, false, false, true, true, false, false, false]);
});

test('what comes next in an hour: no settlement before the host\'s yes for this lease and this hour is on record, no hour without a payment, and nothing after the end', { skip }, async () => {
  const [mine, another] = ['ab'.repeat(16), 'cd'.repeat(16)];
  const states: { good: boolean; host: string; booked: [string, number] | null; settled: string; over: boolean }[] = [];
  for (const good of [false, true]) for (const host of ['unasked', 'open', 'paid']) for (const booked of [null, [mine, 3], [mine, 2], [mine, 4], [another, 3]] as ([string, number] | null)[]) {
    for (const settled of ['not_yet', 'went', 'failed']) for (const over of [false, true]) states.push({ good, host, booked, settled, over });
  }
  const steps = await askJson('N', states.map((s) => [s.good, s.host, [mine, 3], s.booked, s.settled, s.over])) as string[];
  const seen = new Set<string>();
  states.forEach((s, i) => {
    const step = steps[i]!;
    seen.add(step);
    const isBooked = s.booked !== null && s.booked[0] === mine && s.booked[1] === 3;
    const wanted = s.over ? 'refuse'
      : s.settled !== 'not_yet' ? (!isBooked ? 'refuse' : s.settled === 'went' ? 'book_hour' : 'book_loss')
        : isBooked ? 'settle'
          : s.booked ? 'refuse'
            : !s.good ? 'verify' : ({ unasked: 'ask_host', open: 'pay_host', paid: 'book_host' } as const)[s.host as 'open'];
    assert.equal(step, wanted, JSON.stringify(s));
  });
  assert.deepEqual([...seen].sort(), ['ask_host', 'book_host', 'book_hour', 'book_loss', 'pay_host', 'refuse', 'settle', 'verify']);
});

// ---- The route

test('a paid hour: by exact, by a deposit and by vouchers, for a new home and one that runs', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}, { ticks: 1 }]);
  await sameAnswers(it, [paid(0), paid(0, 1), paid(1, 0, 'batch'), paid(1, 1, 'batch'), paid(2, 1, 'batch'), paid(2, 2)]);
  assert.deepEqual([0, 1, 2].map((n) => { const l = leaseIn(it, n); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.nextIndex]; }), [[2, 2, 2], [2, 2, 2], [3, 3, 3]]);
  // Each was on the disk before it began, and has its end.
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling')], [[], []]);
  const [begun, ended] = journal(it, 'settling');
  assert.deepEqual(Object.keys(begun), ['n', 'at', 'leaseId', 'index', 'price', 'paidBefore', 'payer', 'scheme', 'payTo', 'from', 'nonce', 'value', 'validBefore']);
  assert.deepEqual([begun.leaseId, begun.index, begun.price, begun.value, ended], [idOf(0), 0, '10000', '11000', { n: begun.n, end: 'booked' }]);
  assert.deepEqual(journal(it, 'asked').slice(0, 2).map(({ at: _, ...it }) => it), [{ n: 1, leaseId: idOf(0), index: 0, price: '10000', paidBefore: 0 }, { n: 1, end: 'booked', cost: '10000' }]);
  const voucher = journal(it, 'settling').filter(({ scheme }) => scheme === 'batch-settlement');
  assert.deepEqual(voucher.map(({ signed }) => signed), ['11000', '22000', '33000']);
  assert.match(voucher[0].channelId, /^0x[0-9a-f]{64}$/);
});

test('what is refused before anybody is asked to pay, in the order of the other door', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, { more: { stopped: true } as never }, { ticks: 1, host: { state: 'done' } }, { ticks: 1, host: { state: 'closed', closedReason: 'missed_tick' } }, { ticks: 2 }]);
  const none = 'c'.repeat(32);
  const at = (id: string, body: unknown = { index: 0 }): Sent => ({ method: 'POST', path: `/v1/leases/${id}/ticks`, body });
  await sameAnswers(it, [
    at(none), at(none, {}), at('x'), at(idOf(0).toUpperCase()), at(`${idOf(0)}0`),
    ...[-1, 1.5, '0', null, true, [0], 2 ** 53, undefined].map((index) => tickOf(0, index)),
    tickOf(0, 0, { body: '{"index":1e400}' }), tickOf(0, 0, { body: '{"index":0' }), tickOf(0, 0, { body: '[0]' }), tickOf(0, 0, { body: undefined }),
    tickOf(0, 0, { headers: { 'content-type': 'text/plain' } }),
    tickOf(1, -1), tickOf(1, 0), tickOf(1, 7),
    // As the door last saw them.
    get(`/v1/leases/${idOf(2)}`), get(`/v1/leases/${idOf(3)}`), tickOf(2, 1), tickOf(2, 9), tickOf(3, 1),
    tickOf(4, 0), tickOf(4, 1), tickOf(4, 3), tickOf(4, 2), tickOf(4, 2, { headers: { 'x-forwarded-proto': 'https' } }), tickOf(4, 2, { path: `/v1/leases/${idOf(4)}/ticks?a=1` }),
  ]);
  assert.equal(bases(it, 'all'), 0);
  const client = { 'x-forwarded-for': '203.0.113.7' };
  await sameAnswers(it, [...Array.from({ length: 30 }, () => ({ ...at(none), headers: client })), { ...at(none), headers: client }, tickOf(0, 0, { headers: client }), tickOf(0, 0)]);
  const last = readFileSync(join(it.doors[1]!.dataDir, 'requests.jsonl'), 'utf8').trim().split('\n').slice(-3).map((line) => JSON.parse(line).s);
  assert.deepEqual(last, [429, 429, 402]);
});

test('a payment that is not good, or not for this, buys nothing', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}]);
  const required = await asks(it, 0);
  const good = await exact(required);
  const other = structuredClone(good);
  other.accepted.amount = '1';
  const echo = structuredClone(good);
  echo.extensions!['builder-code'] = { info: { a: 'another' } };
  const channel = await channelOf(required, 11_000n, undefined, configOf(9, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` }));
  await sameAnswers(it, [
    signed(0, 0, ''), signed(0, 0, 'x'), signed(0, 0, good, { 'x-payment': headerOf(good) }), signed(0, 0, { ...good, payload: {} }),
    signed(0, 0, await exact(required, RENTER, { validBefore: String(seconds() + 60) })), signed(0, 0, await exact(required, RENTER, { validAfter: String(seconds() + 60) })),
    signed(0, 0, other), signed(0, 0, echo), signed(0, 0, await exact(required, POOR)),
    // A channel that nobody has put money into.
    signed(0, 0, channel),
  ]);
  assert.equal(bases(it, 'all'), 0);
  // One that was not good is not used. Then it is, on every lease, however it is written.
  it.coinbase.answer = 'no';
  await sameAnswers(it, [signed(0, 0, good)]);
  it.coinbase.answer = 'yes';
  const again = structuredClone(good);
  again.payload.authorization.nonce = `0x${again.payload.authorization.nonce.slice(2).toUpperCase()}`;
  await sameAnswers(it, [signed(0, 0, good), signed(0, 0, good), signed(0, 1, good), signed(1, 0, good), signed(1, 0, again)]);
  assert.deepEqual([bases(it, 'paid'), leaseIn(it, 0).ticksPaidByRenter, leaseIn(it, 1).ticksPaidToHost], [1, 1, 0]);
});

test('a voucher that says another total, and a channel whose money is asked back', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}]);
  await sameAnswers(it, [paid(0, 0, 'batch')]);
  const required = await asks(it, 0, 1);
  const config = configOf(5, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
  const voucher = (total: bigint, who?: PrivateKeyAccount): Promise<Paid> => channelOf(required, total, undefined, config, who);
  // The 402 says what the door has, so that a client finds back to it. The same voucher again is no payment that was used.
  const next = await voucher(22_000n);
  await sameAnswers(it, [signed(0, 1, await voucher(11_000n)), signed(0, 1, await voucher(33_000n)), signed(0, 1, await voucher(22_000n, POOR)), signed(0, 1, next), signed(0, 2, next), signed(1, 0, next)]);
  assert.deepEqual([leaseIn(it, 0).ticksPaidByRenter, leaseIn(it, 1).ticksPaidToHost], [2, 0]);
  for (const { dataDir } of it.doors) {
    const folder = join(dataDir, 'x402-channels', 'server');
    const file = join(folder, readdirSync(folder).find((name) => name.endsWith('.json'))!);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), withdrawRequestedAt: seconds() }, null, 2));
  }
  await sameAnswers(it, [signed(0, 2, await voucher(33_000n)), paid(0, 2)]);
});

test('the host said yes, and then the payment does not settle: by the payer\'s fault', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}, {}]);
  it.coinbase.answer = 'liar';
  it.coinbase.settles = 'yes';
  const poor = await exact(await asks(it, 0), POOR);
  // Nor is that payment good for another lease: it was used when it was judged.
  await sameAnswers(it, [signed(0, 0, poor), signed(2, 0, poor), tickOf(0, 0), tickOf(0, 1), get(`/v1/leases/${idOf(0)}`)]);
  assert.deepEqual([leaseIn(it, 0).lossKind, micro(leaseIn(it, 0).losses)], ['settle_failed', '10000']);
  assert.equal(leaseIn(it, 0).stopped, true);
  assert.deepEqual(openIn(it, 'settling'), []);
  // For 24 hours that payer gets no other hour, and nobody asks the host.
  const before = it.hosts[0]!.calls.length;
  await sameAnswers(it, [signed(1, 0, await exact(await asks(it, 1), POOR))]);
  assert.equal(it.hosts[0]!.calls.length, before);
  assert.deepEqual(journal(it, 'settling').at(-1), { n: 1, end: 'loss' });
});

for (const name of ['CHARTER_FUND_ADDRESS', 'CHARTER_ALLOW_ADDRESS']) {
  test(`${name} is never turned away for a loss`, { skip, timeout: 300_000 }, async () => {
    const it = await withLeases([{}, {}], { settings: { [name]: POOR.address.toLowerCase() } });
    it.coinbase.answer = 'liar';
    it.coinbase.settles = 'yes';
    await sameAnswers(it, [signed(0, 0, await exact(await asks(it, 0), POOR)), signed(1, 0, await exact(await asks(it, 1), POOR))]);
    assert.deepEqual([0, 1].map((n) => leaseIn(it, n).lossKind), ['settle_failed', 'settle_failed']);
  });
}

test('the file of what the paid hours settled is made for the door alone, where the other door lets anybody on its machine read it', { skip }, async () => {
  const it = await both({ files: (it) => { const { 'tick-txs.jsonl': _, ...files } = filesFor(it, [{}, {}]); return files; } });
  // Each door by itself, since `sameAnswers` would see that very difference.
  for (const door of [0, 1]) assert.equal((await sendTo(it, door, door, 0, await exact(await asks(it, door)))).status, 200);
  assert.deepEqual(it.doors.map(({ dataDir }) => (statSync(join(dataDir, 'tick-txs.jsonl')).mode & 0o777).toString(8)), ['644', '600']);
});

test('the host said yes, and then the settlement is slow, or its answer is lost', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}, { ticks: 1 }]);
  it.coinbase.settles = 'slow';
  await sameAnswers(it, [paid(0)]);
  // The money moved and nobody said so: the door finds it on the chain, and books the hour.
  it.coinbase.settles = 'lost';
  await sameAnswers(it, [signed(1, 0, await exact(await asks(it, 1)))], [UNCLEAR], { settleMs: 30_000 });
  assert.deepEqual([leaseIn(it, 1).ticksPaidByRenter, leaseIn(it, 1).stopped, openIn(it, 'settling')], [1, false, []]);
  it.coinbase.settles = undefined;
  await sameAnswers(it, [paid(1, 1)]);
  // A deposit is not looked for.
  it.payai.settles = 'lost';
  // What was seen of the channel is not kept as fresh once a payment on it broke off, so the next one asks again.
  await sameAnswers(it, [paid(2, 1, 'batch')], [UNCLEAR]).catch(only(/^file x402-channels\/server\//));
  assert.deepEqual(leaseIn(it, 2).lossKind, 'settle_failed_transient');
});

test('a payment whose settlement failed by no fault of the payer is looked for: until then the lease waits, and others do not', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{}, {}, {}, {}]);
  it.coinbase.settles = 'no';
  const late = await exact(await asks(it, 0));
  const gone = await exact(await asks(it, 1));
  const never = await exact(await asks(it, 2), RENTER, { validBefore: String(seconds() + 125) });
  await sameAnswers(it, [signed(0, 0, late), signed(1, 0, gone), signed(2, 0, never), tickOf(0, 1), signed(1, 1, 'x'), tickOf(2, 0), get(`/v1/leases/${idOf(0)}`)]);
  assert.deepEqual([0, 1, 2].map((n) => { const l = leaseIn(it, n); return [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, micro(l.losses)]; }), Array(3).fill([1, 0, false, '0']));
  assert.equal(openIn(it, 'settling').length, 3);
  it.coinbase.settles = undefined;
  await sameAnswers(it, [paid(3)]);
  // One arrives after all, and the money of another went to somebody else.
  for (const chain of it.base.chains) {
    const use = ({ payload }: Paid, to: string): void => void chain.nonces.set(`${payload.authorization.from} ${payload.authorization.nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${hash(payload.authorization.nonce)}`, to, value: BigInt(payload.authorization.value) });
    use(late, late.payload.authorization.to);
    use(gone, POOR.address);
  }
  const until = async (n: number, is: (l: DoorLease) => boolean, ms: number): Promise<void> => {
    for (const end = Date.now() + ms; !(is(leaseIn(it, n, 0)) && is(leaseIn(it, n))); await sleep(200)) assert.ok(Date.now() < end, `lease ${n}: ${JSON.stringify([leaseIn(it, n, 0), leaseIn(it, n)])}`);
  };
  await until(0, (l) => l.ticksPaidByRenter === 1, 20_000);
  await until(1, (l) => l.stopped === true, 20_000);
  await until(2, (l) => l.stopped === true, 190_000);
  // The calls of a timer are in no order that two doors share.
  await sameAnswers(it, [tickOf(0, 1), tickOf(1, 1), tickOf(2, 1)], [], { settleMs: 10_000 }).catch(only(/^(calls to Base|order of calls)/));
  assert.deepEqual([1, 2].map((n) => leaseIn(it, n).lossKind), ['settle_failed_transient', 'settle_failed_transient']);
  assert.deepEqual(openIn(it, 'settling'), []);
});

test('hostile hosts: each answer to a tick ends as at the other door', { skip, timeout: 900_000 }, async (t) => {
  const yes = (more: object): HostAnswer => ({ status: 200, body: { paidIntervals: 1, paidThrough: Date.now() + HOUR, duplicate: false, ...more } });
  const all: [string, HostAnswer][] = [
    ['a yes with no numbers', { status: 200, body: {} }], ['a yes of null', { status: 200, body: null }], ['a yes that is no JSON', { status: 200, raw: 'yes' }], ['a yes for another number', yes({ paidIntervals: 7 })],
    ['a yes for no hour', yes({ paidIntervals: 0 })], ['a yes with no time', yes({ paidThrough: undefined })], ['it claims much time', yes({ paidThrough: Date.now() + 9000 * HOUR })], ['it claims none', yes({ paidThrough: 1 })],
    ['it says that it had it', yes({ duplicate: true })], ['500', { status: 500, body: { error: 'no_disk' } }], ['its word is long', { status: 500, body: { error: 'x'.repeat(200) } }], ['its word is no text', { status: 500, body: { error: 5 } }],
    ['done', { status: 409, body: { error: 'lease_done' } }], ['not running', { status: 409, body: { error: 'not_running' } }], ['another 409', { status: 409, body: { error: 'other' } }], ['402 again', { status: 402, body: {} }],
    ['it leaves', 'leave'], ['it does it and leaves', 'lost'], ['a redirect', { status: 302, raw: '', headers: { location: 'https://elsewhere.example/' } }],
  ];
  // The first of these opens the door's channel to the host.
  const it = await withLeases([{}, ...all.flatMap(() => [{}, {}])], { settings: { CHARTER_HOST_DAILY_LOSS: '100000000', CHARTER_DOOR_TRUST_PROXY: '1' } });
  await sameAnswers(it, [paid(0)]);
  for (const [i, [what, answer]] of all.entries()) {
    for (const [k, when] of [isPaid, (call: Call) => isTick(call) && !isPaid(call)].entries()) {
      const n = 1 + 2 * i + k;
      it.hosts[0]!.dropped();
      it.hosts[0]!.next(answer, when);
      await sameAnswers(it, [paid(n), get(`/v1/leases/${idOf(n)}`)]).catch((e: Error) => { throw new Error(`${what}, ${k === 0 ? 'paid' : 'not paid yet'}: ${e.message}`); });
      const l = leaseIn(it, n);
      t.diagnostic(`${what}, ${k === 0 ? 'paid' : 'not paid yet'}: ${JSON.stringify([l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, `${l.lossKind ?? ''} ${micro(l.losses)}`])}`);
    }
  }
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling')], [[], []]);
});

test('a host whose demand is long, or takes more room in the answer: the hour ends as its failure at both doors, and none is left open', { skip, timeout: 300_000 }, async (t) => {
  const all = ([[12_000, false], [15_400, false], [16_000, false], [16_000, true]] as const).flatMap((it) => [it, it]);
  // The first host has a channel of the door, and each of the others gets its first deposit.
  const it = await withLeases([{}, ...all.map((_, i) => ({ k: i % 2 === 0 ? 0 : (i + 1) / 2 }))], { hosts: 5, settings: { CHARTER_HOST_DAILY_LOSS: '100000000', CHARTER_DOOR_TRUST_PROXY: '1', CHARTER_HOST_CAPITAL_CAP: '100000000' } });
  await sameAnswers(it, [paid(0)]);
  for (const [i, [chars, grows]] of all.entries()) {
    const [n, what] = [i + 1, `${chars}${grows ? ', growing' : ''}, ${i % 2 === 0 ? 'a voucher' : 'a deposit'}`];
    it.hosts[i % 2 === 0 ? 0 : (i + 1) / 2]!.next(longer(chars, grows), (call) => isTick(call) && !isPaid(call));
    if (chars === 12_000) {
      await sameAnswers(it, [paid(n), get(`/v1/leases/${idOf(n)}`)]).catch((e: Error) => { throw new Error(`${what}: ${e.message}`); });
      continue;
    }
    // The host's server refuses the head of the payment for its length, and closes while it is still sent. Behind Caddy it is chance whether that answer is heard,
    // and if not the hour counts as one that may have been paid.
    const before = [0, 1].map((door) => settles(it, door));
    const payment = await exact(await asks(it, n));
    for (const door of [0, 1]) {
      const { status, body } = await sendTo(it, door, n, 0, payment);
      const l = leaseIn(it, n, door);
      t.diagnostic(`${what}, door ${door}: ${JSON.stringify([status, body.error, l.ticksPaidToHost, l.ticksPaidByRenter, `${l.lossKind ?? ''} ${micro(l.losses)}`])}`);
      assert.equal(status, 502, what);
      assert.ok(['unknown', 'host_unreachable'].includes(body.error as string), `${what}: ${body.error}`);
      assert.deepEqual([l.ticksPaidToHost, l.ticksPaidByRenter, settles(it, door)], [0, 0, before[door]], what);
      if (micro(l.losses) !== '0') assert.equal(l.lossKind, 'host_refused', what);
    }
  }
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling')], [[], []]);
});

// ---- At once, and with the key program away

test('two ticks of one lease at once: one is busy, and one voucher is signed', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}]);
  it.coinbase.answer = 'slow';
  const required = await asks(it, 0);
  for (const door of [0, 1]) {
    const all = await Promise.all([await exact(required), await exact(required)].map((payment) => sendTo(it, door, 0, 0, payment)));
    assert.deepEqual(all.map(({ status, body }) => [status, body.error]).sort(), [[200, undefined], [409, 'busy']]);
    assert.deepEqual([paidCalls(it, door), settles(it, door), leaseIn(it, 0, door).nextIndex], [1, 1, 1]);
  }
});

test('one payment on two leases at once pays one host', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}]);
  it.coinbase.answer = 'slow';
  // It names the first lease, so the second would refuse it if it came first.
  const payment = await exact(await asks(it, 0));
  for (const door of [0, 1]) {
    const verifies = (): number => it.coinbase.calls.filter((call) => call.door === door && call.path === '/verify').length;
    const first = sendTo(it, door, 0, 0, payment);
    for (const until = Date.now() + 10_000; verifies() === 0; await sleep(5)) assert.ok(Date.now() < until);
    const all = [await sendTo(it, door, 1, 0, payment), await first];
    assert.deepEqual(all.map(({ status, body }) => [status, body.error]), [[409, 'payment_reused'], [200, undefined]], `door ${door}: ${JSON.stringify(all)}`);
    assert.equal(paidCalls(it, door), 1);
  }
});

test('one payment that names no lease, on two leases at the same moment, pays one host', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}]);
  it.coinbase.answer = 'slow';
  const { extensions: _, ...payment } = await exact(await asks(it, 0)) as unknown as Record<string, unknown>;
  for (const door of [0, 1]) {
    const all = await Promise.all([0, 1].map((n) => sendTo(it, door, n, 0, payment)));
    assert.deepEqual(all.map(({ status, body }) => [status, body.error]).sort(), [[200, undefined], [409, 'payment_reused']], `door ${door}: ${JSON.stringify(all)}`);
    assert.deepEqual([paidCalls(it, door), settles(it, door)], [1, 1]);
  }
});

test("One slow host does not hold up another's tick.", { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, { k: 1 }], { hosts: 2, doors: ['rattle'] });
  it.hosts[0]!.next('hang', isPaid);
  const slow = sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  await sleep(500);
  const other = await sendTo(it, 0, 1, 0, await exact(await asks(it, 1)));
  assert.equal(other.status, 200);
  assert.ok(other.ms < 3000, `${other.ms} ms`);
  assert.deepEqual([(await slow).status, settles(it, 0)], [502, 1]);
});

test('a host that does not answer the payment of a deposit, and another one that day', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, { k: 1 }, {}], { hosts: 2, settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  for (const { next } of it.hosts) next('hang', isPaid);
  await sameAnswers(it, [paid(0), paid(1), paid(2)]);
  for (const n of [0, 1, 2]) t.diagnostic(JSON.stringify([leaseIn(it, n).lossKind, micro(leaseIn(it, n).losses), leaseIn(it, n).stopped]));
});

test('a host that costs the door more than its budget of a day is hidden, and the waits for deposits have a cap of their own', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{}, {}, {}, { k: 1 }, { k: 2 }], { hosts: 3, settings: { CHARTER_HOST_DAILY_LOSS: '15000', CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP: '11500' } });
  await sameAnswers(it, [paid(0)]);
  for (const n of [1, 2]) {
    it.hosts[0]!.next({ status: 500, body: { error: 'no_disk' } }, isPaid);
    await sameAnswers(it, [paid(n), get('/v1/hosts')]);
  }
  assert.equal(JSON.parse(readFileSync(join(it.doors[1]!.dataDir, 'hosts.json'), 'utf8')).hosts[0].state, 'hidden');
  // The first wait fits under the cap, and the second one is its host's.
  for (const k of [1, 2]) it.hosts[k]!.next('hang', isPaid);
  await sameAnswers(it, [paid(3), paid(4)]);
  assert.deepEqual([3, 4].map((n) => leaseIn(it, n).lossKind), ['deposit_timeout', 'host_refused']);
});

test('of many hours at once none is sold any more once those under way reach the cap of the day', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases(Array.from({ length: 12 }, () => ({})), { doors: ['rattle'], files: () => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro: '475000' } }) });
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 4000;
  const payments = await Promise.all(Array.from({ length: 12 }, async (_, n) => exact(await asks(it, n))));
  const all = await Promise.all(payments.map((payment, n) => sendTo(it, 0, n, 0, payment)));
  assert.deepEqual(all.map(({ status, body }) => `${status} ${body.error ?? ''}`).sort(), [...Array(3).fill('200 '), ...Array(9).fill('503 retry_later')]);
  // The third begins with 495,000.
  assert.equal(paidCalls(it, 0), 3);
  // Their renters have paid, so there is room again.
  assert.equal((await sendTo(it, 0, all.findIndex(({ status }) => status === 503), 0, await exact(await asks(it, all.findIndex(({ status }) => status === 503))))).status, 200);
});

test('the cap of the day, to the micro, and with an hour that is undecided', { skip, timeout: 300_000 }, async () => {
  const spent = (micro: string) => ({ files: () => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro } }) });
  const over = await withLeases([{}], spent('500000'));
  await sameAnswers(over, [tickOf(0, 0), tickOf(0, 'x'), { ...tickOf(0, 0), path: `/v1/leases/${'c'.repeat(32)}/ticks` }]);
  const it = await withLeases([{}, {}], spent('490000'));
  it.coinbase.settles = 'no';
  await sameAnswers(it, [paid(0), tickOf(0, 1), tickOf(0, 2), tickOf(1, 0)]);
  // What the hour itself costs is not asked: one micro of room is enough.
  const near = await withLeases([{}], spent('499999'));
  await sameAnswers(near, [tickOf(0, 0), paid(0)]);
  assert.equal(leaseIn(near, 0).ticksPaidByRenter, 1);
});

test('hours of 300,000 beside a cap of 500,000: two at once, one while another is undecided, one after one that nobody paid, and none once the cap is reached', { skip, timeout: 600_000 }, async () => {
  const hosts = [0, 1, 2].map((k) => hostIdOf(`https://host${k}.example`));
  const large = { hosts: 3, price: 300_000n, settings: { CHARTER_LARGE_HOSTS: hosts.join(','), CHARTER_HOST_DEPOSIT: '400000' } };
  const leases = [0, 1, 2].map((k) => ({ k }));
  const today = (micro: string) => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro } });

  const it = await withLeases(leases, { ...large, doors: ['rattle'] });
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 4000;
  const payments = await Promise.all(leases.map(async (_, n) => exact(await asks(it, n))));
  const all = await Promise.all(payments.map((payment, n) => sendTo(it, 0, n, 0, payment)));
  assert.deepEqual(all.map(({ status, body }) => `${status} ${body.error ?? ''}`).sort(), ['200 ', '200 ', '503 retry_later']);
  assert.equal(paidCalls(it, 0), 2);

  const undecided = await withLeases(leases, large);
  undecided.coinbase.settles = 'no';
  await sameAnswers(undecided, [paid(0), tickOf(0, 1)]);
  assert.equal(openIn(undecided, 'settling').length, 1);
  undecided.coinbase.settles = undefined;
  await sameAnswers(undecided, [paid(1)]);
  assert.equal(leaseIn(undecided, 1).ticksPaidByRenter, 1);

  const spent = await withLeases(leases, { ...large, files: () => today('300000') });
  await sameAnswers(spent, [paid(0)]);
  assert.equal(leaseIn(spent, 0).ticksPaidByRenter, 1);
  const over = await withLeases(leases, { ...large, files: () => today('500000') });
  await sameAnswers(over, [tickOf(0, 0), tickOf(1, 0)]);
});

test('a free read asks no host while what the day has cost and an undecided hour reach the cap', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, { ticks: 1 }], { files: () => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro: '490000' } }) });
  it.coinbase.settles = 'no';
  await sameAnswers(it, [paid(0), get(`/v1/leases/${idOf(1)}`)]);
  const reads = it.hosts[0]!.calls.filter(({ method, path }) => method === 'GET' && path === `/v1/leases/${idOf(1)}`);
  assert.deepEqual([openIn(it, 'settling').length, reads.length], [1, 0]);
});

test('the key program is down: 503 retry_later, no facilitator settles, and an alert', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}], { doors: ['rattle'] });
  const required = await asks(it, 0);
  await it.doors[0]!.keys!.stop();
  // As the page's own ticker, which asks again for 5 minutes, each time with a new payment.
  for (let i = 0; i < 5; i++) {
    const { status, body } = await sendTo(it, 0, 0, 0, await exact(required));
    assert.deepEqual([status, body], [503, { error: 'retry_later' }]);
  }
  assert.deepEqual([paidCalls(it, 0), settles(it, 0), leaseIn(it, 0, 0).nextIndex], [0, 0, 0]);
  assert.match(it.doors[0]!.said!(), /a payment can't be verified: it was not asked/);
  await it.doors[0]!.keys!.start();
  await sleep(6000);
  assert.equal((await sendTo(it, 0, 0, 0, await exact(required))).status, 200);
  assert.deepEqual([paidCalls(it, 0), settles(it, 0), leaseIn(it, 0, 0).nextIndex], [1, 1, 1]);
});

test('the key program answers nonsense, or is cut off, and the hour is paid once', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, {}, {}, {}, {}], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  // Nonsense to the end. Then it is itself again, and the page's next try pays once.
  keys.how = (path) => (isAsk(path) ? { status: 200, body: '{"a":1}' } : 'pass');
  const required = await asks(it, 0);
  const first = await sendTo(it, 0, 0, 0, await exact(required));
  assert.deepEqual([first.status, first.body, settles(it, 0)], [503, { error: 'retry_later' }, 0]);
  assert.equal(openIn(it, 'asked').length, 1);
  assert.match(it.doors[0]!.said!(), /does not say whether a host was paid/);
  // A refusal does not settle it either.
  keys.how = (path) => (isAsk(path) ? { status: 400, body: '{"error":"not_found"}' } : 'pass');
  assert.equal((await sendTo(it, 0, 0, 0, await exact(required))).status, 503);
  assert.equal(openIn(it, 'asked').length, 1);
  keys.how = () => 'pass';
  assert.equal((await sendTo(it, 0, 0, 0, await exact(required))).status, 200);
  assert.deepEqual([paidCalls(it, 0), settles(it, 0), journal(it, 'asked').filter(({ index }) => index !== undefined).length], [1, 1, 1]);
  // Cut off once, before it had its question, and before and after it had a report.
  for (const [i, [is, way]] of ([[isAsk, 'leave'], [isReport, 'leave'], [isReport, 'lost']] as const).entries()) {
    let left = 1;
    keys.how = (path) => (is(path) && left-- > 0 ? way : 'pass');
    const before = paidCalls(it, 0);
    const { status, body } = await sendTo(it, 0, i + 1, 0, await exact(await asks(it, i + 1)));
    assert.deepEqual([i, status, body.error, paidCalls(it, 0) - before], [i, 200, undefined, 1]);
  }
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling'), settles(it, 0)], [[], [], 4]);
  // Its first word is lost, so the host is never sent what it signs. It waits 30 seconds, and then says that the hour may have been paid: that is the door's own loss, and nobody else's.
  let left = 1;
  keys.how = (path) => (isAsk(path) && left-- > 0 ? 'lost' : 'pass');
  const lost = await sendTo(it, 0, 4, 0, await exact(await asks(it, 4)));
  const { stopped, losses, ticksPaidToHost } = leaseIn(it, 4, 0);
  assert.deepEqual([lost.status, stopped, micro(losses), ticksPaidToHost, settles(it, 0)], [502, true, '0', 0, 4]);
  assert.equal(JSON.parse(readFileSync(join(it.doors[0]!.dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro, '10000');
  assert.equal(JSON.parse(readFileSync(join(it.doors[0]!.dataDir, 'hosts.json'), 'utf8')).hosts[0].leases.hostFailed, 0);
  assert.deepEqual([openIn(it, 'asked'), openIn(it, 'settling')], [[], []]);
});

test('the key program hangs: 503 retry_later, and the next try pays once', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  keys.how = (path) => (isAsk(path) ? 'hang' : 'pass');
  const required = await asks(it, 0);
  const { status, body, ms } = await sendTo(it, 0, 0, 0, await exact(required));
  t.diagnostic(`${Math.round(ms / 1000)} s`);
  assert.deepEqual([status, body, settles(it, 0)], [503, { error: 'retry_later' }, 0]);
  keys.how = () => 'pass';
  assert.equal((await sendTo(it, 0, 0, 0, await exact(required))).status, 200);
  assert.deepEqual([paidCalls(it, 0), settles(it, 0)], [1, 1]);
});

// ---- At a start, and beside the hour

test('lines that a door left open, as after a kill or a power cut: the ledger decides first, and then the key program and the chain', { skip, timeout: 300_000 }, async () => {
  const began = Date.now() - 7_200_000;
  const line = (n: number, lease: number, more: object = {}): string => `${JSON.stringify({ n, at: began, leaseId: idOf(lease), index: 0, price: '10000', ...more })}\n`;
  const nonces = Array.from({ length: 12 }, () => nonce());
  const pays = (lease: number, paidBefore = 0): object => ({
    paidBefore, payer: RENTER.address.toLowerCase(), scheme: 'exact', payTo: DOOR.address.toLowerCase(), from: RENTER.address.toLowerCase(), nonce: nonces[lease], value: '11000', validBefore: Math.floor(began / 1000) + 240,
  });
  const ran = { ticks: 1 };
  const unpaidOne = { ticks: 1, more: { ticksPaidByRenter: 0 } };
  const it = await withLeases([
    ran, ran, unpaidOne, unpaidOne,
    // The TypeScript door sold one hour since. The first of these two had not been paid by then.
    { ticks: 2, more: { ticksPaidByRenter: 1 } }, { ticks: 2 },
    { ticks: 1, more: { ticksPaidByRenter: 0, stopped: true, losses: '10000' as never, lossKind: 'settle_failed_transient' } }, unpaidOne, unpaidOne, {}, unpaidOne,
  ], { doors: ['rattle'], files: (it) => {
    // One of them settled two hours ago. In a town nobody makes blocks, so it is that many back.
    const chain = it.base.chains[0]!;
    chain.nonces.set(`${RENTER.address} ${nonces[3]}`.toLowerCase(), { block: chain.block - 3500n, tx: `0x${'ab'.repeat(32)}`, to: DOOR.address, value: 11_000n });
    return {
      // The last line is torn.
      'asked.jsonl': `${line(1, 0, { paidBefore: 0 })}${line(2, 8, { paidBefore: 0 })}${line(5, 10, { paidBefore: 0 })}${line(3, 9)}{"n":3,"end":"not_paid"}\n${line(4, 9)}{"n":4,"en`,
      'settling.jsonl': [line(1, 1, pays(1)), line(2, 2, pays(2)), line(3, 3, pays(3)), line(4, 4, pays(4)), line(5, 5, pays(5)), line(6, 6, pays(6)), line(7, 7), line(8, 8, pays(8)), '{"n":8,"end":"bo'].join(''),
    };
  } });
  const door = it.doors[0]!;
  // At the start, as the ledger has 0 and 1, 5 and 6. Then as the chain has it.
  assert.match(door.said!(), /7 paid hours were under way when the door ended\. It finds out how they did, and until then their leases answer retry_later\. Of 1 it can't/);
  for (const until = Date.now() + 20_000; openIn(it, 'settling').length > 1; await sleep(100)) assert.ok(Date.now() < until, JSON.stringify(openIn(it, 'settling')));
  await sleep(300);
  await inTime(() => assert.deepEqual([openIn(it, 'settling').map(({ n }) => n), openIn(it, 'asked').map(({ n }) => n)], [[7], [4]]));
  const paidFor = Array.from({ length: 9 }, (_, n) => leaseIn(it, n, 0)).map(({ ticksPaidToHost, ticksPaidByRenter, stopped }) => [ticksPaidToHost, ticksPaidByRenter, stopped]);
  assert.deepEqual(paidFor, [[1, 1, false], [1, 1, false], [1, 0, false], [1, 1, false], [2, 1, false], [2, 2, false], [1, 0, true], [1, 0, false], [1, 0, false]]);
  assert.equal(JSON.parse(readFileSync(join(door.dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro, '40000', '2, 4, 8 and 10 are the door\'s own');
  // Nobody is blocked or stopped, and the next hour is as any other. One that does not fit waits for somebody to look. The next try takes up the one that was asked for.
  const terms = await asks(it, 2, 1);
  for (const [n, index, status] of [[2, 1, 200], [3, 1, 200], [4, 2, 200], [7, 1, 503], [9, 0, 200]] as const) {
    const { status: was, body } = await sendTo(it, 0, n, index, await exact(status === 503 ? terms : await asks(it, n, index)));
    assert.deepEqual([n, was], [n, status], JSON.stringify(body));
  }
  await sleep(200);
  await inTime(() => assert.deepEqual([openIn(it, 'asked'), settles(it, 0)], [[], 4]));
  await door.stop();
  writeFileSync(join(door.dataDir, 'asked.jsonl'), '{"n":1,"leaseId":5}\n');
  await assert.rejects(door.start(), /asked\.jsonl/);
  await door.stop();
  writeFileSync(join(door.dataDir, 'asked.jsonl'), '');
  await door.start();
});

test('a file that cannot be written: nothing is asked, or the renter is not charged, or the hour is kept until it can be', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}, {}, {}], { doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
  const { dataDir } = it.doors[0]!;
  const unpaid = (): string => { try { return JSON.parse(readFileSync(join(dataDir, `${LEDGER_FILE}.unpaid`), 'utf8')).micro; } catch { return '0'; } };
  chmodSync(join(dataDir, 'asked.jsonl'), 0o400);
  const first = await sendTo(it, 0, 0, 0, await exact(await asks(it, 0)));
  assert.deepEqual([first.status, first.body, paidCalls(it, 0), settles(it, 0), unpaid()], [503, { error: 'retry_later' }, 0, 0, '0']);
  chmodSync(join(dataDir, 'asked.jsonl'), 0o600);
  // The host has its hour, and the door pays for it.
  chmodSync(join(dataDir, 'settling.jsonl'), 0o400);
  const second = await sendTo(it, 0, 1, 0, await exact(await asks(it, 1)));
  assert.deepEqual([second.status, second.body, paidCalls(it, 0), settles(it, 0), unpaid()], [503, { error: 'retry_later' }, 1, 0, '10000']);
  assert.deepEqual([leaseIn(it, 1, 0).ticksPaidToHost, leaseIn(it, 1, 0).ticksPaidByRenter, leaseIn(it, 1, 0).stopped, openIn(it, 'asked')], [1, 0, false, []]);
  chmodSync(join(dataDir, 'settling.jsonl'), 0o600);
  // The renter has paid. Until that is in the ledger the door takes no other payment.
  it.coinbase.settles = 'slow';
  it.coinbase.slowMs = 1500;
  const payment = await exact(await asks(it, 3));
  const third = sendTo(it, 0, 2, 0, await exact(await asks(it, 2)));
  for (const until = Date.now() + 5000; settles(it, 0) === 0 && Date.now() < until; await sleep(10));
  chmodSync(dataDir, 0o500);
  try {
    assert.equal((await third).status, 200);
    assert.equal(leaseIn(it, 2, 0).ticksPaidByRenter, 0);
    const other = await sendTo(it, 0, 3, 0, payment);
    assert.deepEqual([other.status, other.body, paidCalls(it, 0)], [503, { error: 'retry_later' }, 2]);
    assert.equal((await fetch(`${it.doors[0]!.url}/v1/hosts`)).status, 200);
    assert.equal(openIn(it, 'settling').length, 1);
  } finally {
    chmodSync(dataDir, 0o700);
  }
  for (const until = Date.now() + 8000; leaseIn(it, 2, 0).ticksPaidByRenter === 0 && Date.now() < until; await sleep(100));
  await sleep(200);
  await inTime(() => assert.deepEqual([leaseIn(it, 2, 0).ticksPaidByRenter, unpaid(), openIn(it, 'settling')], [1, '10000', []]));
  assert.equal((await sendTo(it, 0, 3, 0, payment)).status, 200);
});

test('with a facilitator that does not take channels a tick is by exact only, and it is asked once; with one that says nothing too, until it answers', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}, {}]);
  const own = it.doors[1]!;
  own.args = ['--test-times', '{"again":500}'];
  const asked = (): number => it.payai.calls.filter(({ door, path }) => door === 1 && path === '/supported').length;
  for (const [index, supported] of (['exact', 'nothing'] as const).entries()) {
    it.payai.supported = supported;
    await Promise.all(it.doors.map((door) => door.stop()));
    const before = asked();
    await Promise.all(it.doors.map((door) => door.start()));
    await sleep(2000);
    await fromHere(it);
    // This door goes on to ask meanwhile.
    await sameAnswers(it, [tickOf(0, index), paid(0, index)]).catch(only(supported === 'exact' ? /^$/ : /^(calls to PayAI|order of calls)/));
    if (supported === 'exact') {
      assert.equal(asked() - before, 1, 'its answer is a no');
      assert.match(own.said!(), /does not list batch-settlement on eip155:8453; ticks are exact only until a restart/);
    } else {
      await inTime(() => assert.ok(asked() - before > 2, String(asked() - before)));
      assert.equal(own.said!().split('does not say whether it takes batch-settlement').length, 2, own.said!());
    }
  }
  it.payai.supported = undefined;
  await sleep(1500);
  await inTime(async () => assert.deepEqual(await schemes(it, 1, 1, 0), ['batch-settlement', 'exact']));
  assert.match(own.said!(), /takes batch-settlement on eip155:8453 after all/);
});
/** How one door may be paid for this hour. */
const schemes = async (it: Awaited<ReturnType<typeof withLeases>>, door: number, n: number, index: number): Promise<string[]> => {
  const res = await fetch(`${it.doors[door]!.url}/v1/leases/${idOf(n)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index }) });
  return decodePaymentRequiredHeader(res.headers.get('payment-required')!).accepts.map(({ scheme }) => scheme).sort();
};

test('a door whose way out comes up after it takes channels once PayAI has answered', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([{}], { doors: ['rattle'] });
  const door = it.doors[0]!;
  const ports = await Promise.all([0, 0, 0, 0].map(() => freePort()));
  door.args = ['--test-times', '{"again":500}'];
  door.outIsAway = ports.join(',');
  await door.stop();
  await door.start();
  await sleep(1500);
  await inTime(() => assert.match(door.said!(), /does not say whether it takes batch-settlement/));
  for (const [n, real] of door.way![0]!.split(',').entries()) {
    const relay = createServer((from) => { const to = connect(Number(real), '127.0.0.1'); from.on('error', () => to.destroy()).pipe(to).on('error', () => from.destroy()).pipe(from); }).listen(ports[n], '127.0.0.1');
    t.after(() => relay.close());
  }
  await sleep(2000);
  await inTime(async () => assert.deepEqual(await schemes(it, 0, 0, 0), ['batch-settlement', 'exact']));
  const required = await asks(it, 0);
  assert.equal((await sendTo(it, 0, 0, 0, await channelOf(required, 11_000n, 100_000n, configOf(10, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` })))).status, 200);
});

test('the end of a line that is the door\'s own spending is on the disk at once, and that of an hour which was paid need not be', { skip: noStrace, timeout: 300_000 }, async () => {
  const began = Date.now() - 7_200_000;
  const it = await withLeases([{ ticks: 1, more: { ticksPaidByRenter: 0 } }, { ticks: 1, more: { ticksPaidByRenter: 0 } }, {}], { doors: ['rattle'] });
  const door = it.doors[0]!;
  await door.stop();
  const line = (lease: number, more: object = {}): string => `${JSON.stringify({ n: 1, at: began, leaseId: idOf(lease), index: 0, price: '10000', paidBefore: 0, ...more })}\n`;
  // The first has the host's yes, and never came to settle. The payment of the second never went through.
  writeFileSync(join(door.dataDir, 'asked.jsonl'), line(0));
  writeFileSync(join(door.dataDir, 'settling.jsonl'), line(1, { payer: RENTER.address.toLowerCase(), scheme: 'exact', payTo: DOOR.address.toLowerCase(), from: RENTER.address.toLowerCase(), nonce: nonce(), value: '11000', validBefore: Math.floor(began / 1000) + 240 }));
  const log = join(door.dataDir, '..', 'ends.strace');
  door.under = logged(log);
  await door.start();
  for (const until = Date.now() + 20_000; openIn(it, 'settling').length + openIn(it, 'asked').length > 0; await sleep(100)) assert.ok(Date.now() < until);
  assert.equal((await sendTo(it, 0, 2, 0, await exact(await asks(it, 2)))).status, 200);
  await sleep(500);
  /** What came after the end of line `n`, before the next write to that file. */
  const isSynced = (name: string, n: number): boolean => {
    const calls = readFileSync(log, 'utf8').split('\n').filter((it) => it.includes(`/${name}.jsonl>`));
    const at = calls.findIndex((it) => it.includes(`write(`) && it.includes(`{\\"n\\":${n},\\"end\\"`));
    assert.ok(at >= 0, `${name} ${n}`);
    return /f(data)?sync\(/.test(calls[at + 1] ?? '');
  };
  await inTime(() => assert.deepEqual([isSynced('asked', 1), isSynced('settling', 1), isSynced('asked', 2), isSynced('settling', 2)], [true, true, false, false]));
});

test('the first hour of a home gives it a host and its referrer, who gets a share of each', { skip, timeout: 300_000 }, async () => {
  const referral = `0x${'d7'.repeat(20)}`;
  const it = await withLeases([{ more: { referral } as never }, { more: { referral } as never, ticks: 24 }], { files: () => ({ 'residents.json': [{ homeId: hash('home 1'), leaseId: idOf(1), web: 'https://h.host0.example', category: 'compute', wallet: RENTER.address.toLowerCase(), listedAt: Date.now() - 1000, selfPaidHours: 0 }] }) });
  await sameAnswers(it, [paid(0), paid(0, 1), paid(1, 24)]);
  assert.equal(JSON.parse(readFileSync(join(it.doors[1]!.dataDir, 'residents.json'), 'utf8'))[0].selfPaidHours, 1);
  assert.match(readFileSync(join(it.doors[1]!.dataDir, 'referrals.json'), 'utf8'), new RegExp(referral));
});

test('a browser that asks for HTML gets the same JSON as others', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{}], { doors: ['rattle'] });
  const ask = (headers: Record<string, string>) => fetch(`${it.doors[0]!.url}/v1/leases/${idOf(0)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"index":0}' });
  const [plain, browser] = [await ask({}), await ask({ accept: 'text/html', 'user-agent': 'Mozilla/5.0' })];
  assert.deepEqual([browser.status, browser.headers.get('content-type'), browser.headers.get('payment-required')], [402, plain.headers.get('content-type'), plain.headers.get('payment-required')]);
  assert.equal(await browser.text(), await plain.text());
});

test('a paid hour takes about as long as at the other door', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases([{}, {}]);
  const by = async (n: number, make: (required: PaymentRequired, index: number) => Promise<Paid>): Promise<void> => {
    const took: [number[], number[]] = [[], []];
    const required = await asks(it, n);
    for (let index = 0; index < 200; index++) {
      const payment = await make(required, index);
      // In turn, so that whatever else this machine does meets both.
      for (const door of index % 2 === 0 ? [0, 1] : [1, 0]) {
        const { status, body, ms } = await sendTo(it, door, n, index, payment);
        assert.equal(status, 200, `${index}: ${JSON.stringify(body)}`);
        took[door as 0 | 1].push(ms);
      }
    }
    const [there, here] = took.map((all) => all.sort((a, b) => a - b)).map((all) => ({ middle: all[100]!, late: all[199]! })) as [{ middle: number; late: number }, { middle: number; late: number }];
    const shown = `200 hours by ${n === 0 ? 'exact' : 'voucher'}: the middle ${here.middle.toFixed(1)} ms and ${there.middle.toFixed(1)} ms in TypeScript, the slowest ${here.late.toFixed(1)} and ${there.late.toFixed(1)} ms`;
    t.diagnostic(shown);
    assert.ok(here.middle < there.middle * 1.25 + 5, shown);
  };
  await by(0, (required) => exact(required));
  const of = (required: PaymentRequired) => configOf(7, { receiverAuthorizer: required.accepts.find(({ scheme }) => scheme === 'batch-settlement')!.extra!.receiverAuthorizer as `0x${string}` });
  await by(1, async (required, index) => {
    if (index > 0) return channelOf(required, 11_000n * BigInt(index + 1), undefined, of(required));
    return channelOf(required, 11_000n, 11_000n * 200n, of(required));
  });
});

test('pages and what reads for free are as fast as before beside 32 paid hours that hang', { skip, timeout: 300_000 }, async (t) => {
  // On three hosts, since more than 9 at one are sent away.
  const leases = Array.from({ length: 32 }, (_, n) => ({ k: n % 3 }));
  const it = await withLeases(leases, { hosts: 3, doors: ['rattle'], files: (it) => {
    const { [LEDGER_FILE]: file } = filesFor(it, leases) as { [LEDGER_FILE]: DoorLease[] };
    // The names of the first 11 hosts are never found.
    for (const [n, lease] of file.slice(0, 11).entries()) {
      const url = `https://silent${n}.example`;
      Object.assign(lease, { offerId: `${hostIdOf(url)}:town`, offer: { ...lease.offer, hostId: hostIdOf(url), url } });
    }
    return { [LEDGER_FILE]: file };
  } });
  const idle = await withLeases([], { doors: ['rattle'] });
  const [door, other] = [it.doors[0]!, idle.doors[0]!];
  const payments = await Promise.all(Array.from({ length: 32 }, async (_, n) => exact(await asks(it, n))));
  const keys = await keysBetween(t, it, 0);
  let done = 0;
  const send = (n: number) => sendTo(it, 0, n, 0, payments[n]).then((said) => { done++; return said; });
  // 11 wait for a facilitator, 11 for a name, and 10 for the key program.
  it.coinbase.answer = 'slow';
  it.coinbase.slowMs = 15_000;
  const all = [];
  for (let n = 11; n < 22; n++) all.push(send(n));
  for (const until = Date.now() + 5000; it.coinbase.calls.length < 11 && Date.now() < until; await sleep(20));
  it.coinbase.answer = 'yes';
  for (let n = 0; n < 11; n++) all.push(send(n));
  await sleep(500);
  keys.how = (path) => (path === '/v1/sign' || isAsk(path) ? 'hang' : 'pass');
  for (let n = 22; n < 32; n++) all.push(send(n));
  await sleep(500);
  // Each place is taken.
  await inTime(async () => assert.equal((await fetch(`${door.url}/v1/leases/${idOf(0)}/ticks`, { method: 'POST' })).status, 503));
  const paths = ['/robots.txt', '/', '/v1/door', '/v1/recent', '/v1/hosts'];
  for (const path of paths) {
    const took: [number[], number[]] = [[], []];
    for (let i = 0; i < 40; i++) {
      for (const [k, { url }] of [door, other].entries()) {
        const began = performance.now();
        const res = await fetch(url + path, { headers: { 'x-forwarded-for': `198.51.101.${i}` } });
        await res.arrayBuffer();
        assert.equal(res.status, 200, path);
        took[k as 0 | 1].push(performance.now() - began);
      }
    }
    const [here, there] = took.map((some) => some.sort((a, b) => a - b)) as [number[], number[]];
    const shown = `${path}: ${here[20]!.toFixed(2)} ms beside 32 that hang and ${there[20]!.toFixed(2)} ms at an idle door, the slowest but one of 40 ${here[38]!.toFixed(2)} and ${there[38]!.toFixed(2)} ms`;
    t.diagnostic(shown);
    assert.ok(here[20]! < there[20]! * 2 + 1 && here[38]! < there[38]! + 500, shown);
  }
  assert.equal(done, 0, 'they all wait still');
  keys.how = () => 'pass';
  const said = await Promise.all(all);
  t.diagnostic(JSON.stringify(said.map(({ status, body }) => `${status} ${body.error ?? ''}`).reduce<Record<string, number>>((sum, one) => ({ ...sum, [one]: (sum[one] ?? 0) + 1 }), {})));
  assert.ok(said.slice(0, 11).every(({ status }) => status === 200));
  assert.equal(settles(it, 0), paidCalls(it, 0));
});
