import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicClient, decodeFunctionData, encodeAbiParameters, encodeEventTopics, http, numberToHex, parseAbi, type Hex } from 'viem';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { BASE_USDC, usdcArrival } from '../x402/seller.js';
import { Asker } from './ask.js';

/** Whether a payment arrived (rattle/door/src/arrival.rt): every case of src/x402/seller.test.ts, asked of both doors against one stand-in for Base, over HTTP. */

const skip = coreRunsHere();
const ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const hex = (c: string, bytes: number): Hex => `0x${c.repeat(bytes)}`;
const [PAYER, OTHER, DOOR, NONCE, TX_1, TX_2] = [hex('a1', 20), hex('b2', 20), hex('d0', 20), hex('07', 32), hex('11', 32), hex('22', 32)];
const LATEST = 10_000n;
interface Raw { address: Hex; topics: Hex[]; data: Hex; /** How many numbers are left out before it. */ gap?: number }
interface Tx { hash: Hex; logs: Raw[]; block?: bigint }
const log = (eventName: 'AuthorizationUsed' | 'AuthorizationCanceled', from: Hex, nonce: Hex): Raw => ({ address: BASE_USDC, topics: encodeEventTopics({ abi: ABI, eventName, args: { authorizer: from, nonce } }) as Hex[], data: '0x' });
const used = (from = PAYER, nonce = NONCE): Raw => log('AuthorizationUsed', from, nonce);
const canceled = (): Raw => log('AuthorizationCanceled', PAYER, NONCE);
const moved = (o: { from?: Hex; to?: Hex; value?: bigint; address?: Hex } = {}): Raw => ({
  address: o.address ?? BASE_USDC, topics: encodeEventTopics({ abi: ABI, eventName: 'Transfer', args: { from: o.from ?? PAYER, to: o.to ?? DOOR } }) as Hex[], data: encodeAbiParameters([{ type: 'uint256' }], [o.value ?? 5000n]),
});
const PAID = [used(), moved()];

/** `over`: what it says in the place of the node. `raw` is a whole body. */
interface World { txs: Tx[]; since?: bigint; latest?: bigint; over?: (method: string, n: number) => unknown }
class Raws { constructor(readonly text: string | Buffer, readonly status = 200) {} }

function says(world: World, method: string, params: unknown[], n: number): unknown {
  const latest = world.latest ?? LATEST;
  const other = world.over?.(method, n);
  if (other !== undefined) return other;
  if (method === 'eth_blockNumber') return numberToHex(latest);
  if (method === 'eth_call') {
    const [call, block] = params as [{ to: Hex; data: Hex }, Hex];
    assert.equal(call.to, BASE_USDC);
    const { functionName, args } = decodeFunctionData({ abi: ABI, data: call.data });
    assert.equal(functionName, 'authorizationState');
    const spends = (l: Raw): boolean => [used(), canceled()].some((x) => x.topics.every((y, i) => y === l.topics[i]));
    const since = world.since ?? world.txs.filter((t) => t.logs.some(spends)).map((t) => t.block ?? latest).sort((x, y) => Number(x - y))[0];
    return encodeAbiParameters([{ type: 'bool' }], [args[0].toLowerCase() === PAYER && args[1] === NONCE && since !== undefined && BigInt(block) >= since]);
  }
  if (method === 'eth_getBlockReceipts') {
    let k = 7;
    return world.txs.filter((t) => (t.block ?? latest) === BigInt(params[0] as Hex)).map((t) => ({ transactionHash: t.hash, logs: t.logs.map(({ gap = 0, ...l }) => ({ ...l, address: l.address.toLowerCase(), logIndex: numberToHex((k += gap + 1) - 1), transactionHash: t.hash })) }));
  }
  throw new Error(`${method} refused`);
}

interface Both { read: (world: World, value?: bigint) => Promise<unknown>; asked: string[] }

/** Asks both doors, and gives what they agree on: `['arrived', tx]`, `['gone']`, `['none']` or `error`. */
async function both(t: TestContext): Promise<Both> {
  let world: World = { txs: [] };
  let asked: string[] = [];
  const server = createServer((req, res) => void (async () => {
    let text = '';
    for await (const part of req) text += String(part);
    const { id, method, params = [] } = JSON.parse(text) as { id: number; method: string; params?: unknown[] };
    asked.push(`${method} ${JSON.stringify(params)}`);
    let body: unknown;
    try {
      body = { jsonrpc: '2.0', id, result: says(world, method, params, asked.length) };
    } catch (e) {
      body = { jsonrpc: '2.0', id, error: { code: -32000, message: String(e) } };
    }
    const it = (body as { result?: unknown }).result;
    res.writeHead(it instanceof Raws ? it.status : 200, { 'content-type': 'application/json', 'x-charter-answered': '1' }).end(it instanceof Raws ? it.text : JSON.stringify(body));
  })().catch(() => res.destroy())).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const door = new Asker(120_000, [], [`1,1,1,${port}`, '']);
  t.after(() => { door.stop(); server.closeAllConnections(); server.close(); });
  const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}/`, { retryCount: 0 }) });
  const it: Both = {
    asked,
    read: async (w, value = 5000n) => {
      world = w;
      asked = [];
      const theirs = await usdcArrival(client, DOOR)(PAYER, NONCE, value).then((x) => (x.state === 'arrived' ? [x.state, x.tx] : [x.state]), () => 'error');
      const theirCalls = asked;
      asked = [];
      const said = await door.ask('a', [DOOR, PAYER, NONCE, value.toString()]);
      const ours = Array.isArray(said) ? said : 'error';
      if (!Array.isArray(said)) assert.match(said.bad, /^(eth_(blockNumber|call|getBlockReceipts)|the receipts of the block)$/);
      assert.deepEqual(ours, theirs);
      // The same reads, but for how the call is written.
      const plain = (all: string[]): string[] => all.map((x) => { const [method, params] = [x.slice(0, x.indexOf(' ')), JSON.parse(x.slice(x.indexOf(' '))) as any[]]; return method === 'eth_call' ? `${method} ${params[0].to} ${params[0].data} ${params[1]}` : x; });
      assert.deepEqual(plain(asked), plain(theirCalls));
      it.asked = asked.map((x) => x.split(' ')[0]!);
      return ours;
    },
  };
  return it;
}

test('the nonce used and the exact transfer directly after it is arrived, with its transaction', { skip }, async (t) => {
  const it = await both(t);
  assert.deepEqual(await it.read({ txs: [{ hash: TX_1, logs: PAID }] }), ['arrived', TX_1]);
  assert.deepEqual(await it.read({ txs: [{ hash: TX_2, logs: [moved({ from: OTHER })] }, { hash: TX_1, logs: [used(OTHER), moved({ from: OTHER }), ...PAID, moved({ to: OTHER })] }] }), ['arrived', TX_1], 'among other payments');
});

test('the block is found wherever it is in the last 600, in 14 reads at most', { skip }, async (t) => {
  const it = await both(t);
  const below = seeded(20261228);
  for (const back of [599n, 598n, 301n, 300n, 299n, 77n, 1n, 0n, ...Array.from({ length: 40 }, () => BigInt(below(600)))]) {
    assert.deepEqual(await it.read({ txs: [{ hash: TX_1, logs: PAID, block: LATEST - back }] }), ['arrived', TX_1], String(back));
    assert.ok(it.asked.length <= 14, `${it.asked.length} reads`);
  }
  assert.deepEqual(await it.read({ txs: [{ hash: TX_1, logs: PAID, block: 3n }], latest: 10n }), ['arrived', TX_1], 'a chain of fewer blocks');
});

test('a nonce used or cancelled in any other way is gone', { skip }, async (t) => {
  const it = await both(t);
  for (const [what, txs] of [
    ['cancelled', [{ hash: TX_1, logs: [canceled()] }]],
    ['cancelled, beside a transfer', [{ hash: TX_1, logs: [canceled(), moved()] }]],
    ['to another address', [{ hash: TX_1, logs: [used(), moved({ to: OTHER })] }]],
    ['of another value', [{ hash: TX_1, logs: [used(), moved({ value: 4999n })] }]],
    ['of a value over 64 bits', [{ hash: TX_1, logs: [used(), moved({ value: 2n ** 64n + 5000n })] }]],
    ['by another payer', [{ hash: TX_1, logs: [used(), moved({ from: OTHER })] }]],
    ['of another token', [{ hash: TX_1, logs: [used(), moved({ address: OTHER })] }]],
    ['with no transfer', [{ hash: TX_1, logs: [used()] }]],
    ['not directly after', [{ hash: TX_1, logs: [used(), moved({ to: OTHER }), moved()] }]],
    ['after a number that is left out', [{ hash: TX_1, logs: [used(), { ...moved(), gap: 1 }] }]],
    ['directly before', [{ hash: TX_1, logs: [moved(), used()] }]],
    ['in another transaction', [{ hash: TX_1, logs: [used()] }, { hash: TX_2, logs: [moved()] }]],
  ] as Array<[string, Tx[]]>) assert.deepEqual(await it.read({ txs }), ['gone'], what);
  assert.deepEqual(await it.read({ txs: [{ hash: TX_1, logs: PAID, block: LATEST - 600n }] }), ['gone'], 'used already 600 blocks before');
  assert.ok(!it.asked.includes('eth_getBlockReceipts'));
});

test('an unused nonce is none, after one read of its state', { skip }, async (t) => {
  const it = await both(t);
  assert.deepEqual(await it.read({ txs: [{ hash: TX_1, logs: [used(PAYER, hex('08', 32)), moved(), used(OTHER), moved({ from: OTHER })] }] }), ['none']);
  assert.deepEqual(it.asked, ['eth_blockNumber', 'eth_call']);
});

test('a read that fails, is empty, or lacks the log that its state promises, is an error and no answer', { skip }, async (t) => {
  const it = await both(t);
  const txs = [{ hash: TX_1, logs: PAID, block: LATEST - 40n }];
  for (const method of ['eth_blockNumber', 'eth_call', 'eth_getBlockReceipts']) {
    for (const [what, said] of [['refused', () => { throw new Error('refused'); }], ['null', () => null], ['a 503', () => new Raws('{"jsonrpc":"2.0","id":1,"result":"0x1"}', 503)], ['no JSON', () => new Raws('<html>')], ['an empty answer', () => new Raws('')]] as Array<[string, () => unknown]>) {
      assert.equal(await it.read({ txs, over: (m) => (m === method ? said() : undefined) }), 'error', `${method}: ${what}`);
    }
  }
  assert.equal(await it.read({ txs, over: (m, n) => { if (m === 'eth_call' && n === 6) throw new Error('header not found'); } }), 'error', 'a node behind, half way');
  assert.equal(await it.read({ txs, over: (m) => (m === 'eth_call' ? '0x' : undefined) }), 'error', 'no contract there');
  assert.equal(await it.read({ txs: [], since: LATEST - 40n }), 'error', 'a block without the log');
  assert.equal(await it.read({ txs, over: (m) => (m === 'eth_getBlockReceipts' ? [null] : undefined) }), 'error', 'a receipt that is none');
});

/** An RPC that gives these bytes for the receipts, a door that asks it, and the most memory that this one has had, in bytes. */
async function withReceipts(t: TestContext, nonce = NONCE): Promise<{ ask: (body: string) => Promise<unknown>; most: () => number }> {
  let body: Buffer = Buffer.alloc(0);
  const server = createServer((req, res) => void (async () => {
    let text = '';
    for await (const part of req) text += String(part);
    const { method, params } = JSON.parse(text.replaceAll(nonce.slice(2), NONCE.slice(2))) as { method: string; params: unknown[] };
    const result = method === 'eth_getBlockReceipts' ? undefined : says({ txs: [{ hash: TX_1, logs: PAID }] }, method, params, 1);
    res.writeHead(200, { 'x-charter-answered': '1' }).end(result === undefined ? body : JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  })().catch(() => res.destroy())).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const door = new Asker(100_000, [], [`1,1,1,${(server.address() as AddressInfo).port}`, '']);
  t.after(() => { door.stop(); server.closeAllConnections(); server.close(); });
  return {
    ask: async (text) => { body = Buffer.from(text); return door.ask('a', [DOOR, PAYER, nonce, '5000']); },
    most: () => Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${door.pid}/status`, 'utf8'))![1]) * 1024,
  };
}

const receipt = (hash: Hex, logs: Raw[], more = {}): string => JSON.stringify({ transactionHash: hash, logs: logs.map((l, i) => ({ ...l, logIndex: numberToHex(i) })), ...more });
const block = (receipts: string[]): string => `{"jsonrpc":"2.0","id":1,"result":[${receipts.join(',')}]}`;
const MIB = 1_048_576;
/** A receipt of so many bytes with no logs, almost all of it one text. */
const wide = (bytes: number, start = ''): string => `{"logs":[],${start}"more":"${'x'.repeat(bytes - start.length - 21)}"}`;

test('a full block of Base with the longest receipts that were seen is read, and more in a receipt, or in all, than a limit is not', { skip, timeout: 120_000 }, async (t) => {
  const { ask } = await withReceipts(t);
  // 40 million gas with 0.21 bytes for each, which is 8.4 MB: README has where that is from.
  const long = receipt(TX_2, Array.from({ length: 214 }, () => moved({ from: OTHER })), { logsBloom: '0'.repeat(512) });
  const many = Array.from({ length: Math.ceil(8_400_000 / long.length) }, () => long);
  assert.deepEqual(await ask(block([...many, receipt(TX_1, PAID)])), ['arrived', TX_1]);
  const bad = { bad: 'eth_getBlockReceipts' };
  const last = receipt(TX_1, PAID);
  const most = wide(4 * MIB);
  assert.equal(most.length, 4 * MIB);
  assert.deepEqual(await ask(block([most, last])), ['arrived', TX_1]);
  assert.deepEqual(await ask(block([wide(4 * MIB + 1), last])), ['arrived', TX_1], 'a receipt over 4 MiB is passed over');
  const full = (n: number): string => block([most, most, most, wide(n - block([most, most, most, last]).length - 1), last]);
  assert.equal(full(16 * MIB).length, 16 * MIB);
  assert.deepEqual(await ask(full(16 * MIB)), ['arrived', TX_1]);
  assert.deepEqual(await ask(full(16 * MIB + 1)), bad, 'an answer over 16 MiB');
  // The object, its first member's comma apart: 131,072 of what begins or parts a value.
  const small = (n: number): string => `{"logs":[],"more":[0${',0'.repeat(n - 4)}]}`;
  assert.deepEqual(await ask(block([small(131_072), last])), ['arrived', TX_1]);
  assert.deepEqual(await ask(block([small(131_073), last])), ['arrived', TX_1], 'and one of more values than 131,072');
});

test('a receipt over a limit is passed over, and is an error only if the nonce may be in it', { skip, timeout: 120_000 }, async (t) => {
  const { ask } = await withReceipts(t);
  const [last, bad] = [receipt(TX_1, PAID), { bad: 'eth_getBlockReceipts' }];
  // One transaction can log this often for little gas. Each log has what a node writes of it.
  const of = { blockHash: hex('33', 32), blockNumber: '0x2710', transactionHash: TX_2, transactionIndex: '0x1', removed: false };
  const bare = Array.from({ length: 12_000 }, (): Raw => ({ address: OTHER, topics: [], data: '0x', ...of }));
  const more = { logsBloom: '0'.repeat(512), status: '0x1', type: '0x2' };
  const flood = receipt(TX_2, bare, more);
  assert.ok(flood.length < 4 * MIB && flood.split(/[[{,]/).length - 1 > 131_072, 'over the limit of values alone');
  assert.deepEqual(await ask(block([flood, last])), ['arrived', TX_1], 'before the payment');
  assert.deepEqual(await ask(block([last, flood])), ['arrived', TX_1], 'after it');
  assert.deepEqual(await ask(block([flood, flood, last, flood])), ['arrived', TX_1], 'on both sides');
  assert.deepEqual(await ask(block([flood])), { bad: 'the receipts of the block' }, 'and none with the nonce is still an error');
  // It is the payment's own.
  const own = receipt(TX_1, [...bare, ...PAID], more);
  assert.deepEqual(await ask(block([own])), bad);
  assert.deepEqual(await ask(block([own, last])), bad);
  const [digits, x] = [NONCE.slice(2), 'x'.repeat(4 * MIB)];
  assert.deepEqual(await ask(block([`{"logs":[],"a":"${x}${digits.replaceAll('07', '0A')}"}`, last])), ['arrived', TX_1], 'another nonce');
  assert.deepEqual(await ask(block([`{"logs":[],"a":"${x}\\u0030"}`, last])), bad, 'a backslash may hide it');
  assert.deepEqual(await ask(block([last, `{"logs":[],"a":"${x}\\n"}`])), bad);
});

test('the nonce is found in a receipt over a limit in any case of its letters', { skip, timeout: 120_000 }, async (t) => {
  const { ask } = await withReceipts(t, hex('ab', 32));
  const last = receipt(TX_1, [used(PAYER, hex('ab', 32)), moved()]);
  assert.deepEqual(await ask(block([last])), ['arrived', TX_1]);
  for (const it of ['ab', 'AB', 'aB']) assert.deepEqual(await ask(block([`{"logs":[],"a":"${'x'.repeat(4 * MIB)}0x${it.repeat(32)}"}`, last])), { bad: 'eth_getBlockReceipts' }, it);
});

test('one look adds 64 MiB at most to the memory of the door, with an answer just under each limit', { skip, timeout: 120_000 }, async (t) => {
  for (const member of ['"a":0', '"a":[]', '"a":"b"', '"a":{}', '"abcdefghijklmnopqrstuvwxy":0']) {
    const { ask, most } = await withReceipts(t);
    assert.deepEqual(await ask(block([receipt(TX_1, PAID)])), ['arrived', TX_1]);
    const before = most();
    // As many values as a receipt may have, and all the rest of it in one text.
    const values = Math.floor(131_000 / (/[[{]/.test(member) ? 2 : 1));
    const one = wide(4 * MIB, `${member},`.repeat(values));
    const last = receipt(TX_1, PAID);
    assert.deepEqual(await ask(block([one, one, one, wide(16 * MIB - block([one, one, one, last]).length - 1), last])), ['arrived', TX_1]);
    // The same with receipts that are passed over.
    const over = wide(5 * MIB, `${member},`.repeat(Math.min(2 * values, Math.floor((4.9 * MIB) / (member.length + 1)))));
    assert.deepEqual(await ask(block([over, over, last, wide(16 * MIB - block([over, over, last]).length - 1)])), ['arrived', TX_1]);
    const added = (most() - before) / MIB;
    t.diagnostic(`${member}: ${added.toFixed(1)} MiB`);
    assert.ok(added <= 64, `${member}: ${added} MiB`);
  }
});

test('receipts that are not in form are an error, wherever that is', { skip, timeout: 120_000 }, async (t) => {
  const { ask } = await withReceipts(t);
  const [good, bad] = [receipt(TX_1, PAID), { bad: 'eth_getBlockReceipts' }];
  const other = receipt(TX_2, [moved({ from: OTHER })], { 'a "]},{[ \\': '"result":[' });
  for (const [text, expected] of [
    [block([other, good]), ['arrived', TX_1]], [block([good, other]), ['arrived', TX_1]],
    [`{ "result" : [ ${other} , ${good}\n] , "id" : 1 }`, ['arrived', TX_1]],
    [`{"id":"result","more":{"result":[1]},"result":[${good}]}`, ['arrived', TX_1]],
    [block([good, '']), bad], [block(['', good]), bad], [block([good, '{']), bad], [block([good, 'nul']), bad], [block([`${good} 1`]), bad], [block([`${good}]`]), bad],
    [`{"result":[${good}]`, bad], [`{"result":[${good}`, bad], [`{"result":[${good}],}`, bad], [`{"result":[${good}]} 1`, bad], [`{"result":[${good}}`, bad], [`[${good}]`, bad], ['{"result":{}}', bad], ['{"result":null}', bad], ['{}', bad],
    [`{"result":[${good}],"error":{"code":1}}`, bad], [`{"error":{"code":1},"result":[${good}]}`, bad], [`{"result":[${good}],"result":[]}`, bad],
    [`{"result":[${good}],"more":"${'x'.repeat(65_536)}"}`, bad],
    [block([]), { bad: 'the receipts of the block' }], [block([' ']), { bad: 'the receipts of the block' }], [block(['null', good]), { bad: 'the receipts of the block' }], [block([other]), { bad: 'the receipts of the block' }],
  ] as [string, unknown][]) assert.deepEqual(await ask(text), expected, text.slice(0, 40) + text.slice(-60));
});
