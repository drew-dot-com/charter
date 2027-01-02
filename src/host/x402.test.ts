// The host's tick gate against a stub facilitator: the real @x402/express middleware and the real
// batch-settlement scheme, with an http server in this file answering /supported and /verify. A voucher's
// settlement is local (the scheme's channel record), so "settled" here means the record was charged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { BatchSettlementEvmScheme, computeChannelId } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import type { PaymentRequirements } from '@x402/core/types';
import { channelSalt, doorPayer } from '../door/host-http.js';
import type { Offer } from '../types.js';
import { BATCH_SETTLEMENT_ADDRESS, voucherTypes } from '@x402/evm';
import { BASE_USDC, MAX_TIMEOUT_SECONDS, WITHDRAW_DELAY_SECONDS, buildSchemes, type X402Config } from '../x402/seller.js';
import { hostTickGate } from './x402.js';
import { signDoorRequest } from '../door-auth.js';
import { FAKE_CORE, nodeProgram } from '../door/test-core.js';
import { ServiceCore } from '../core/service.js';
import { newLease, onBooted } from '../lease.js';
import { hostHttpApp } from './http.js';
import { PAID, PAID_HELD } from './paid-rule.js';
import type { Runner } from './runner.js';
import { LeaseStore } from './store.js';

const NETWORK = 'eip155:8453';
const PAY_TO = '0x' + '3'.repeat(40);
const CLAIM_KEY = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const LEASE = 'a'.repeat(32);
const PRICE = 7000n;
const door = privateKeyToAccount(('0x' + 'cd'.repeat(32)) as `0x${string}`);
const stranger = privateKeyToAccount(('0x' + 'ef'.repeat(32)) as `0x${string}`);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = <T>(s: string): T => JSON.parse(Buffer.from(s, 'base64').toString()) as T;

interface Accepts {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
interface Required {
  resource: unknown;
  accepts: Accepts[];
}

/**
 * A facilitator listing batch-settlement on Base that verifies every voucher against a funded channel. With
 * `settleAfter`, its answer to /settle waits for that promise.
 */
async function facilitator(balance = '100000', settleAfter?: Promise<void>) {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const path = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'GET' && path.startsWith('/supported')) {
        return void res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NETWORK }], extensions: [], signers: {} }));
      }
      calls.push(path);
      if (settleAfter && path.startsWith('/settle')) await settleAfter;
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { paymentPayload: { payload: { channelConfig: { payer: string }; voucher: { channelId: string } } } };
      const { channelConfig, voucher } = body.paymentPayload.payload;
      res.end(JSON.stringify({
        isValid: true, payer: channelConfig.payer.toLowerCase(),
        extra: { channelId: voucher.channelId, balance, totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: '0' },
      }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, close: () => void server.close() };
}

async function gated(facilitatorUrl: string, priceOf: (leaseId: string) => bigint = () => PRICE) {
  const cfg: X402Config = { payTo: PAY_TO, network: NETWORK, facilitatorUrl, claimKey: CLAIM_KEY, channelDir: join(mkdtempSync(join(tmpdir(), 'host-x402-')), 'channels') };
  const schemes = buildSchemes(cfg);
  const handled: string[] = [];
  const app = express();
  app.use(express.json());
  app.post('/v1/leases/:id/ticks', hostTickGate(cfg, priceOf, schemes, () => door.address), (req, res) => {
    handled.push(String(res.locals.payer));
    res.json({ paidIntervals: 1 });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    schemes, handled,
    url: `${base}/v1/leases/${LEASE}/ticks`,
    tick: (headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/leases/${LEASE}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"index":0}' }),
    close: () => void server.close(),
  };
}

/** A voucher for `amount` on a channel paid for and authorized by `payer`, against the challenge. */
async function voucher(required: Required, payer: PrivateKeyAccount, amount: bigint) {
  const accepted = required.accepts[0]!;
  const channelConfig = {
    payer: payer.address, payerAuthorizer: payer.address, receiver: accepted.payTo, receiverAuthorizer: accepted.extra!.receiverAuthorizer as string,
    token: accepted.asset, withdrawDelay: accepted.extra!.withdrawDelay as number, salt: '0x' + '5'.padStart(64, '0'),
  };
  const channelId = computeChannelId(channelConfig as never, NETWORK) as `0x${string}`;
  const signature = await payer.signTypedData({
    domain: { name: 'x402 Batch Settlement', version: '1', chainId: 8453, verifyingContract: BATCH_SETTLEMENT_ADDRESS },
    types: voucherTypes,
    primaryType: 'Voucher',
    message: { channelId, maxClaimableAmount: amount },
  });
  const header = b64({
    x402Version: 2, resource: required.resource, accepted,
    payload: { type: 'voucher', channelConfig, voucher: { channelId, maxClaimableAmount: amount.toString(), signature } },
  });
  return { header, channelId };
}

test('hostTickGate offers batch-settlement only, to payTo, at priceOf()', async () => {
  const fac = await facilitator();
  const g = await gated(fac.url);
  try {
    const r = await g.tick();
    assert.equal(r.status, 402);
    const required = unb64<Required>(r.headers.get('payment-required')!);
    assert.equal(required.accepts.length, 1);
    const [a] = required.accepts;
    assert.equal(a!.scheme, 'batch-settlement');
    assert.equal(a!.network, NETWORK);
    assert.equal(a!.asset, BASE_USDC);
    assert.equal(a!.amount, PRICE.toString());
    assert.equal(a!.payTo.toLowerCase(), PAY_TO);
    assert.equal(a!.maxTimeoutSeconds, MAX_TIMEOUT_SECONDS);
    assert.equal(a!.extra!.withdrawDelay, WITHDRAW_DELAY_SECONDS);
    assert.deepEqual(g.handled, []);
  } finally {
    g.close();
    fac.close();
  }
});

test('hostTickGate asks priceOf with the lease id from the path', async () => {
  const fac = await facilitator();
  const asked: string[] = [];
  const g = await gated(fac.url, (id) => {
    asked.push(id);
    return 5000n;
  });
  try {
    const r = await g.tick();
    assert.equal(r.status, 402);
    assert.equal(unb64<Required>(r.headers.get('payment-required')!).accepts[0]!.amount, '5000');
    assert.ok(asked.length > 0 && asked.every((id) => id === LEASE), JSON.stringify(asked));
  } finally {
    g.close();
    fac.close();
  }
});

test('a payer other than the door is 403 not_door and never settled', async () => {
  const fac = await facilitator();
  const g = await gated(fac.url);
  try {
    const required = unb64<Required>((await g.tick()).headers.get('payment-required')!);

    const theirs = await voucher(required, stranger, PRICE);
    const refused = await g.tick({ 'payment-signature': theirs.header });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'not_door' });
    assert.deepEqual(fac.calls, ['/verify'], 'verified, then refused: the facilitator is never asked to settle');
    assert.deepEqual(g.handled, [], 'the tick handler never ran');
    assert.equal((await g.schemes.batch.getStorage().get(theirs.channelId))?.chargedCumulativeAmount ?? '0', '0', 'nothing charged to the stranger\'s channel');

    // The door's own voucher goes through and is charged.
    const ours = await voucher(required, door, PRICE);
    const paid = await g.tick({ 'payment-signature': ours.header });
    assert.equal(paid.status, 200, await paid.clone().text());
    assert.deepEqual(await paid.json(), { paidIntervals: 1 });
    assert.deepEqual(g.handled, [door.address.toLowerCase()]);
    assert.equal((await g.schemes.batch.getStorage().get(ours.channelId))?.chargedCumulativeAmount, PRICE.toString());
  } finally {
    g.close();
    fac.close();
  }
});

test('R11: the door\'s channel salted with the hostId is accepted by a host\'s real batch-settlement gate', async () => {
  const fac = await facilitator();
  const g = await gated(fac.url);
  try {
    const hostId = 'ab'.repeat(32);
    const required = unb64<Required>((await g.tick()).headers.get('payment-required')!);
    const accepted = required.accepts[0]! as unknown as PaymentRequirements;
    // A channel the door already funded, so this tick is a plain voucher (no deposit, no chain).
    const config = new BatchSettlementEvmScheme({ address: door.address, signTypedData: async () => '0x' }, { salt: channelSalt(hostId) }).buildChannelConfig(accepted);
    assert.equal(config.salt, `0x${hostId}`);
    const channelId = computeChannelId(config, NETWORK).toLowerCase();
    const channelDir = mkdtempSync(join(tmpdir(), 'door-salt-'));
    await new FileClientChannelStorage({ directory: join(channelDir, hostId) }).set(channelId, { balance: '100000', chargedCumulativeAmount: '0' });
    const payer = doorPayer({ key: ('0x' + 'cd'.repeat(32)) as `0x${string}`, channelDir, depositFor: () => 'over_cap', atRisk: () => 0n });
    const offer = { hostId, payTo: PAY_TO } as Offer;
    const res = await payer.paidFetch(offer, PRICE)(g.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":0}' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(g.handled, [door.address.toLowerCase()]);
    assert.equal((await g.schemes.batch.getStorage().get(channelId))?.chargedCumulativeAmount, PRICE.toString(), 'the host charged the salted channel');
  } finally {
    g.close();
    fac.close();
  }
});


test('what undoTick relies on: when a deposit tick\'s settlement fails after the handler answered 200, the response finishes with a refusal and the handler\'s res.locals intact', async () => {
  // The stub facilitator verifies anything and settles nothing (its answer to /settle carries no success).
  const fac = await facilitator();
  const cfg: X402Config = { payTo: PAY_TO, network: NETWORK, facilitatorUrl: fac.url, claimKey: CLAIM_KEY, channelDir: join(mkdtempSync(join(tmpdir(), 'host-x402-')), 'channels') };
  const finished: Array<{ status: number; marker: unknown }> = [];
  let handled = 0;
  const app = express();
  app.use(express.json());
  app.post(
    '/v1/leases/:id/ticks',
    (_req, res, next) => {
      res.once('finish', () => void finished.push({ status: res.statusCode, marker: res.locals.tickBefore }));
      next();
    },
    hostTickGate(cfg, () => PRICE, buildSchemes(cfg), () => door.address),
    (_req, res) => {
      handled++;
      res.locals.tickBefore = 'the lease before';
      res.json({ paidIntervals: 1 });
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/leases/${LEASE}/ticks`;
  try {
    // The door's real client with no channel yet: its first payment carries a deposit, as on 2026-12-06.
    const hostId = 'ab'.repeat(32);
    const deposits: bigint[] = [];
    const payer = doorPayer({
      key: ('0x' + 'cd'.repeat(32)) as `0x${string}`, channelDir: mkdtempSync(join(tmpdir(), 'door-deposit-')),
      depositFor: () => 500_000n, atRisk: () => 0n, onDeposit: (_h, _c, amount) => void deposits.push(amount),
    });
    const res = await payer.paidFetch({ hostId, payTo: PAY_TO } as Offer, PRICE)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":0}' });
    const text = await res.text();
    assert.deepEqual(deposits, [500_000n], 'the tick carried a deposit');
    assert.ok(fac.calls.includes('/settle'), `the facilitator was asked to settle: ${fac.calls.join(' ')}`);
    assert.equal(handled, 1, 'the handler ran: the payment verified');
    assert.ok(res.status >= 400, `the door is refused, got ${res.status} ${text}`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(finished.filter((f) => f.marker !== undefined).length, 1);
    const f = finished.find((x) => x.marker !== undefined)!;
    assert.ok(f.status >= 400, `finish sees the refusal, got ${f.status}`);
    assert.equal(f.marker, 'the lease before');
  } finally {
    server.close();
    fac.close();
  }
});

test('what undoTick relies on when the door has stopped waiting: the gate resolves with the refusal, though the response never finishes', async () => {
  let asked!: () => void;
  const settling = new Promise<void>((r) => (asked = r));
  let gone!: () => void;
  const dropped = new Promise<void>((r) => (gone = r));
  const fac = await facilitator('100000', dropped);
  const cfg: X402Config = { payTo: PAY_TO, network: NETWORK, facilitatorUrl: fac.url, claimKey: CLAIM_KEY, channelDir: join(mkdtempSync(join(tmpdir(), 'host-x402-')), 'channels') };
  const gate = hostTickGate(cfg, () => PRICE, buildSchemes(cfg), () => door.address);
  let finished = false;
  let resolved: number | undefined;
  const app = express();
  app.use(express.json());
  app.post(
    '/v1/leases/:id/ticks',
    async (req, res, next) => {
      // The unpaid challenge that comes first finishes; only the paid request, which the handler answered, counts.
      res.once('finish', () => void (finished ||= res.locals.handled === true));
      await gate(req, res, next);
      if (res.locals.handled === true) resolved = res.statusCode;
    },
    (_req, res) => {
      res.locals.handled = true;
      res.json({ paidIntervals: 1 });
      asked();
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/leases/${LEASE}/ticks`;
  try {
    const payer = doorPayer({
      key: ('0x' + 'cd'.repeat(32)) as `0x${string}`, channelDir: mkdtempSync(join(tmpdir(), 'door-deposit-')),
      depositFor: () => 500_000n, atRisk: () => 0n,
    });
    const ac = new AbortController();
    const sent = payer.paidFetch({ hostId: 'ab'.repeat(32), payTo: PAY_TO } as Offer, PRICE)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"index":0}', signal: ac.signal }).then(
      () => assert.fail('the door had stopped waiting'),
      (e: unknown) => assert.equal((e as Error).name, 'AbortError'),
    );
    await settling;
    // The door's send timed out while the facilitator was settling: it drops the request.
    ac.abort();
    await sent;
    await new Promise((r) => setTimeout(r, 20));
    gone();
    for (let i = 0; i < 100 && resolved === undefined; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(fac.calls.includes('/settle'), `the facilitator was asked to settle: ${fac.calls.join(' ')}`);
    assert.ok(resolved !== undefined && resolved >= 400, `the gate resolves with the refusal, got ${resolved}`);
    assert.equal(finished, false, "the refusal went to a closed socket: 'finish' never comes");
  } finally {
    server.close();
    fac.close();
  }
});

test('kind 10 in charge: a tick the program gives no yes to is answered 500 before the gate settles, so the door\'s voucher is never settled; with its yes it is', async () => {
  const fac = await facilitator();
  const dirs: string[] = [];
  const run = async (program: string) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'host-paid-gate-'));
    dirs.push(dataDir);
    const cfg: X402Config = { payTo: PAY_TO, network: NETWORK, facilitatorUrl: fac.url, claimKey: CLAIM_KEY, channelDir: join(dataDir, 'channels') };
    const schemes = buildSchemes(cfg);
    const paid = ServiceCore.create({ service: 'charter-host', dataDir, rules: [PAID], env: { CHARTER_CORE_PAID: 'on' }, held: PAID_HELD, waitMs: 1000, answerMs: 1000, log: () => undefined, ...nodeProgram(program) })!;
    const store = new LeaseStore();
    const offer = { id: 'o1', intervalSeconds: 30, tickPrice: PRICE } as Offer;
    store.put(onBooted(newLease(LEASE, offer, { image: 'charter-job-fetch', args: {} }, Date.now()), Date.now()));
    const started: string[] = [];
    const runner = { start: async (id: string) => void started.push(id), writePaidThrough: async () => undefined, stop: async () => undefined } as unknown as Runner;
    const origin = 'https://host.example';
    const app = hostHttpApp({ store, runner, offer, now: Date.now, log: () => undefined, paid, door: () => door.address, origin: () => origin, offerJson: () => ({}), tickGate: hostTickGate(cfg, () => PRICE, schemes, () => door.address) });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const path = `/v1/leases/${LEASE}/ticks`;
    const send = async (headers: Record<string, string> = {}) => {
      const auth = await signDoorRequest(door, origin, 'POST', path, '{"index":0}', Date.now());
      return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers }, body: '{"index":0}' });
    };
    try {
      const challenge = await send();
      assert.equal(challenge.status, 402);
      const v = await voucher(unb64<Required>(challenge.headers.get('payment-required')!), door, PRICE);
      const settlesBefore = fac.calls.filter((c) => c.startsWith('/settle')).length;
      const res = await send({ 'payment-signature': v.header });
      return {
        status: res.status, body: await res.json(), started, lease: store.get(LEASE)!,
        settles: fac.calls.filter((c) => c.startsWith('/settle')).length - settlesBefore,
        charged: (await schemes.batch.getStorage().get(v.channelId))?.chargedCumulativeAmount,
      };
    } finally {
      server.close();
      paid.stop();
    }
  };
  try {
    const held = await run(FAKE_CORE.replace("' until ' + (from + interval * rate)", "' until ' + (from + interval * rate + 1n)"));
    assert.deepEqual([held.status, held.body], [500, { error: 'internal' }]);
    assert.equal(held.settles, 0, 'the facilitator was never asked to settle');
    assert.equal(held.charged ?? '0', '0', 'nothing charged on the door\'s channel');
    assert.equal(held.lease.paidIntervals, 0);
    assert.equal(held.lease.state, 'awaiting_first_tick');
    assert.deepEqual(held.started, []);

    const yes = await run(FAKE_CORE);
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal(yes.charged, PRICE.toString(), 'settled: the door\'s channel is charged the tick');
    assert.equal(yes.lease.paidIntervals, 1);
    assert.deepEqual(yes.started, [LEASE]);
  } finally {
    fac.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
