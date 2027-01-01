// How the payment code is tied to the door's records: what it reads through `DoorFacts` and writes through `KeyEvents`. The rules themselves are tested where they are.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTransaction, toFunctionSelector } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { PAYOUTS_FILE, PayoutLog, REFERRAL_OPS_FILE } from '../referral-payouts.js';
import { REFERRALS_FILE, ReferralStore } from '../referrals.js';
import { payingSide, type DoorFacts, type KeyEvents } from './books.js';

const A = '0x' + 'a1'.repeat(20);
const B = '0x' + 'b2'.repeat(20);
const TX = '0x' + '7'.repeat(64);

/** A paying side over a real referral store, with a Base that nobody answers for. `told` has the events in order. */
function side(t: TestContext, before: (dataDir: string, store: ReferralStore) => void = () => {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-books-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const store = new ReferralStore(join(dataDir, REFERRALS_FILE));
  before(dataDir, store);
  const told: Array<[string, object]> = [];
  const facts: DoorFacts = { host: () => undefined, hosts: () => [], ticking: () => false, lastLeaseAt: () => undefined, intervals: () => [], referrers: () => store.all() };
  const events: KeyEvents = {
    depositSigned: (e) => void told.push(['depositSigned', e]),
    depositLapsed: (e) => void told.push(['depositLapsed', e]),
    paid: (e) => (told.push(['paid', e]), store.markPaid(e.address, e.amount, e.payoutId)),
    held: (e) => (told.push(['held', e]), store.hold(e.address, e.reason)),
    released: (e) => (told.push(['released', e]), store.release(e.address)),
    homeBound: (e) => (told.push(['homeBound', e]), store.setHome(e.homeId, e.address)),
  };
  const env = { CHARTER_DATA_DIR: dataDir, BASE_RPC_URL: 'http://127.0.0.1:9' };
  return { store, told, op: (o: object) => appendFileSync(join(dataDir, REFERRAL_OPS_FILE), JSON.stringify(o) + '\n'), paying: payingSide({ env, dataDir, key: generatePrivateKey(), facts, events, now: Date.now }) };
}

test("a payout run applies the operator's ops through the events, in the order of the file", async (t) => {
  let id = '';
  const s = side(t, (dataDir, store) => {
    store.accrue(A, 500n, 1);
    store.hold(B, 'transfer reverted');
    id = new PayoutLog(join(dataDir, PAYOUTS_FILE)).intent(A, 200n, 2);
  });
  s.op({ op: 'bind', homeId: 'h1', address: A });
  s.op({ op: 'resolve', id, as: 'sent', tx: TX });
  s.op({ op: 'release', address: B });
  s.op({ op: 'bind', homeId: 'h2', address: B });
  s.op({ op: 'unbind', homeId: 'h1' });
  await s.paying.payouts();
  assert.deepEqual(s.told, [
    ['homeBound', { homeId: 'h1', address: A }],
    ['paid', { address: A, amount: 200n, payoutId: id }],
    ['released', { address: B, reason: 'operator' }],
    ['homeBound', { homeId: 'h2', address: B }],
    ['homeBound', { homeId: 'h1' }],
  ]);
  assert.equal(s.store.homeReferrer('h1'), undefined);
  assert.equal(s.store.homeReferrer('h2'), B);
  assert.equal(s.store.get(A)?.paid, 200n);
  assert.equal(s.store.get(B)?.held, undefined);
  assert.equal(s.paying.payoutLog.get(id)?.state, 'sent');
  await s.paying.payouts();
  assert.equal(s.told.length, 5, 'each op counts once');
});

test('an open payout holds its address through the event, once', async (t) => {
  let id = '';
  const s = side(t, (dataDir, store) => {
    store.accrue(A, 500n, 1);
    id = new PayoutLog(join(dataDir, PAYOUTS_FILE)).intent(A, 200n, 2);
  });
  await s.paying.payouts();
  await s.paying.payouts();
  assert.deepEqual(s.told, [['held', { address: A, reason: `unresolved payout ${id}` }]]);
});

test('the claim key and the settings of the sweep are asked for at their first use, not before', (t) => {
  const { paying } = side(t);
  assert.throws(() => paying.claims, /CHARTER_CLAIM_KEY_FILE is required/);
  assert.throws(() => paying.startSweep(), /CHARTER_SWEEP_TO is required/);
});

test('a reap round waits for a sweep send from the same wallet, so their transactions never share a nonce', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-books-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const hostId = 'cd'.repeat(32);
  const channelId = '0x' + 'ef'.repeat(32);
  const configDir = join(dataDir, 'host-channels', hostId, 'config');
  mkdirSync(configDir, { recursive: true });
  const addr = '0x' + '44'.repeat(20);
  writeFileSync(join(configDir, `${channelId}.json`), JSON.stringify({ payer: addr, payerAuthorizer: addr, receiver: addr, receiverAuthorizer: addr, token: addr, withdrawDelay: 60, salt: '0x' + hostId }));
  const word = (n: bigint) => n.toString(16).padStart(64, '0');
  const sent: string[] = [];
  let releaseSweep!: () => void;
  const sweepHeld = new Promise<void>((r) => (releaseSweep = r));
  let sweepHash = '';
  const receipt = (hash: string) => ({
    transactionHash: hash, transactionIndex: '0x0', blockHash: '0x' + '00'.repeat(32), blockNumber: '0x1',
    from: addr, to: addr, cumulativeGasUsed: '0x5208', gasUsed: '0x5208', effectiveGasPrice: '0x1',
    contractAddress: null, logs: [], logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2',
  });
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: unknown[] };
      let result: unknown;
      if (method === 'eth_fillTransaction') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'eth_fillTransaction is not available' } })); return; }
      if (method === 'eth_call') {
        const data = (params[0] as { data: string }).data;
        result = data.startsWith('0x70a08231') ? '0x' + word(10_000_000n) : '0x' + word(500_000n) + word(0n);
        if (data.startsWith(toFunctionSelector('pendingWithdrawals(bytes32)'))) result = '0x' + word(0n) + word(0n);
      } else if (method === 'eth_estimateGas') result = '0x5208';
      else if (method === 'eth_getTransactionCount') result = '0x5';
      else if (method === 'eth_maxPriorityFeePerGas') result = '0x3b9aca00';
      else if (method === 'eth_blockNumber') result = '0x1';
      else if (method === 'eth_getBlockByNumber') result = { number: '0x1', hash: '0x' + '00'.repeat(32), parentHash: '0x' + '00'.repeat(32), timestamp: '0x1', baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: addr, difficulty: '0x0', totalDifficulty: '0x0', size: '0x0', extraData: '0x', transactions: [], uncles: [], sha3Uncles: '0x' + '00'.repeat(32), logsBloom: '0x' + '00'.repeat(256), transactionsRoot: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), mixHash: '0x' + '00'.repeat(32), nonce: '0x0000000000000000' };
      else if (method === 'eth_sendRawTransaction') {
        const tx = parseTransaction(params[0] as `0x${string}`);
        sent.push((tx.data ?? '0x').slice(0, 10));
        result = '0x' + (sent.length === 1 ? 'aa' : 'bb').repeat(32);
        if (sent.length === 1) sweepHash = result as string;
      } else if (method === 'eth_getTransactionReceipt') {
        if (params[0] === sweepHash) await sweepHeld;
        result = receipt(params[0] as string);
      } else throw new Error(method);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const rpc = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const host = { hostId, url: 'https://host.example', state: 'dropped' as const, registeredAt: 1, probes: { passed: 0, failed: 0, consecutiveFailed: 0 }, leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false };
  const paying = payingSide({
    env: { CHARTER_DATA_DIR: dataDir, BASE_RPC_URL: rpc, CHARTER_SWEEP_TO: addr, CHARTER_SWEEP_KEEP: '0' },
    dataDir, key: generatePrivateKey(), now: Date.now,
    facts: { host: () => host, hosts: () => [host], ticking: () => false, lastLeaseAt: () => undefined, intervals: () => [], referrers: () => [] },
    events: { depositSigned: () => {}, depositLapsed: () => {}, claimedUnbooked: () => {}, paid: () => {}, held: () => {}, released: () => {}, homeBound: () => {} },
  });
  const sweeping = paying.sweep();
  while (sent.length === 0) await new Promise((r) => setTimeout(r, 5));
  const reaping = paying.reap();
  await new Promise((r) => setTimeout(r, 300));
  try {
    assert.deepEqual(sent, ['0xa9059cbb'], 'the withdrawal is not sent while the sweep transaction is in flight');
  } finally {
    releaseSweep();
  }
  await Promise.all([sweeping, reaping]);
  assert.deepEqual(sent, ['0xa9059cbb', toFunctionSelector('initiateWithdraw((address,address,address,address,address,uint40,bytes32),uint128)')]);
});
