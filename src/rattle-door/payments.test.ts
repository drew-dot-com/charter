import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { SettleError, VerifyError } from '@x402/core/types';
import type { Request } from 'express';
import type { Hex } from 'viem';
import { doorSide } from '../door/keys/test-door.js';
import { DoorLedger, LEDGER_FILE } from '../door/ledger.js';
import { coreRunsHere } from '../door/test-core.js';
import { isPayerFault, paymentIdOf } from '../x402/seller.js';
import { headerOf, idOf } from '../rattle-host/payments.js';
import { Asker, askDoor, askJson } from './ask.js';
import { NETWORK, NOW, PAY_TO, WRONG, channelOf, configOf, exactOf, offerOf, requiredOf, type Compared, type Paid } from './paying.js';
import { folder, stopFirst, texts } from './programs.js';
import { RENTER } from './town.js';
import { begin, saysIt } from './whole.js';

/** A renter's payment in the Rattle door: how it is read (exact.rt, payments.rt, base/x402/payment.rt), that it is taken once (used.rt), and what a facilitator says of it. */

const skip = coreRunsHere();
const MANY = 100_000;
const MAIN = fileURLToPath(new URL('../door/main.ts', import.meta.url));
const nonceOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

// ---- How it is read

test('100,000 payments, half of them wrong in a known way: read, refused and passed on as the other door does', { skip }, async (t) => {
  const program = fileURLToPath(new URL('./paying.ts', import.meta.url));
  const at = await texts();
  const parts = await Promise.all([1, 2, 3, 4].map((seed) => new Promise<Compared>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', program, String(seed), String(MANY / 4), at], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    child.stdout.on('data', (part: Buffer) => { text += part.toString(); });
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(text) as Compared) : reject(new Error(`a part ended with ${status}`))));
  })));
  assert.deepEqual(parts.flatMap((p) => p.faults), []);
  const counts: Record<string, number> = {};
  for (const p of parts) for (const [k, n] of Object.entries(p.counts)) counts[k] = (counts[k] ?? 0) + n;
  t.diagnostic(JSON.stringify(counts));
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), MANY);
  for (const wrong of Object.keys(WRONG)) assert.ok(counts[wrong]! > 500, wrong);
  for (const kind of ['exact', 'voucher', 'deposit']) assert.ok(counts[kind]! > 10_000, kind);
  assert.ok(parts.reduce((n, p) => n + p.taken, 0) > MANY / 2);
});

/** What is made of requests with these headers, for a tick of 5000. */
async function read(requests: [string, string][][], required?: { url: string }): Promise<any[]> {
  const it = required ?? (await requiredOf(5000n)).tick;
  return await askJson('P', [offerOf(await texts(), 'tick', 5000n, it.url), NOW, requests]) as any[];
}

test('PAYMENT-SIGNATURE or X-PAYMENT alone is as today; both, or one of them twice, is a 400', { skip }, async () => {
  const { tick } = await requiredOf(5000n);
  const [one, two] = [headerOf(await exactOf(tick, nonceOf(1))), headerOf(await exactOf(tick, nonceOf(2)))];
  const voucher = headerOf(await channelOf(tick, 5000n, undefined, configOf(1)));
  const got = await read([
    [], [['PAYMENT-SIGNATURE', one]], [['payment-signature', voucher]], [['X-PAYMENT', one]], [['x-Payment', voucher]],
    [['PAYMENT-SIGNATURE', one], ['X-PAYMENT', one]], [['X-PAYMENT', two], ['PAYMENT-SIGNATURE', one]], [['PAYMENT-SIGNATURE', one], ['X-PAYMENT', '']], [['PAYMENT-SIGNATURE', ''], ['X-PAYMENT', one]],
    [['PAYMENT-SIGNATURE', one], ['payment-signature', one]], [['PAYMENT-SIGNATURE', one], ['PAYMENT-SIGNATURE', two]], [['X-PAYMENT', one], ['X-PAYMENT', two]],
    [['PAYMENT-SIGNATURE', `${one}, ${two}`]], [['PAYMENT-SIGNATURE', '']], [['X-PAYMENT', '']],
    [['X-PAYMENT', headerOf(await exactOf(tick, nonceOf(1), { validBefore: String(NOW / 1000 + 109) }))]],
  ], tick);
  assert.deepEqual(got.map((it) => it.filter((x: unknown) => typeof x === 'string').join(' ')), [
    'missing', 'exact', 'channel', 'x-payment exact', 'x-payment channel',
    ...Array.from({ length: 10 }, () => 'bad_payment'), 'authorization_window',
  ]);
  // The other door, where node joins one that came twice with a comma, or keeps it as a list.
  const theirs = (headers: Record<string, unknown>): unknown => { const it = paymentIdOf({ headers } as Request); return typeof it === 'string' ? it : it.kind; };
  assert.deepEqual([{}, { 'payment-signature': one }, { 'x-payment': one }, { 'payment-signature': one, 'x-payment': one }, { 'payment-signature': one, 'x-payment': '' }, { 'payment-signature': `${one}, ${one}` }, { 'x-payment': `${one}, ${two}` }].map(theirs),
    ['none', 'exact', 'exact', 'bad', 'bad', 'bad', 'bad']);
});

/** Payments that the other door reads, and that get a 400 here. rattle/README.md has the same list. */
const DIFFERENT: Record<string, (sent: Paid) => string | void> = {
  'a value that is a number': (s) => { s.payload.authorization.value = 5000; },
  'a value with a zero before it': (s) => { s.payload.authorization.value = '05000'; },
  'a value with a space': (s) => { s.payload.authorization.value = ' 5000'; },
  'a value over 64 bits': (s) => { s.payload.authorization.value = String(2n ** 64n); },
  'no value': (s) => { delete s.payload.authorization.value; },
  'a window with a zero before it': (s) => { s.payload.authorization.validAfter = '01'; },
  'version 1': (s) => { s.x402Version = 1; },
  'base64 with no padding': (s) => { s.resource = ''; let h = headerOf(s); while (!h.endsWith('=')) { s.resource += 'a'; h = headerOf(s); } return h.replaceAll('=', ''); },
  'bytes that are not UTF-8': (s) => { s.resource = '~'; const bytes = Buffer.from(JSON.stringify(s)); bytes[bytes.indexOf('~')] = 0xff; return bytes.toString('base64'); },
  'a member twice': (s) => Buffer.from(JSON.stringify(s).replace('"x402Version":2', '"x402Version":1,"x402Version":2')).toString('base64'),
};

test('what only the Rattle door calls no payment', { skip }, async () => {
  const { tick } = await requiredOf(5000n);
  for (const [what, change] of Object.entries(DIFFERENT)) {
    const sent = await exactOf(tick, nonceOf(3));
    const header = change(sent) ?? headerOf(sent);
    assert.equal(typeof paymentIdOf({ headers: { 'payment-signature': header } } as unknown as Request), 'object', what);
    assert.deepEqual(await read([[['PAYMENT-SIGNATURE', header]]], tick), [['bad_payment']], what);
  }
  const channel = await channelOf(tick, 5000n, undefined, configOf(1));
  delete channel.payload.channelConfig.salt;
  assert.equal(typeof paymentIdOf({ headers: { 'payment-signature': headerOf(channel) } } as unknown as Request), 'object');
  assert.deepEqual(await read([[['PAYMENT-SIGNATURE', headerOf(channel)]]], tick), [['bad_payment']], 'a channel with no salt');
});

// ---- That it is taken once

const keyOf = (from: string, nonce: string): string => createHash('sha256').update(`${from.toLowerCase()}:${nonce.toLowerCase()}`).digest('hex');

test('a payment is known by what it says, however it is written, and by the key of the other door', { skip }, async (t) => {
  const { tick } = await requiredOf(5000n);
  const sent = await exactOf(tick, `0x${'aB'.repeat(32)}`);
  const other = structuredClone(sent);
  other.payload = { more: 1, authorization: Object.fromEntries(Object.entries(sent.payload.authorization).reverse()), signature: '0x' };
  other.payload.authorization.from = RENTER.address.toLowerCase();
  other.payload.authorization.nonce = `0x${'ab'.repeat(32)}`;
  const got = await read([[['PAYMENT-SIGNATURE', headerOf(sent)]], [['PAYMENT-SIGNATURE', headerOf(other)]]], tick);
  const key = keyOf(RENTER.address, `0x${'ab'.repeat(32)}`);
  assert.deepEqual(got.map((it) => it[1][4]), [key, key]);
  // The other door writes it, and this one knows it, and the other way round.
  const dir = folder(t);
  const id = paymentIdOf({ headers: { 'payment-signature': headerOf(sent) } } as unknown as Request);
  assert.ok(typeof id === 'object' && id.kind === 'exact');
  new DoorLedger(join(dir, LEDGER_FILE)).addPayment(keyOf(id.from, id.nonce));
  const door = new Asker();
  t.after(() => door.stop());
  await door.ask('b', [dir, 100_000, NOW]);
  const second = keyOf(RENTER.address, nonceOf(7));
  assert.deepEqual(await door.ask('u', [['hold', key], ['hold', second], ['keep', second]]), [false, true, true]);
  assert.equal(new DoorLedger(join(dir, LEDGER_FILE)).hasPayment(second), true);
});

test('one that a request has is nobody else\'s; it comes back if it was not kept, and is used for good if it was, over a restart too', { skip }, async (t) => {
  const dir = folder(t);
  const [a, b] = [keyOf(RENTER.address, nonceOf(1)), keyOf(RENTER.address, nonceOf(2))];
  const open = async (): Promise<Asker> => {
    const door = new Asker();
    t.after(() => door.stop());
    await door.ask('b', [dir, 100_000, NOW]);
    return door;
  };
  let door = await open();
  assert.deepEqual(await door.ask('u', [
    ['hold', a], ['hold', a], ['hold', b], ['hold', a], ['drop', a], ['hold', a], ['hold', b], ['keep', a], ['hold', a], ['drop', a], ['hold', a], ['drop', b], ['hold', b],
  ]), [true, false, true, false, null, true, false, true, false, null, false, null, true]);
  // Of 64 at once one gets it, and of one that was kept nobody does.
  for (let i = 0; i < 50; i++) assert.deepEqual(await door.ask('u', [['race', keyOf(RENTER.address, nonceOf(100 + i)), 64], ['race', a, 64]]), [1, 0]);
  door.stop();
  door = await open();
  assert.deepEqual(await door.ask('u', [['hold', a], ['hold', b]]), [false, true]);
});

test('the last 100,000 are known, and one more puts out the oldest, as in the other door', { skip }, async (t) => {
  const dir = folder(t);
  const first = createHash('sha256').update('first').digest('hex');
  const theirs = new DoorLedger(join(dir, LEDGER_FILE));
  theirs.addPayment(first);
  const at = join(dir, `${LEDGER_FILE}.payments`);
  const keys = Array.from({ length: MANY }, (_, i) => createHash('sha256').update(`k${i}`).digest('hex'));
  assert.equal(readFileSync(at, 'utf8'), `${first}\n`, 'how it is written');
  writeFileSync(at, keys.map((it) => `${it}\n`).join(''));
  const door = new Asker();
  t.after(() => door.stop());
  await door.ask('b', [dir, MANY, NOW]);
  const more = createHash('sha256').update('more').digest('hex');
  assert.deepEqual(await door.ask('u', [['hold', keys[0]], ['hold', keys[1]], ['hold', keys.at(-1)], ['hold', more], ['keep', more], ['drop', more], ['hold', more], ['hold', keys[0]], ['hold', keys[1]]]),
    [false, false, false, true, true, null, false, true, false]);
});

// ---- What a facilitator says

type Said = { status?: number; body: unknown } | 'leave' | 'hang' | 'elsewhere';
interface StandIn { port: number; asked: { path: string; authorization?: string; body: any }[]; say: (path: string, n: number) => Said | Promise<Said> }

/** A facilitator where the way out has it: its Caddy marks each answer that came from there. */
async function standIn(t: TestContext): Promise<StandIn> {
  const it: StandIn = { port: 0, asked: [], say: () => ({ body: {} }) };
  const server = createServer((req, res: ServerResponse) => void (async () => {
    let text = '';
    for await (const part of req) text += String(part);
    it.asked.push({ path: req.url!, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body: JSON.parse(text) });
    const said = await it.say(req.url!, it.asked.length);
    if (said === 'hang') return;
    if (said === 'leave') return void req.socket.destroy();
    if (said === 'elsewhere') return void res.writeHead(302, { 'x-charter-answered': '1', location: 'http://127.0.0.1:1/' }).end();
    res.writeHead(said.status ?? 200, { 'content-type': 'application/json', 'x-charter-answered': '1' }).end(typeof said.body === 'string' ? said.body : JSON.stringify(said.body));
  })().catch(() => res.destroy())).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  it.port = (server.address() as AddressInfo).port;
  return it;
}

interface Side { payai: StandIn; coinbase: StandIn; ask: (what: 'verify' | 'settle', header: string) => Promise<any[]>; required: Awaited<ReturnType<typeof requiredOf>>['tick']; stopKeys: () => Promise<unknown>; loseKey: () => Promise<void> }

/** The door with both facilitators, and its key program, with a key for Coinbase or none. */
async function side(t: TestContext, hasPass: boolean): Promise<Side> {
  const [payai, coinbase, required, d, at] = await Promise.all([standIn(t), standIn(t), requiredOf(5000n).then((it) => it.tick), doorSide(), texts()]);
  t.after(() => d.close());
  d.writeHosts([]);
  d.writeLeases([]);
  const more: Record<string, string> = {};
  if (hasPass) {
    const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    more.CHARTER_CDP_KEY_FILE = join(folder(t), 'coinbase.json');
    writeFileSync(more.CHARTER_CDP_KEY_FILE, JSON.stringify({ id: 'made-up', privateKey: Buffer.concat([Buffer.from(key.d!, 'base64url'), Buffer.from(key.x!, 'base64url')]).toString('base64') }), { mode: 0o400 });
  }
  const start = async (settings: Record<string, string>) => {
    const it = begin(process.execPath, ['--import', 'tsx', MAIN, 'keys'], { PATH: process.env.PATH, ...d.env, ...settings });
    stopFirst(t, async () => void (await it.stop('SIGKILL')));
    await saysIt(it, 'charter-keys listening on ');
    return it;
  };
  let keys = await start(more);
  const asker = new Asker(120_000, [], [`1,${payai.port},${coinbase.port},1`, '']);
  t.after(() => asker.stop());
  assert.equal(await asker.ask('k', [d.data, d.socket, 2_000_000]), null);
  // There is no pass before this, as at a start.
  assert.equal(await asker.ask('K', ['book']), 0);
  const offer = offerOf(at, 'tick', 5000n, required.url);
  // Who said yes to the last payment settles the next one, as in a request.
  let who = hasPass ? 'Coinbase' : 'PayAI';
  return { payai, coinbase, required, ask: async (what, header) => {
    const said = await asker.ask('v', [what, offer, header, NOW, who]) as any[];
    if (what === 'verify' && said[0] === 'yes' && typeof said[1] === 'string') who = said.pop() as string;
    return said;
  }, stopKeys: () => keys.stop('SIGKILL'),
    // It comes back without its key for Coinbase.
    loseKey: async () => {
      await keys.stop('SIGKILL');
      keys = await start({});
    } };
}

const TX = `0x${'7'.repeat(64)}`;
const payer = RENTER.address;

test('what a facilitator says with a yes is read, and a yes for another payer or network is a no', { skip }, async (t) => {
  const it = await side(t, false);
  const sent = await exactOf(it.required, nonceOf(1));
  const header = headerOf(sent);
  const say = (body: unknown, status = 200): void => { it.payai.say = () => ({ body, status }); };
  say({ isValid: true, payer });
  assert.deepEqual(await it.ask('verify', header), ['yes']);
  // What was sent: the payment as it came, and what the 402 asks for.
  assert.deepEqual(it.payai.asked[0], { path: '/verify', body: { x402Version: 2, paymentPayload: sent, paymentRequirements: it.required.accepts.find((x) => x.scheme === 'exact') } });
  for (const [body, status, expected] of [
    [{ isValid: true }, 200, ['yes']],
    [{ isValid: true, payer: payer.toLowerCase() }, 200, ['yes']],
    [{ isValid: true, payer: PAY_TO }, 200, ['Failed', 'its yes is for another payer', false]],
    [{ isValid: true, payer: 5 }, 200, ['Failed', 'its answer is not in form', false]],
    [{ isValid: 'true', payer }, 200, ['Failed', 'it said neither yes nor no', false]],
    [{ payer }, 200, ['Failed', 'it said neither yes nor no', false]],
    ['yes', 200, ['Failed', 'its answer is not JSON', false]],
    [{ isValid: true, payer }, 500, ['No', 'invalid_payment', false]],
    [{ isValid: false, invalidReason: 'invalid_exact_evm_signature', payer }, 400, ['No', 'invalid_exact_evm_signature', true]],
    [{ error: 'down' }, 503, ['Failed', 'its answer is an error', false]],
    [{ isValid: false, invalidReason: 'a text\r\nX-Other: 1' }, 200, ['No', 'invalid_payment', false]],
  ] as const) {
    say(body, status);
    assert.deepEqual(await it.ask('verify', header), expected, JSON.stringify(body));
  }
  for (const [body, status, expected] of [
    [{ success: true, transaction: TX, network: NETWORK, payer }, 200, ['yes', TX]],
    [{ success: true, transaction: TX, network: NETWORK }, 200, ['yes', TX]],
    [{ success: true, transaction: TX, network: 'eip155:84532', payer }, 200, ['Failed', 'its yes is for another network', false]],
    [{ success: true, transaction: TX, payer }, 200, ['Failed', 'its answer is not in form', false]],
    [{ success: true, transaction: TX, network: NETWORK, payer: PAY_TO }, 200, ['Failed', 'its yes is for another payer', false]],
    [{ success: true, network: NETWORK, payer }, 200, ['Failed', 'its answer is not in form', false]],
    [{ success: false, errorReason: 'invalid_exact_evm_insufficient_balance', transaction: '', network: NETWORK }, 200, ['No', 'invalid_exact_evm_insufficient_balance', true]],
    [{ success: false, errorReason: 'nonce too low', transaction: '', network: NETWORK }, 200, ['No', 'invalid_payment', false]],
    [{ success: true, transaction: TX, network: NETWORK, payer }, 500, ['No', 'invalid_payment', false]],
  ] as const) {
    say(body, status);
    const before = it.payai.asked.length;
    assert.deepEqual(await it.ask('settle', header), expected, JSON.stringify(body));
    assert.equal(it.payai.asked.length, before + 1, 'it is asked once');
  }
  assert.deepEqual(it.coinbase.asked, []);
});

/** What the library's own client and server make of the same answers: a yes, a no with whether it is the payer's fault, or no answer at all, after which the other door looks at the chain. */
async function theirs(it: StandIn, what: 'verify' | 'settle', sent: Paid, wanted: unknown): Promise<unknown[]> {
  const client = new HTTPFacilitatorClient({ url: `http://127.0.0.1:${it.port}` });
  try {
    if (what === 'verify') {
      const said = await client.verify(sent as never, wanted as never);
      return said.isValid ? ['yes'] : ['No', isPayerFault(said.invalidReason)];
    }
    const said = await (new x402ResourceServer(client) as unknown as { settleWithPendingRetry: (...of: unknown[]) => Promise<{ success: boolean; errorReason?: string }> }).settleWithPendingRetry(client, sent, wanted);
    return said.success ? ['yes'] : ['No', isPayerFault(said.errorReason)];
  } catch (e) {
    // As `processSettlement` of the library gives the reason on. One that is no text reaches nobody.
    if (e instanceof SettleError) return ['No', isPayerFault(typeof e.errorReason === 'string' ? e.errorReason : undefined)];
    if (e instanceof VerifyError) return ['No', isPayerFault(typeof e.invalidReason === 'string' ? e.invalidReason : undefined)];
    return ['Failed', false];
  }
}

test('an answer of a facilitator is a yes, a no or none just where the library has it so, whatever is missing or odd in it', { skip, timeout: 120_000 }, async (t) => {
  const it = await side(t, false);
  const sent = await exactOf(it.required, nonceOf(1));
  const header = headerOf(sent);
  const wanted = it.required.accepts.find((x) => x.scheme === 'exact');
  const fault = 'invalid_exact_evm_nonce_already_used';
  const all: Record<string, unknown> = { payer, extensions: {}, extra: {} };
  const settle = { ...all, errorMessage: 'a', transaction: TX, network: NETWORK, amount: '5000' };
  const bases: ['verify' | 'settle', Record<string, unknown>][] = [
    ['verify', { ...all, isValid: true, invalidReason: null, invalidMessage: 'a' }], ['verify', { ...all, isValid: false, invalidReason: fault, invalidMessage: 'a' }],
    ['settle', { ...settle, success: true, errorReason: null }], ['settle', { ...settle, success: false, errorReason: fault }], ['settle', { ...settle, success: false, errorReason: 'settlement_pending' }],
  ];
  const odd = [undefined, null, '', 'x', 5, true, false, [], {}];
  const counts: Record<string, number> = {};
  const faults: string[] = [];
  const compare = async (what: 'verify' | 'settle', body: unknown, status: number, isStricter: boolean): Promise<void> => {
    it.payai.say = () => ({ body, status });
    it.payai.asked.length = 0;
    const reference = await theirs(it.payai, what, sent, wanted);
    const calls = it.payai.asked.length;
    it.payai.asked.length = 0;
    const said = await it.ask(what, header);
    const ours = said[0] === 'yes' ? ['yes'] : [said[0], said[2]];
    // A yes for another payer or network, which only this door refuses.
    const expected = isStricter && reference[0] === 'yes' ? ['Failed', false] : reference;
    if (JSON.stringify([ours, it.payai.asked.length]) !== JSON.stringify([expected, calls])) faults.push(`${what} ${status} ${JSON.stringify(body)}: ${JSON.stringify(said)} after ${it.payai.asked.length}, the library ${JSON.stringify(reference)} after ${calls}`);
    const kind = `${what} ${reference.join(' ')} ${calls}`;
    counts[kind] = (counts[kind] ?? 0) + 1;
  };
  for (const status of [200, 202, 400, 500]) {
    for (const [what, base] of bases) {
      for (const name of Object.keys(base)) {
        for (const value of odd) {
          const isAnother = (name === 'payer' && typeof value === 'string') || (name === 'network' && what === 'settle' && typeof value === 'string');
          await compare(what, { ...base, [name]: value }, status, isAnother);
        }
      }
    }
    for (const what of ['verify', 'settle'] as const) {
      for (const body of ['', 'null', '5', '"x"', '[]', '{}', '[{"success":false}]', '{"success":false', `{"success":false,"errorReason":"${fault}"}`, `{"isValid":false,"invalidReason":"${fault}"}`]) await compare(what, body, status, false);
    }
  }
  t.diagnostic(JSON.stringify(counts));
  assert.deepEqual(faults.slice(0, 12), [], `${faults.length} in all`);
  for (const kind of ['verify yes 1', 'verify No true 1', 'verify No false 1', 'verify Failed false 1', 'settle yes 1', 'settle No true 1', 'settle No false 1', 'settle No false 2', 'settle Failed false 1']) assert.ok(counts[kind]! > 5, kind);
});

test('a payment on a channel: PayAI is asked, and its numbers are read', { skip }, async (t) => {
  const it = await side(t, true);
  const config = configOf(1);
  const channelId = idOf(config);
  const header = headerOf(await channelOf(it.required, 5000n, 50_000n, config));
  const numbers = { channelId, balance: '50000', totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: '0' };
  it.payai.say = () => ({ body: { isValid: true, payer, extra: numbers } });
  assert.deepEqual(await it.ask('verify', header), ['yes', ['50000', '0', '0', '0']]);
  it.payai.say = () => ({ body: { isValid: true, payer, extra: { ...numbers, channelId: idOf(configOf(2)) } } });
  assert.deepEqual(await it.ask('verify', header), ['Failed', 'its yes has no numbers of this channel', false]);
  it.payai.say = () => ({ body: { isValid: true, payer: PAY_TO, extra: numbers } });
  assert.deepEqual(await it.ask('verify', header), ['Failed', 'its yes is for another payer', false]);
  it.payai.say = () => ({ body: { success: true, payer, network: NETWORK, transaction: TX, extra: { channelState: numbers } } });
  assert.deepEqual(await it.ask('settle', header), ['yes', TX, ['50000', '0', '0', '0']]);
  assert.deepEqual([it.coinbase.asked.length, it.payai.asked.every((x) => x.authorization === undefined)], [0, true]);
});

test('exact goes to Coinbase with a pass for that one path, and never to PayAI when there is a key', { skip }, async (t) => {
  const it = await side(t, true);
  const header = headerOf(await exactOf(it.required, nonceOf(1)));
  it.coinbase.say = (path) => ({ body: path.endsWith('/verify') ? { isValid: true, payer } : { success: true, transaction: TX, network: NETWORK, payer } });
  it.payai.say = () => ({ body: { isValid: true, success: true, transaction: TX, network: NETWORK, payer } });
  assert.deepEqual([await it.ask('verify', header), await it.ask('settle', header)], [['yes'], ['yes', TX]]);
  assert.deepEqual(it.coinbase.asked.map((x) => x.path), ['/platform/v2/x402/verify', '/platform/v2/x402/settle']);
  const claims = it.coinbase.asked.map((x) => JSON.stringify(JSON.parse(Buffer.from(/^Bearer [^.]+\.([^.]+)\.[^.]+$/.exec(x.authorization!)![1]!, 'base64url').toString())));
  assert.ok(claims[0]!.includes('/platform/v2/x402/verify') && claims[1]!.includes('/platform/v2/x402/settle'));
  // Coinbase does not answer: it may have settled, so nobody else is asked.
  it.coinbase.say = () => 'leave';
  assert.deepEqual(await it.ask('settle', header), ['Failed', 'it gave no whole answer in time', false]);
  it.coinbase.say = () => 'elsewhere';
  assert.deepEqual(await it.ask('settle', header), ['Failed', 'it gave no whole answer in time', false]);
  // And with no key program there is no pass: nothing is sent.
  const before = it.coinbase.asked.length;
  await it.stopKeys();
  assert.deepEqual(await it.ask('settle', header), ['NotSent', 'it was not asked', false]);
  assert.deepEqual([it.coinbase.asked.length, it.payai.asked.length], [before, 0]);
});

test('who said yes to a payment settles it: a key for Coinbase that goes in between sends nothing to PayAI', { skip, timeout: 120_000 }, async (t) => {
  for (const isPending of [false, true]) {
    const it = await side(t, true);
    const header = headerOf(await exactOf(it.required, nonceOf(1)));
    it.payai.say = () => ({ body: { isValid: true, success: true, transaction: TX, network: NETWORK, payer } });
    it.coinbase.say = async (path) => {
      if (path.endsWith('/verify')) return { body: { isValid: true, payer } };
      await it.loseKey();
      return { body: { success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK, payer } };
    };
    assert.deepEqual(await it.ask('verify', header), ['yes']);
    if (!isPending) await it.loseKey();
    // Before the first question nothing was settled. After it, it may be.
    assert.deepEqual(await it.ask('settle', header), [isPending ? 'Failed' : 'NotSent', 'it was not asked', false]);
    assert.deepEqual([it.coinbase.asked.length, it.payai.asked.length], [isPending ? 2 : 1, 0]);
    // The next payment goes to PayAI, from its first question on.
    assert.deepEqual([await it.ask('verify', header), await it.ask('settle', header)], [['yes'], ['yes', TX]]);
    assert.deepEqual([it.coinbase.asked.length, it.payai.asked.length], [isPending ? 2 : 1, 2]);
  }
});

test('one that is pending is asked for once more, and no other settlement is', { skip }, async (t) => {
  const it = await side(t, false);
  const header = headerOf(await exactOf(it.required, nonceOf(1)));
  const pending = { success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK, payer };
  const counts: number[] = [];
  for (const [second, expected] of [
    [{ body: { success: true, transaction: TX, network: NETWORK, payer } }, ['yes', TX]],
    [{ body: pending }, ['No', 'settlement_pending', false]],
    ['leave', ['Failed', 'it gave no whole answer in time', false]],
  ] as const) {
    it.payai.asked.length = 0;
    it.payai.say = (_path, n) => (n === 1 ? { body: pending } : second);
    assert.deepEqual(await it.ask('settle', header), expected);
    counts.push(it.payai.asked.length);
  }
  assert.deepEqual(counts, [2, 2, 2]);
  assert.deepEqual(it.payai.asked[0], it.payai.asked[1]);
});

test('a transaction that JavaScript takes for false is none, however it is written, and one that is pending with it is not asked for again', { skip, timeout: 120_000 }, async (t) => {
  const it = await side(t, false);
  const sent = await exactOf(it.required, nonceOf(1));
  const header = headerOf(sent);
  const wanted = it.required.accepts.find((x) => x.scheme === 'exact');
  const calls = async (transaction: string): Promise<[number, number]> => {
    it.payai.say = () => ({ status: 500, body: `{"success":false,"errorReason":"settlement_pending","transaction":${transaction},"network":"${NETWORK}"}` });
    it.payai.asked.length = 0;
    await theirs(it.payai, 'settle', sent, wanted);
    const there = it.payai.asked.length;
    it.payai.asked.length = 0;
    assert.deepEqual((await it.ask('settle', header))[0], 'No', transaction);
    return [there, it.payai.asked.length];
  };
  const all = ['0', '-0', '0.0', '-0.0', '0e5', '1e-400', '""', 'false', 'null', '1', '-1', '0.5', '1e-300', '1e400', '12345678901234567890123', '"x"', '[]'];
  const got = await all.reduce<Promise<[string, number, number][]>>(async (before, it) => [...(await before), [it, ...(await calls(it))]], Promise.resolve([]));
  assert.deepEqual(got, all.map((it, n) => [it, ...(n < 9 ? [1, 1] : [2, 2])]));
});

test('each reason that is the payer\'s fault is told from ours, as in the other door', { skip }, async (t) => {
  const it = await side(t, false);
  const header = headerOf(await exactOf(it.required, nonceOf(1)));
  const theirs = ['invalid_batch_settlement_evm_insufficient_balance', 'invalid_batch_settlement_evm_receive_authorization_signature', 'invalid_batch_settlement_evm_voucher_signature',
    'invalid_exact_evm_insufficient_balance', 'invalid_exact_evm_nonce_already_used', 'invalid_exact_evm_signature'];
  for (const reason of [...theirs, 'invalid_exact_evm_authorization_window', 'invalid_exact_evm_signature_2', 'INVALID_EXACT_EVM_SIGNATURE', 'settle_exact_evm_transaction_failed', 'nonce too low', '']) {
    it.payai.say = () => ({ body: { success: false, errorReason: reason, transaction: '', network: NETWORK } });
    const got = await it.ask('settle', header);
    assert.deepEqual([got[0], got[2]], ['No', isPayerFault(reason)], reason);
    assert.equal(isPayerFault(reason), theirs.includes(reason));
  }
});

test('a price of nothing, and questions in no form, are refused', { skip }, async () => {
  const got = await askDoor(['p', 'P', 'u', 'v', 'a'].map((op) => ({ op, bytes: Buffer.from('[1]') })));
  assert.ok(got.every((it) => !it.ok));
});
