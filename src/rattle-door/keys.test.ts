// The Rattle door as the client of the key program (rattle/door/src/keys.rt), and what it books of that one's events (books.rt). Against the real `charter-door keys`, a stand-in that answers badly, and the door in TypeScript before and after it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HOSTS_FILE, HostRegistry } from '../door/hosts.js';
import { bookLeftOver, EventLog, EVENTS_AT_FILE, EVENTS_FILE, type KeyEvent } from '../door/keys/events.js';
import { ask, doorSide, HOST, KEY, LEASE, PAYER, type DoorSide } from '../door/keys/test-door.js';
import { DoorLedger, LEDGER_FILE } from '../door/ledger.js';
import { optinCodeOf, optinKey } from '../door/optin-codes.js';
import type { KeyEvents } from '../door/pay/books.js';
import { PAYOUTS_FILE } from '../door/referral-payouts.js';
import { REFERRALS_FILE, ReferralStore } from '../door/referrals.js';
import { leaseRefOf, verifyReceipt, type SignedReceipt } from '../door/receipts.js';
import { coreRunsHere } from '../door/test-core.js';
import { freePort } from '../rattle-base/serve.js';
import { Asker } from './ask.js';
import { ask as visit } from './compare.js';
import { DOOR_PROGRAM, folder, stopFirst, texts } from './programs.js';
import { begin, least, saysIt, type Process } from './whole.js';

const skip = coreRunsHere();
const noStrace = skip || ((process.env.PATH ?? '').split(':').some((at) => existsSync(join(at, 'strace'))) ? false : 'there is no strace in PATH');
const MAIN = fileURLToPath(new URL('../door/main.ts', import.meta.url));
const LOSS = 2_000_000;
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;

/** `charter-door ask` as the door of this folder and socket. */
async function client(t: TestContext, dataDir: string, socket: string, before: string[] = []): Promise<(...question: unknown[]) => Promise<any>> {
  const asker = new Asker(120_000, before);
  t.after(() => asker.stop());
  assert.equal(await asker.ask('k', [dataDir, socket, LOSS]), null);
  return (...question) => asker.ask('K', question);
}

/** The key program as a process of its own, beside a door's folder. */
async function keysBeside(t: TestContext, before: (d: DoorSide) => void = () => {}, more: Record<string, string> = {}): Promise<DoorSide & { program: Process; begin: () => Promise<Process> }> {
  const d = await doorSide();
  t.after(() => d.close());
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([{ leaseId: LEASE }]);
  before(d);
  const start = async (): Promise<Process> => {
    const it = begin(process.execPath, ['--import', 'tsx', MAIN, 'keys'], { PATH: process.env.PATH, ...d.env, ...more });
    stopFirst(t, async () => void (await it.stop('SIGKILL')));
    await saysIt(it, 'charter-keys listening on ');
    return it;
  };
  return Object.assign(d, { program: await start(), begin: start });
}
const eventsAt = (dir: string): string | undefined => (existsSync(join(dir, EVENTS_AT_FILE)) ? readFileSync(join(dir, EVENTS_AT_FILE), 'utf8') : undefined);

// ---- Each path of the key program

test('who, books, sign, optin, receipt, reap, payouts and sweep give what the key program says', { skip, timeout: 60_000 }, async (t) => {
  const d = await keysBeside(t, (x) => x.writeLeases([{ leaseId: LEASE, nextIndex: 1, paid: 1 }]));
  const keys = await client(t, d.data, d.socket);
  assert.equal(await keys('book'), 0);
  assert.deepEqual(await keys('who'), (await ask(d.socket, 'GET', '/v1/who')).body);
  assert.equal((await keys('who')).payer, PAYER);
  assert.deepEqual(await keys('books'), [], 'no host has money or waits');
  assert.equal(await keys('waits', HOST), false);
  const headers = await keys('sign', HOST, 'POST', '/v1/leases?a=b', '{"a":"\u00e9"}');
  const theirs = (await ask(d.socket, 'POST', '/v1/sign', { hostId: HOST, method: 'POST', path: '/v1/leases', body: '' })).body.headers as object;
  assert.deepEqual(Object.keys(headers), Object.keys(theirs));
  // A job is large.
  assert.deepEqual(Object.keys(await keys('sign', HOST, 'POST', '/v1/leases', 'x'.repeat(200_000))), Object.keys(theirs));
  for (const kind of ['lease', 'grant'] as const) assert.equal(await keys('optin', kind, LEASE), optinCodeOf(optinKey(KEY), kind, LEASE));
  const lease = JSON.parse(readFileSync(join(d.data, LEDGER_FILE), 'utf8'))[0] as { offer: { intervalSeconds: number }; image: string };
  const receipt = { v: 1, kind: 'job', door: 'https://a.example', leaseRef: leaseRefOf(LEASE), hostId: HOST, image: lease.image, ticksPaid: 1, intervalSeconds: lease.offer.intervalSeconds, sha256: 'ab'.repeat(32), bytes: 3, at: Date.now() };
  const signed = (await keys('receipt', receipt)) as SignedReceipt;
  assert.equal(await verifyReceipt(signed), true, JSON.stringify(signed));
  for (const [name, ...rest] of [['reap', [HOST]], ['payouts'], ['sweep']]) assert.equal(await keys(name, ...rest), null, String(name));

  // What it says no to, by its word.
  const other = 'cd'.repeat(32);
  for (const [question, word] of [
    [['sign', other, 'GET', '/', ''], 'unknown_host'], [['sign', HOST, 'PUT', '/', ''], 'bad_request'], [['waits', 'x'], 'bad_request'], [['tick', other, LEASE, 1, 5000, null], 'unknown_host'], [['tick', HOST, LEASE, 0, 5000, null], 'bad_index'],
    [['tick', HOST, LEASE, 1, 5001, null], 'bad_price'], [['tick', HOST, '2'.repeat(32), 1, 5000, null], 'unknown_lease'], [['lost', 'a'.repeat(32)], 'unknown_call'], [['coinbase', 'verify'], 'no_coinbase_key'],
    [['receipt', { ...receipt, ticksPaid: 2 }], 'not_as_recorded'], [['receipt', { ...receipt, leaseRef: other }], 'unknown_lease'], [['sign', HOST, 'POST', '/', 'x'.repeat(600_000)], 'too_large'], [['optin', 'lease', 'a'], 'bad_request'],
  ] as const) assert.deepEqual(await keys(...question), { bad: word }, JSON.stringify(question).slice(0, 200));
  writeFileSync(join(d.data, HOSTS_FILE), '{');
  assert.deepEqual(await keys('sign', HOST, 'GET', '/', ''), { bad: 'facts_unreadable' });
});

/** Pays a tick as the door will: asks, carries each call to the host, and reports. */
async function pay(d: DoorSide, keys: (...q: unknown[]) => Promise<any>, index: number, carry: (send: any) => unknown[] | undefined = () => undefined): Promise<any> {
  let next = await keys('tick', HOST, LEASE, index, 5000, null);
  while (next.send) {
    const { call, headers, body } = next.send;
    const other = carry(next.send);
    if (other) {
      next = await keys(...other);
      continue;
    }
    const said = d.hostOf(HOST).answer(headers, body);
    next = 'lost' in said ? await keys('lost', call) : await keys('report', call, said.status, said.required ?? null, said.response ?? null, said.body ?? '');
  }
  return next;
}

test('a tick is paid to its end, and one whose answer is lost counts as perhaps paid', { skip, timeout: 60_000 }, async (t) => {
  const d = await keysBeside(t);
  const keys = await client(t, d.data, d.socket);
  assert.equal(await keys('book'), 0);
  const first = await pay(d, keys, 0);
  assert.deepEqual(first, { done: { cost: 5000, result: { paidIntervals: 1, paidThrough: 1_800_000_000_000, duplicate: false } } });
  // Its deposit was an event, and is booked by now.
  assert.equal(eventsAt(d.data), '1');
  // Asked again, it is what it was, and nothing is paid.
  const vouchers = d.hostOf(HOST).vouchers.length;
  assert.deepEqual(await keys('tick', HOST, LEASE, 0, 5000, null), first);
  assert.equal(d.hostOf(HOST).vouchers.length, vouchers);
  assert.deepEqual(await keys('books'), [{ hostId: HOST, deposited: 500_000, charged: 5000, atRisk: 495_000, waiting: false }]);

  d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
  const lost = await pay(d, keys, 1, ({ call, headers }) => (headers['payment-signature'] ? ['lost', call] : undefined));
  assert.deepEqual([lost.done.result, lost.done.refused], [undefined, 'no_answer'], JSON.stringify(lost));
  assert.equal(lost.done.cost, 5000);
  // A host that writes more than may be reported, and what is no text, is reported all the same.
  d.writeLeases([{ leaseId: LEASE, nextIndex: 2 }]);
  const odd = await pay(d, keys, 2, ({ call }) => ['report', call, 500, 'x'.repeat(16_384), '"'.repeat(16_384), '\u0001'.repeat(100_000)]);
  assert.deepEqual([odd.done.refused, odd.done.status], ['host_error', 500], JSON.stringify(odd));
});

// ---- Its errors

/** A key program that does this with each connection, once its whole question came. */
async function stand(t: TestContext, act: (socket: Socket, question: string) => void): Promise<{ path: string; asked: string[] }> {
  const path = join(folder(t), 's');
  const asked: string[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => {});
    let text = '';
    socket.setEncoding('latin1').on('data', (part: string) => {
      text += part;
      const [head, body] = [text.split('\r\n\r\n')[0]!, text.slice(text.indexOf('\r\n\r\n') + 4)];
      if (!text.includes('\r\n\r\n') || body.length < Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0)) return;
      asked.push(text);
      act(socket, text);
    });
  }).listen(path);
  await once(server, 'listening');
  t.after(() => void server.close());
  return { path, asked };
}
const answered = (body: string, status = 200, length = Buffer.byteLength(body)): string => `HTTP/1.1 ${status} OK\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`;

test('it is told apart whether a question did not get there or may have', { skip, timeout: 60_000 }, async (t) => {
  const data = folder(t);
  const tick = ['tick', HOST, LEASE, 0, 5000, null];
  const away = await client(t, data, join(data, 'nobody'));
  for (const question of [tick, ['who'], ['lost', 'a'.repeat(32)], ['reap', []], ['payouts']]) assert.deepEqual(await away(...question), { bad: 'NotSent' });
  // A socket that a program left behind.
  const left = createServer().listen(join(data, 'left'));
  await once(left, 'listening');
  const child = await client(t, data, join(data, 'left'));
  left.close();
  assert.deepEqual(await child(...tick), { bad: 'NotSent' });

  const send = { call: 'a'.repeat(32), method: 'POST', path: '/v1/x', headers: { a: 'b' }, body: '{}', ms: 30_000 };
  const good = JSON.stringify({ send });
  const next = (over: object): string => answered(JSON.stringify({ send: { ...send, ...over } }));
  const done = (it: object): string => answered(JSON.stringify({ done: it }));
  const result = { paidIntervals: 1, paidThrough: 2, duplicate: false };
  const says: [what: string, bytes: string | undefined, want: unknown][] = [
    ['good', answered(good), { send }],
    ['a result', done({ cost: '5000', result }), { done: { cost: 5000, result } }],
    ['a cost and no result', done({ cost: '5000', refused: 'host_error', status: 500 }), { done: { cost: 5000, refused: 'host_error', status: 500 } }],
    ['nothing', undefined, { bad: 'Unknown' }],
    ['a part of the head', 'HTTP/1.1 200 OK\r\nCont', { bad: 'Unknown' }],
    ['a part of the body', answered(good.slice(0, 40), 200, good.length), { bad: 'Unknown' }],
    ['no HTTP', 'hello\r\n\r\n', { bad: 'Unknown' }],
    ['too much', answered(`{"send":"${'x'.repeat(70_000)}"}`), { bad: 'Unknown' }],
    ['a head without end', `HTTP/1.1 200 OK\r\nA: ${'x'.repeat(200_000)}`, { bad: 'Unknown' }],
    ['no JSON', answered('{'), { bad: 'Unknown' }],
    ['a list', answered('[]'), { bad: 'Unknown' }],
    ['nothing in it', answered('{}'), { bad: 'Unknown' }],
    ['both', answered(JSON.stringify({ send, done: { cost: '1', result } })), { bad: 'Unknown' }],
    ['one member more', answered(JSON.stringify({ send, more: 1 })), { bad: 'Unknown' }],
    ['one more within', next({ more: 1 }), { bad: 'Unknown' }],
    ['another call', next({ call: '../x' }), { bad: 'Unknown' }],
    ['a path that is none', next({ path: 'https://b.example' }), { bad: 'Unknown' }],
    ['a header that ends its line', next({ headers: { a: 'b\r\nc: d' } }), { bad: 'Unknown' }],
    ['no time', next({ ms: 0 }), { bad: 'Unknown' }],
    ['a cost that is no amount', done({ cost: 5000, result }), { bad: 'Unknown' }],
    ['a cost of no digits', done({ cost: '', result }), { bad: 'Unknown' }],
    ['a cost below 0', done({ cost: '-1', result }), { bad: 'Unknown' }],
    ['a cost and no end', done({ cost: '5000' }), { bad: 'Unknown' }],
    ['both ends', done({ cost: '5000', result, refused: 'no_answer' }), { bad: 'Unknown' }],
    ['a word that nobody knows', done({ cost: '5000', refused: 'else' }), { bad: 'Unknown' }],
    ['internal', answered('{"error":"internal"}', 500), { bad: 'Unknown' }],
    ['an error that nobody knows', answered('{"error":"else"}', 409), { bad: 'Unknown' }],
    ['an error with a 200', answered('{"error":"busy"}'), { bad: 'Unknown' }],
    ['busy', answered('{"error":"busy"}', 409), { bad: 'busy' }],
    ['stopping', answered('{"error":"stopping"}', 503), { bad: 'stopping' }],
  ];
  let bytes: string | undefined;
  const program = await stand(t, (socket) => void (bytes === undefined ? socket.destroy() : socket.end(bytes, 'latin1')));
  const keys = await client(t, data, program.path);
  bytes = answered('{"last":0}');
  assert.equal(await keys('book'), 0);
  for (const [what, one, want] of says) {
    bytes = one;
    const before = program.asked.length;
    assert.deepEqual([what, await keys(...tick)], [what, want]);
    // Nothing is asked twice by itself.
    assert.equal(program.asked.length, before + 1, what);
  }
  for (const [question, body] of [[['who'], '{"payer":"a","claimAuthorizer":"b"}'], [['books'], '{"hosts":[{"hostId":"a"}]}'], [['optin', 'lease', LEASE], '{"code":"a\\nb"}'], [['reap', []], '{"a":1}'], [['sign', HOST, 'GET', '/', ''], '{"headers":[]}']] as const) {
    bytes = answered(body);
    assert.deepEqual(await keys(...question), { bad: 'Unknown' }, question[0]);
  }
  // It hangs.
  const silent = await client(t, data, (await stand(t, () => {})).path);
  const begun = Date.now();
  assert.deepEqual(await silent('who'), { bad: 'Unknown' });
  assert.ok(Date.now() - begun > 9_000 && Date.now() - begun < 13_000, String(Date.now() - begun));
});

test('after an answer that did not come, the same tick is asked for again and is paid once', { skip, timeout: 60_000 }, async (t) => {
  const d = await keysBeside(t);
  // Between the two: it carries each question, and drops the answers that it is told to.
  let drops = false;
  const between = await stand(t, (socket, question) => {
    const isDropped = drops;
    const there = connect(d.socket, () => there.write(question, 'latin1'));
    there.on('error', () => socket.destroy());
    if (isDropped) there.on('data', () => socket.destroy());
    else there.pipe(socket);
  });
  const keys = await client(t, d.data, between.path);
  assert.equal(await keys('book'), 0);
  let calls = 0;
  let next = await keys('tick', HOST, LEASE, 0, 5000, null);
  while (next.send) {
    const { call, headers, body } = next.send;
    const said = d.hostOf(HOST).answer(headers, body) as { status: number; required?: string; response?: string; body?: string };
    calls++;
    drops = Boolean(headers['payment-signature']);
    next = await keys('report', call, said.status, said.required ?? null, said.response ?? null, said.body ?? '');
    if (drops) {
      assert.deepEqual(next, { bad: 'Unknown' });
      drops = false;
      next = await keys('tick', HOST, LEASE, 0, 5000, null);
    }
  }
  assert.deepEqual(next.done, { cost: 5000, result: { paidIntervals: 1, paidThrough: 1_800_000_000_000, duplicate: false } });
  assert.equal(calls, 2);
  assert.equal((await keys('books'))[0].charged, 5000);
  // It dies while it works.
  await d.program.stop('SIGKILL');
  assert.deepEqual(await keys('who'), { bad: 'Unknown' }, 'the one between took the question');
  const direct = await client(t, folder(t), d.socket);
  assert.deepEqual(await direct('who'), { bad: 'NotSent' });
});

// ---- Its events

type What = Omit<KeyEvent, 'n' | 'at'> & Record<string, unknown>;
const lines = (events: What[], from = 1, at = Date.now()): string => events.map((e, i) => `${JSON.stringify({ n: from + i, at: at + i, ...e })}\n`).join('');
const EACH: What[] = [
  { kind: 'deposit_signed', host: HOST, channel: 'c', amount: '500000' },
  { kind: 'home_bound', home: '7'.repeat(32), address: A },
  { kind: 'payout_sent', address: A, amount: '100000', payout: 'one' },
  { kind: 'claimed_unbooked', host: HOST, channel: 'c', amount: '700000', upTo: '700000' },
  { kind: 'payout_held', address: B, reason: 'by hand' },
  { kind: 'payout_sent', address: A, amount: '50000', payout: 'two' },
  { kind: 'payout_released', address: B, reason: 'by hand' },
  { kind: 'claimed_unbooked', host: HOST, channel: 'c', amount: '1300000', upTo: '2000000' },
  { kind: 'home_bound', home: '7'.repeat(32) },
  { kind: 'deposit_lapsed', host: HOST, channel: 'c', amount: '500000' },
] as never;
/** What the TypeScript door does with each (src/door/main.ts). */
function bookedThere(dir: string): number {
  const ledger = new DoorLedger(join(dir, LEDGER_FILE));
  const referrals = new ReferralStore(join(dir, REFERRALS_FILE));
  const registry = new HostRegistry(join(dir, HOSTS_FILE));
  const to: KeyEvents = {
    depositSigned: (e) => ledger.depositSigned(e.hostId),
    depositLapsed: (e) => ledger.depositLapsed(e.hostId, Date.now()),
    claimedUnbooked: (e) => {
      ledger.hostClaimed(e.hostId, e.amount, e.at ?? Date.now(), e.event);
      if (registry.get(e.hostId) && ledger.hostLossToday(e.hostId, Date.now()) >= BigInt(LOSS)) registry.hide(e.hostId);
    },
    paid: (e) => referrals.markPaid(e.address, e.amount, e.payoutId),
    held: (e) => referrals.hold(e.address, e.reason),
    released: (e) => referrals.release(e.address),
    homeBound: (e) => referrals.setHome(e.homeId, e.address),
  };
  return bookLeftOver(dir, to);
}
/** What the records say of the money, read by the stores in TypeScript. */
function state(dir: string): unknown {
  const ledger = new DoorLedger(join(dir, LEDGER_FILE));
  const referrals = new ReferralStore(join(dir, REFERRALS_FILE));
  const strings = (_: string, v: unknown): unknown => (typeof v === 'bigint' ? String(v) : v);
  return JSON.parse(JSON.stringify({
    loss: ledger.hostLossToday(HOST, Date.now()), leases: ledger.all(), referrers: [...(referrals.all() as Iterable<unknown>)], hosts: new HostRegistry(join(dir, HOSTS_FILE)).all().map(({ hostId, state: is }) => [hostId, is]), at: eventsAt(dir),
  }, strings));
}
async function withRecords(t: TestContext, log: string): Promise<string> {
  const d = await doorSide();
  t.after(() => d.close());
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([{ leaseId: LEASE }]);
  d.writeReferrers({ [A]: { earned: 400_000n }, [B]: { earned: 5n } });
  writeFileSync(join(d.data, EVENTS_FILE), log);
  return d.data;
}

/** The number of the last whole line of the log. */
const lastIn = (dir: string): number => Number(/^\{"n":(\d+),/.exec(readFileSync(join(dir, EVENTS_FILE), 'utf8').split('\n').at(-2) ?? '')?.[1] ?? 0);
/** A key program that says up to where its log is on the disk, and nothing else. */
const saysLast = (t: TestContext, last: () => number): ReturnType<typeof stand> => stand(t, (socket) => void socket.end(answered(JSON.stringify({ last: last() }))));

test('each kind of event is booked as the TypeScript door does it, and once', { skip }, async (t) => {
  const dir = await withRecords(t, lines(EACH));
  const theirs = join(folder(t), 'data');
  cpSync(dir, theirs, { recursive: true });
  assert.equal(bookedThere(theirs), EACH.length);
  const keys = await client(t, dir, (await saysLast(t, () => lastIn(dir))).path);
  assert.equal(await keys('book'), EACH.length);
  assert.deepEqual(state(dir), state(theirs));
  const { hosts, loss } = state(dir) as { hosts: unknown; loss: string };
  assert.deepEqual([hosts, loss], [[[HOST, 'hidden']], '2000000'], 'its loss of the day was reached');
  assert.equal(await keys('book'), 0);
  // Those that come later, one of them not whole yet.
  const [first, second] = lines([EACH[2]!, { ...EACH[2]!, payout: 'three' }], EACH.length + 1).split('\n') as [string, string];
  appendFileSync(join(dir, EVENTS_FILE), `${first}\n${second.slice(0, 30)}`);
  assert.equal(await keys('book'), 1);
  assert.equal(await keys('book'), 0);
  appendFileSync(join(dir, EVENTS_FILE), `${second.slice(30)}\n`);
  assert.equal(await keys('book'), 1);
  assert.equal(eventsAt(dir), String(EACH.length + 2));
  assert.equal(bookedThere(dir), 0, 'the TypeScript door has nothing left');
});

// The TypeScript door leaves that number as it was while it books more.
test('it starts after key-events.at, and never after the number in referrals.json alone', { skip }, async (t) => {
  const dir = await withRecords(t, lines(EACH));
  const file = join(dir, REFERRALS_FILE);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), event: 1 }));
  writeFileSync(join(dir, EVENTS_AT_FILE), '3\n');
  const theirs = join(folder(t), 'data');
  cpSync(dir, theirs, { recursive: true });
  assert.equal(bookedThere(theirs), EACH.length - 3);
  assert.equal(await (await client(t, dir, (await saysLast(t, () => EACH.length)).path))('book'), EACH.length - 3);
  assert.deepEqual(state(dir), state(theirs));
});

test('a log that does not read stops the booking, with the words of the TypeScript door', { skip }, async (t) => {
  const two = lines(EACH.slice(0, 2));
  for (const [what, log, at] of [
    ['a gap', two + lines([EACH[2]!], 4), undefined], ['twice the same', two + lines([EACH[2]!], 2), undefined], ['no JSON', `${two}{\n`, undefined], ['an empty line', `${two}\n${lines([EACH[2]!], 3)}`, undefined],
    ['another kind', two + lines([{ kind: 'else' } as never], 3), undefined], ['no amount', two + lines([{ ...EACH[2]!, amount: 5 } as never], 3), undefined], ['the first', '{}\n', undefined], ['no number', two, 'x'], ['an empty number', two, ''],
  ] as const) {
    const dir = await withRecords(t, log);
    if (at !== undefined) writeFileSync(join(dir, EVENTS_AT_FILE), at);
    const before = state(dir);
    let word = '';
    assert.throws(() => bookedThere(dir), (e: Error) => Boolean((word = e.message)));
    assert.deepEqual([what, await (await client(t, dir, join(dir, 'nobody')))('book')], [what, { bad: word }]);
    assert.deepEqual(state(dir), before, `${what}: nothing is booked`);
  }
});

// rattle/README.md, "The key program". No payout is as large: 2^64 micro-USDC.
test('an amount over 64 bits stops the booking there, where the TypeScript door takes it', { skip }, async (t) => {
  const dir = await withRecords(t, lines([EACH[2]!, { ...EACH[5]!, amount: '18446744073709551616' }, EACH[4]!]));
  const theirs = join(folder(t), 'data');
  cpSync(dir, theirs, { recursive: true });
  assert.equal(bookedThere(theirs), 3);
  const keys = await client(t, dir, (await saysLast(t, () => 3)).path);
  assert.deepEqual(await keys('book'), { bad: 'key-events.jsonl does not read after event 1' });
  assert.equal(eventsAt(dir), undefined);
  // The largest that there is.
  writeFileSync(join(dir, EVENTS_FILE), lines([EACH[2]!, { ...EACH[5]!, amount: '18446744073709551615' }]));
  assert.equal(await (await client(t, dir, (await saysLast(t, () => 2)).path))('book'), 2);
});

/** Has the next sync in this process fail, as a full or a broken disk does. What was written stays. */
function failsOnce(run: () => void): void {
  const real = fs.fsyncSync;
  fs.fsyncSync = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  syncBuiltinESMExports();
  try {
    assert.throws(run, /EIO/);
  } finally {
    fs.fsyncSync = real;
    syncBuiltinESMExports();
  }
}

test('an event whose sync failed is not booked, and the next one, which has its number, is', { skip }, async (t) => {
  const dir = await withRecords(t, '');
  const log = new EventLog(dir, Date.now);
  const keys = await client(t, dir, (await saysLast(t, () => log.last)).path);
  const add = (at: number): void => log.add(EACH[at] as never);
  const hostState = (): string => new HostRegistry(join(dir, HOSTS_FILE)).get(HOST)!.state;
  const paid = (): string => (JSON.parse(readFileSync(join(dir, REFERRALS_FILE), 'utf8')) as { referrers: Record<string, { paid: string }> }).referrers[A]!.paid;
  // The first of all, whose log is new each time, and one that comes later.
  for (const [lost, n] of [[0, 1], [4, 2]] as const) {
    failsOnce(() => add(lost));
    assert.equal(lastIn(dir), n, 'its line is there');
    assert.equal(await keys('book'), 0, `event ${n}`);
    assert.equal(eventsAt(dir), n === 1 ? undefined : String(n - 1));
    add(n === 1 ? 2 : 5);
    assert.equal(await keys('book'), 1);
    assert.equal(eventsAt(dir), String(n));
  }
  assert.equal(paid(), '150000', 'both payouts, each once');
  // One that is kept beside one that is not yet: only the first is booked.
  add(3);
  failsOnce(() => add(7));
  assert.equal(await keys('book'), 1);
  assert.deepEqual([eventsAt(dir), hostState()], ['3', 'listed']);
  add(7);
  assert.equal(await keys('book'), 1);
  assert.deepEqual([eventsAt(dir), hostState()], ['4', 'hidden'], 'its loss of the day was reached');
  const { referrers } = state(dir) as { referrers: [string, { held?: string }][] };
  assert.equal(JSON.stringify(referrers).includes('by hand'), false, 'the hold that was lost is nowhere');
  // The TypeScript door has nothing left.
  assert.equal(bookedThere(dir), 0);
  // What comes after the number is not looked at, whatever it is.
  add(5);
  appendFileSync(join(dir, EVENTS_FILE), '{\n');
  assert.equal(await keys('book'), 1);

  // The log itself was lost, and its numbers go on: the first line of the new one is not kept either.
  const other = await withRecords(t, '');
  writeFileSync(join(other, EVENTS_AT_FILE), '5');
  const next = new EventLog(other, Date.now);
  const there = await client(t, other, (await saysLast(t, () => next.last)).path);
  failsOnce(() => next.add(EACH[0] as never));
  assert.equal(lastIn(other), 6);
  assert.equal(await there('book'), 0);
  assert.equal(eventsAt(other), '5');
  next.add(EACH[2] as never);
  assert.equal(await there('book'), 1);
  assert.equal(eventsAt(other), '6');
});

test('until the events that were left are booked, nothing that pays is asked for, and a signature only for a read of a host', { skip, timeout: 60_000 }, async (t) => {
  const dir = await withRecords(t, lines(EACH.slice(0, 3)));
  let answer: string | undefined;
  const program = await stand(t, (socket, question) => void (answer !== undefined && question.startsWith('GET /v1/events ') ? socket.end(answer) : question.startsWith('GET ') ? socket.end(answered(`{"payer":"${A}","claimAuthorizer":"${B}"}`)) : socket.end(answered('{}'))));
  const keys = await client(t, dir, program.path);
  const paying = [['tick', HOST, LEASE, 0, 5000, null], ['lost', 'a'.repeat(32)], ['report', 'a'.repeat(32), 200, null, null, ''], ['sign', HOST, 'POST', '/', ''], ['reap', [HOST]], ['payouts'], ['sweep'], ['receipt', {}], ['coinbase', 'settle'], ['optin', 'lease', LEASE]];
  const none = async (what: string): Promise<void> => {
    for (const question of paying) assert.deepEqual([what, question[0], await keys(...question)], [what, question[0], { bad: 'NotSent' }]);
    assert.equal(program.asked.filter((it) => it.startsWith('POST ')).length, 0);
    assert.equal(eventsAt(dir), undefined, what);
  };
  await none('at first');
  assert.deepEqual(await keys('who'), { payer: A, claimAuthorizer: B }, 'a read may go');
  // This one answers it with nothing that reads.
  assert.deepEqual([await keys('sign', HOST, 'GET', '/', ''), program.asked.splice(program.asked.findIndex((it) => it.startsWith('POST ')), 1).map((it) => it.slice(0, 13))], [{ bad: 'Unknown' }, ['POST /v1/sign']]);
  for (const [what, says] of [
    ['its answer makes no sense', answered('{}')], ['it can\'t read the records', answered('{"error":"facts_unreadable"}', 503)], ['it is cut short', answered('{"last":3}', 200, 99)],
    ['it says more than the log has', answered('{"last":4}')],
  ] as const) {
    answer = says;
    const got = (await keys('book')) as { bad?: string };
    assert.equal(typeof got.bad, 'string', what);
    if (what === 'it says more than the log has') break;
    await none(what);
  }
  // The three that are there are booked by now, and still it does not pay.
  assert.deepEqual([eventsAt(dir), await keys('payouts')], ['3', { bad: 'NotSent' }]);
  answer = answered('{"last":3}');
  assert.equal(await keys('book'), 0);
  assert.equal(await keys('payouts'), null);
  // A number that was asked for before another thread booked more is no fault, and books nothing.
  appendFileSync(join(dir, EVENTS_FILE), lines([EACH[4]!], 4));
  answer = answered('{"last":2}');
  assert.equal(await keys('book'), 0);
  assert.equal(eventsAt(dir), '3');
  answer = answered('{"last":4}');
  assert.equal(await keys('book'), 1);
  // With nothing new the key program is not asked.
  const questions = program.asked.length;
  assert.equal(await keys('book'), 0);
  assert.equal(program.asked.length, questions);
  // Booked by nobody knows whom, and the key program will use that number again.
  const other = await withRecords(t, lines(EACH.slice(0, 3)));
  writeFileSync(join(other, EVENTS_AT_FILE), '3');
  const less = await client(t, other, (await saysLast(t, () => 2)).path);
  assert.deepEqual(await less('book'), { bad: 'key-events.at has event 3, and the key program only 2' });
  assert.deepEqual(await less('payouts'), { bad: 'NotSent' });
});

test('threads that book at the same time book each event once, whichever of them asked first', { skip, timeout: 120_000 }, async (t) => {
  const threads = 8;
  for (let round = 0; round < 5; round++) {
    const dir = await withRecords(t, lines(EACH));
    const theirs = join(folder(t), 'data');
    cpSync(dir, theirs, { recursive: true });
    assert.equal(bookedThere(theirs), EACH.length);
    // Nobody is told anything before all of them have asked, and some of them how far it was a while ago.
    const waiting: Socket[] = [];
    const program = await stand(t, (socket) => {
      if (waiting.push(socket) < threads) return;
      for (const [n, one] of waiting.splice(0).entries()) one.end(answered(JSON.stringify({ last: (n + round) % 3 ? EACH.length : 3 + n })));
    });
    const keys = await client(t, dir, program.path);
    const got = (await keys('bookAtOnce', threads)) as unknown[];
    assert.equal(program.asked.length, threads);
    assert.ok(got.length === threads && got.every((it) => typeof it === 'number'), JSON.stringify(got));
    assert.equal((got as number[]).reduce((sum, n) => sum + n, 0), EACH.length, JSON.stringify(got));
    assert.deepEqual(state(dir), state(theirs));
    assert.equal(eventsAt(dir), String(EACH.length));
  }
});

test('killed before and after key-events.at is written, wherever it is, each event counts once', { skip: noStrace, timeout: 180_000 }, async (t) => {
  const log = lines(EACH);
  const clean = await withRecords(t, log);
  const { path } = await saysLast(t, () => EACH.length);
  assert.equal(await (await client(t, clean, path))('book'), EACH.length);
  const want = state(clean) as { leases: { createdAt: number; lossReversedAt?: number }[] };
  const bare = (it: unknown): string => JSON.stringify(it, (key, v: unknown) => (['createdAt', 'lossReversedAt', 'owedSince'].includes(key) ? undefined : v));
  let kills = 0;
  // Before the nth rename, which puts a file in its place, and before the nth sync, until there is none.
  for (const call of ['rename,renameat,renameat2', 'fsync']) {
    for (let n = 1; ; n++) {
      const dir = await withRecords(t, log);
      const asker = new Asker(60_000, ['strace', '-f', '-o', '/dev/null', '-e', `trace=${call}`, '-e', `inject=${call}:error=EIO:signal=SIGKILL:when=${n}`]);
      t.after(() => asker.stop());
      const opened = await asker.ask('k', [dir, path, LOSS]).catch(() => 'killed');
      const got = opened === 'killed' ? 'killed' : await asker.ask('K', ['book']).catch(() => 'killed');
      asker.stop();
      if (got === EACH.length) break;
      assert.equal(got, 'killed', `${call} ${n}`);
      kills++;
      // Every other time the TypeScript door is the next one.
      if (n % 2) bookedThere(dir);
      else assert.equal(typeof (await (await client(t, dir, path))('book')), 'number');
      assert.equal(bare(state(dir)), bare(want), `${call} ${n}`);
    }
  }
  t.diagnostic(`${kills} kills`);
  assert.ok(kills >= 3 * EACH.length, String(kills));
});

// ---- The whole door beside it

test('a door books what was left for it before it listens, and what comes while it runs', { skip, timeout: 60_000 }, async (t) => {
  const dir = await withRecords(t, lines(EACH.slice(0, 3)));
  const site = folder(t);
  writeFileSync(join(site, 'index.html'), 'a');
  const { path } = await saysLast(t, () => lastIn(dir));
  const door = begin(DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1'], { ...least(await freePort(), dir), CHARTER_KEYS_SOCKET: path });
  stopFirst(t, async () => void (await door.stop('SIGKILL')));
  await saysIt(door, 'charter-door listening on ');
  assert.match(door.said(), /^charter-door: 3 events of the key program booked\n/);
  appendFileSync(join(dir, EVENTS_FILE), lines(EACH.slice(3), 4));
  for (let i = 0; i < 100 && eventsAt(dir) !== String(EACH.length); i++) await sleep(100);
  assert.equal(eventsAt(dir), String(EACH.length));
  // A gap is told once, and the door serves on.
  appendFileSync(join(dir, EVENTS_FILE), lines([EACH[2]!], 20));
  await sleep(11_000);
  assert.equal(door.said().split('key-events.jsonl does not read after event 10').length, 2, door.said());
  assert.equal(await door.stop(), 0);
});

test('a door that starts without the key program, or beside one that hangs, serves, books nothing, and books all once that one is there', { skip, timeout: 120_000 }, async (t) => {
  const d = await doorSide();
  t.after(() => d.close());
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([{ leaseId: LEASE }]);
  d.writeReferrers({ [A]: { earned: 400_000n }, [B]: { earned: 5n } });
  writeFileSync(join(d.data, EVENTS_FILE), lines(EACH));
  const site = folder(t);
  writeFileSync(join(site, 'index.html'), 'a');
  const start = async (dataDir: string, socket: string): Promise<{ door: Process; at: string; ms: number }> => {
    const port = await freePort();
    const begun = Date.now();
    const door = begin(DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1'], { ...least(port, dataDir), CHARTER_KEYS_SOCKET: socket });
    stopFirst(t, async () => void (await door.stop('SIGKILL')));
    await saysIt(door, 'charter-door listening on ');
    return { door, at: `127.0.0.1:${port}`, ms: Date.now() - begun };
  };
  const { door, at } = await start(d.data, d.socket);
  assert.deepEqual([(await fetch(`http://${at}/v1/door`)).status, await (await fetch(`http://${at}/v1/door`)).json()], [503, { error: 'retry_later' }], 'nobody has said yet who pays');
  // The timer has looked at least once.
  await sleep(6_000);
  assert.equal(eventsAt(d.data), undefined, 'nothing is booked');
  assert.equal((await visit(at, { method: 'GET', target: '/' })).status, 200);
  assert.equal(door.said().split('The door pays nothing').length, 2, `told once: ${door.said()}`);
  const keys = begin(process.execPath, ['--import', 'tsx', MAIN, 'keys'], { PATH: process.env.PATH, ...d.env });
  stopFirst(t, async () => void (await keys.stop('SIGKILL')));
  await saysIt(keys, 'charter-keys listening on ');
  for (let i = 0; i < 100 && eventsAt(d.data) !== String(EACH.length); i++) await sleep(100);
  assert.equal(eventsAt(d.data), String(EACH.length));
  // Who pays is known from then on, also while the program is away. The TypeScript door has the key itself, so it always knows.
  const doorNow = async (): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`http://${at}/v1/door`);
    return { status: res.status, body: await res.json() };
  };
  for (let i = 0; i < 100 && (await doorNow()).status !== 200; i++) await sleep(100);
  const { status, body } = await doorNow();
  assert.deepEqual([status, (body as { payTo: string }).payTo], [200, PAYER]);
  await keys.stop();
  await sleep(6_000);
  assert.deepEqual(await doorNow(), { status, body });
  assert.equal(await door.stop(), 0);

  const other = await withRecords(t, lines(EACH));
  const hung = await start(other, (await stand(t, () => {})).path);
  assert.ok(hung.ms < 5_000, `it listened after ${hung.ms} ms`);
  assert.equal((await visit(hung.at, { method: 'GET', target: '/' })).status, 200);
  assert.equal(eventsAt(other), undefined);
  assert.equal(await hung.door.stop(), 0);
});

test('TypeScript, Rattle and TypeScript again, with payouts in between: each counts once, and every record is there', { skip: noStrace, timeout: 180_000 }, async (t) => {
  const d = await doorSide();
  t.after(() => d.close());
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([{ leaseId: LEASE }]);
  d.writeReferrers({ [A]: { earned: 200_000n } });
  const site = folder(t);
  writeFileSync(join(site, 'index.html'), 'a');
  const token = join(folder(t), 'token');
  writeFileSync(token, 'a-word');
  const port = await freePort();
  const env = { ...d.env, CHARTER_DOOR_PORT: String(port), CHARTER_FUND_TOKEN_FILE: token, CHARTER_FUND_ADDRESS: `0x${'f1'.repeat(20)}`, CHARTER_REFERRAL_HOSTS: HOST };
  const run = async (word: string, program: string, args: string[], more: Record<string, string | undefined> = {}): Promise<Process> => {
    const it = begin(program, args, { ...env, ...more });
    stopFirst(t, async () => void (await it.stop('SIGKILL')));
    if (word) await saysIt(it, word);
    return it;
  };
  const path = { PATH: process.env.PATH };
  const typescript = (): Promise<Process> => run('charter-door listening on ', process.execPath, ['--import', 'tsx', MAIN], path);
  const keyProgram = (): Promise<Process> => run('charter-keys listening on ', process.execPath, ['--import', 'tsx', MAIN, 'keys'], path);
  const file = join(d.data, REFERRALS_FILE);
  type Stored = { referrers: Record<string, { earned: string; paid: string }> };
  const stored = (): Stored => JSON.parse(readFileSync(file, 'utf8')) as Stored;
  const paid = (address: string): number => Number(stored().referrers[address]?.paid ?? 0);
  const sentTo = (address: string): number[] => d.base.transfers.filter((it) => it.to === address).map((it) => Number(it.amount));
  /** As hours that renters paid for, while no door runs. */
  const earn = (address: string, amount: number): void => {
    const all = stored();
    const it = (all.referrers[address] ??= { earned: '0', paid: '0', hours: 1 } as never);
    it.earned = String(Number(it.earned) + amount);
    writeFileSync(file, JSON.stringify(all));
  };
  const until = async (is: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 300 && !is(); i++) await sleep(100);
    assert.ok(is(), `${what}: ${JSON.stringify(stored())} ${sentTo(A).join()} ${sentTo(B).join()}`);
  };

  // It pays at its start.
  let door = await typescript();
  await until(() => paid(A) === 200_000, 'the first');
  await door.stop();

  earn(A, 300_000);
  earn(B, 150_000);
  let keys = await keyProgram();
  const events = join(d.data, EVENTS_AT_FILE);
  // Killed once the payout is booked, right before its number is in its place.
  const killed = await run('charter-door listening on ', 'strace', ['-f', '-o', '/dev/null', '-e', 'trace=rename,renameat,renameat2', '-P', `${events}.tmp`, '-P', events, '-e', 'inject=rename,renameat,renameat2:error=EIO:signal=SIGKILL:when=2', DOOR_PROGRAM, 'door', site, await texts(), '1,1,1,1'], path);
  assert.deepEqual((await ask(d.socket, 'POST', '/v1/payouts', {})).body, {});
  await killed.ended;
  assert.ok(paid(A) + paid(B) > 200_000, 'booked');
  const numberThen = Number(eventsAt(d.data) ?? 0);
  assert.ok(readFileSync(join(d.data, EVENTS_FILE), 'utf8').split('\n').length - 1 > numberThen, 'and its number is not there');
  await until(() => sentTo(A).length === 2 && sentTo(B).length === 1, 'both sent');
  door = await run('charter-door listening on ', DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1']);
  await until(() => paid(A) === 500_000 && paid(B) === 150_000, 'both booked');
  // Killed too, so that what comes next is left for the other door.
  await door.stop('SIGKILL');
  earn(A, 120_000);
  assert.deepEqual((await ask(d.socket, 'POST', '/v1/payouts', {})).body, {});
  await until(() => sentTo(A).length === 3, 'the third of the same address');
  await keys.stop();
  assert.equal(paid(A), 500_000, 'nobody has booked it yet');

  door = await typescript();
  assert.match(door.said(), /charter-door: \d+ events of the key program booked/);
  await until(() => paid(A) === 620_000, 'the third is booked');
  await sleep(1_000);
  await door.stop();
  // Another turn each finds nothing to do.
  keys = await keyProgram();
  door = await run('charter-door listening on ', DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1']);
  assert.doesNotMatch(door.said(), /events of the key program booked/);
  assert.equal(await door.stop(), 0);
  await keys.stop();

  assert.deepEqual([sentTo(A), sentTo(B)], [[200_000, 300_000, 120_000], [150_000]]);
  assert.deepEqual([paid(A), paid(B)], [620_000, 150_000]);
  assert.ok(readFileSync(join(d.data, PAYOUTS_FILE), 'utf8').length > 0);
  assert.equal(new DoorLedger(join(d.data, LEDGER_FILE)).all().length, 1);
  assert.equal(new HostRegistry(join(d.data, HOSTS_FILE)).all().length, 1);
});
