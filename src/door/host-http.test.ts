// The door's HostApi over HTTPS against the real host app (hostHttpApp) on a loopback port. A tick is paid
// through the host's `tickGate`: `stubGate` (no payment asked), or a gate in this file that answers a crafted
// x402 402 and records what the door sent back. No chain, no facilitator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { BatchSettlementEvmScheme, computeChannelId } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { privateKeyToAccount } from 'viem/accounts';
import { signDoorRequest } from '../door-auth.js';
import { MIN_SEND_MS, SendTimeoutError } from '../errors.js';
import { hostHttpApp } from '../host/http.js';
import type { Runner } from '../host/runner.js';
import { LeaseStore, leasePrices } from '../host/store.js';
import { onJobExit } from '../lease.js';
import { HostError, type HostApi } from '../tenant/host-api.js';
import type { JobSpec, Offer } from '../types.js';
import { BASE_USDC, type Gate } from '../x402/seller.js';
import { stubGate } from './x402.js';
import { CapitalCapError, channelSalt, DepositPendingError, DepositTimeoutError, doorPayer, NotCheckedError, httpHostApi, DOOR_MAX_TIMEOUT_SECONDS, MAX_OUTPUT_PARTS, PENDING_CHECK_MS, paysOnly, UnexpectedPaymentError, type DepositFor, type DoorPayer, type ReadContract } from './host-http.js';
import { CapitalBook } from './capital.js';
import { CORE_PROGRAM, CORE_DIFFERS_FILE, CoreShadow, type DepositCore, type RiskCore, type RangesCore } from './core-shadow.js';
import { depositVerdict, type DepositQuestion } from './deposit-rule.js';
import { DoorLedger } from './ledger.js';
import { doorApp } from './server.js';
import { coreRunsHere, FAKE_CORE, nodeProgram } from './test-core.js';
import { HostQueue } from './host-queue.js';
import { capitalAllocator, reapChannels } from './hosts.js';
import { listedRegistry } from '../tenant/test-host.js';

const T0 = 1_700_000_000_000;
const KEY = ('0x' + '11'.repeat(32)) as `0x${string}`;
const DOOR = privateKeyToAccount(KEY);
const HOST_ID = 'ab'.repeat(32);
const PAY_TO = '0x' + '3'.repeat(40) as `0x${string}`;
const AUTHORIZER = '0x' + '4'.repeat(40);
const PRICE = 5000n;
const JOB: JobSpec = { image: 'charter-job-fetch', args: { URLS: 'https://example.com' } };

const offerAt = (url: string): Offer => ({
  id: 'o1', cpu: 1, memoryMiB: 1024, intervalSeconds: 30,
  firstTickGraceSeconds: 90, tickPrice: PRICE, openPrice: 0n, statusPrice: 0n, images: ['charter-job-fetch'], hiddenHost: false,
  hiddenEgress: false, expiresAt: 0, hostId: HOST_ID, url, payTo: PAY_TO,
});

/** What a host's batch-settlement 402 asks for one tick, exactly as the door accepts it. */
const ASK: PaymentRequirements = {
  scheme: 'batch-settlement', network: 'eip155:8453', asset: BASE_USDC, amount: String(PRICE), payTo: PAY_TO, maxTimeoutSeconds: 300,
  extra: { receiverAuthorizer: AUTHORIZER, withdrawDelay: 3600, name: 'USD Coin', version: '2' },
};

function fakeRunner(output: Buffer = Buffer.alloc(0)): Runner {
  return {
    create: async () => undefined, start: async () => undefined, exited: async () => 0, stop: async () => undefined,
    output: async () => output, alive: async () => true, ready: async () => true,
    ensureHome: async () => ({ homeId: '', port: 0, createdAt: 0, paidOnce: false }),
    publishHome: async () => undefined, retireHome: async () => undefined, homeAccess: async () => null,
    removeHome: async () => undefined, writePaidThrough: async () => undefined,
  };
}

/**
 * A tick gate that asks for `asks` in a 402, as an x402 server does, and lets a request carrying a payment
 * through to the tick handler. `paid` holds each payment payload it received; `seen` counts every request.
 * `settle`: answer a success PAYMENT-RESPONSE charging PRICE (cumulative from `charged`), on a 2xx only as
 * the real middleware does, or on any status. `answer`: the gate answers a paid request with this status itself.
 */
function challengeGate(asks: PaymentRequirements[], o: { settle?: 'on2xx' | 'always'; charged?: bigint; answer?: number } = {}) {
  const seen: Array<{ paid: boolean }> = [];
  const paid: Array<{ payload: Record<string, unknown> }> = [];
  let charged = o.charged ?? 0n;
  const gate: Gate = async (req, res, next) => {
    const header = req.get('payment-signature') ?? req.get('x-payment');
    seen.push({ paid: header !== undefined });
    if (header === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: asks }));
      return void res.status(402).json({});
    }
    paid.push(decodePaymentSignatureHeader(header) as unknown as { payload: Record<string, unknown> });
    const settleNow = () => {
      charged += PRICE;
      const extra = { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: String(charged) } };
      res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }));
    };
    if (o.answer !== undefined) {
      if (o.settle === 'always') settleNow();
      return void res.status(o.answer).json({ error: 'boom' });
    }
    if (o.settle) {
      const end = res.end.bind(res);
      res.end = ((...a: unknown[]) => {
        if (o.settle === 'always' || (res.statusCode >= 200 && res.statusCode < 300)) settleNow();
        return (end as (...x: unknown[]) => typeof res)(...a);
      }) as typeof res.end;
    }
    next();
  };
  return { gate, seen, paid };
}

/** The channel id the door's client derives from ASK for a host (its salt is the hostId). */
function askChannelId(hostId = HOST_ID): string {
  const config = new BatchSettlementEvmScheme({ address: DOOR.address, signTypedData: async () => '0x' }, { salt: channelSalt(hostId) }).buildChannelConfig(ASK);
  return computeChannelId(config, ASK.network).toLowerCase();
}

async function setup(tickGate: Gate = stubGate(() => PRICE), output?: Buffer) {
  const store = new LeaseStore();
  let base = '';
  const app = hostHttpApp({
    store, runner: fakeRunner(output), offer: offerAt('https://unused'), maxLeases: 8, now: () => T0, log: () => undefined,
    door: () => DOOR.address, origin: () => base, tickGate, offerJson: () => ({}),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((res) => server.once('listening', res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channelDir = mkdtempSync(join(tmpdir(), 'door-host-http-'));
  const offer = offerAt(base);
  type DepositHook = (hostId: string, channelId: string, amount: bigint) => void;
  const payerFor = (o: { depositFor?: DepositFor; atRisk?: (hostId: string) => bigint; onDeposit?: DepositHook; onDepositLapsed?: DepositHook; readContract?: ReadContract; now?: () => number; core?: CoreShadow; ranges?: RangesCore; risks?: RiskCore; deposits?: DepositCore } = {}) =>
    doorPayer({
      key: KEY, channelDir, depositFor: o.depositFor ?? (() => 500_000n), atRisk: o.atRisk ?? (() => 0n),
      ...(o.onDeposit ? { onDeposit: o.onDeposit } : {}), ...(o.onDepositLapsed ? { onDepositLapsed: o.onDepositLapsed } : {}), ...(o.readContract ? { readContract: o.readContract } : {}), ...(o.now ? { now: o.now } : {}), ...(o.core ? { core: o.core } : {}),
      ...(o.ranges ? { ranges: o.ranges } : {}), ...(o.deposits ? { deposits: o.deposits } : {}), ...(o.risks ? { risks: o.risks } : {}),
    });
  const apiFor = (o: { depositFor?: DepositFor; timeoutMs?: number; depositTimeoutMs?: number; payer?: DoorPayer; hostId?: string } = {}) =>
    httpHostApi(o.hostId ? { ...offer, hostId: o.hostId } : offer, {
      payer: o.payer ?? payerFor(o.depositFor ? { depositFor: o.depositFor } : {}),
      queue: new HostQueue(), now: () => T0, ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
      ...(o.depositTimeoutMs === undefined ? {} : { depositTimeoutMs: o.depositTimeoutMs }),
    });
  const done = () => {
    server.closeAllConnections();
    server.close();
  };
  return { store, offer, channelDir, apiFor, payerFor, done };
}

test('open, tick, status, output round-trip through httpHostApi', async () => {
  const t = await setup(challengeGate([ASK], { settle: 'on2xx' }).gate, Buffer.from('hello world'));
  try {
    const api = t.apiFor();
    const open = await api.open(JOB);
    assert.equal(open.state, 'awaiting_first_tick');
    assert.match(open.leaseId, /^[0-9a-f]{32}$/);

    assert.deepEqual(await api.tick(open.leaseId, 0), { paidIntervals: 1, paidThrough: T0 + 30_000, duplicate: false });

    const lease = await api.status(open.leaseId);
    assert.equal(lease.id, open.leaseId);
    assert.equal(lease.state, 'running');

    t.store.put(onJobExit(t.store.get(open.leaseId)!, 1));
    const part = await api.outputPart(open.leaseId, 0);
    assert.equal(part.part, 0);
    assert.equal((await api.output(open.leaseId)).toString(), 'hello world');

    await assert.rejects(api.status('f'.repeat(32)), (e: unknown) => e instanceof HostError && e.status === 404 && e.error === 'not_found');
    assert.equal(api.spent(), PRICE, 'only the tick is paid');
  } finally {
    t.done();
  }
});

test('spent counts the tick price once per answered tick', async () => {
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const t = await setup(g.gate);
  try {
    const api = t.apiFor();
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.equal(api.spent(), PRICE);
    await api.tick(leaseId, 1);
    assert.equal(api.spent(), 2n * PRICE);
    // Already counted as spent: never sent again, and nothing more is spent.
    await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof HostError && e.error === 'duplicate');
    assert.equal(g.paid.length, 2, 'the repeat signed nothing');
    assert.equal(api.spent(), 2n * PRICE);
    // A 404 refused before the 402 payment gate signs nothing and costs the door nothing.
    await assert.rejects(api.tick('e'.repeat(32), 0), (e: unknown) => e instanceof HostError && e.status === 404);
    assert.equal(api.spent(), 2n * PRICE);
    // A non-2xx answer after a signed voucher was sent still counts as spent (the host holds a claimable voucher)
    // and marks the index so it is never signed again.
    await assert.rejects(api.tick(leaseId, 5), (e: unknown) => e instanceof HostError && e.status === 409);
    assert.equal(api.spent(), 3n * PRICE);
    await assert.rejects(api.tick(leaseId, 5), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'duplicate');
    assert.equal(g.paid.length, 3, 'the retry signed nothing');
  } finally {
    t.done();
  }
});

test('a host that settles and answers non-2xx: spent is what the channel moved, and the index is never re-sent', async () => {
  const g = challengeGate([ASK], { settle: 'always', answer: 500 });
  const t = await setup(g.gate);
  try {
    const api = t.apiFor();
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500 && e.error === 'boom');
    assert.equal(api.spent(), PRICE, 'the host charged the channel, so the door spent it');
    assert.equal(g.paid.length, 1);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'duplicate');
    assert.equal(g.paid.length, 1, 'the retry signed nothing');
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('a tick that times out counts as spent: it may have been paid', async () => {
  let release!: () => void;
  const hung = new Promise<void>((r) => (release = r));
  const t = await setup(async (_req, _res, next) => {
    await hung;
    next();
  });
  try {
    const api = t.apiFor({ timeoutMs: 100 });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof SendTimeoutError);
    assert.equal(api.spent(), PRICE);
  } finally {
    release();
    t.done();
  }
});

test('a 402 asking more than the snapshot, another payTo, network, asset or exact is refused unexpected_payment and nothing is signed', async () => {
  const keep = paysOnly({ payTo: PAY_TO }, PRICE);
  const variants: Array<[string, PaymentRequirements]> = [
    ['more than the snapshot', { ...ASK, amount: String(PRICE + 1n) }],
    ['zero', { ...ASK, amount: '0' }],
    ['not a whole number', { ...ASK, amount: '5000.0' }],
    ['another payTo', { ...ASK, payTo: '0x' + '9'.repeat(40) }],
    ['another network', { ...ASK, network: 'eip155:84532' }],
    ['another asset', { ...ASK, asset: '0x' + '5'.repeat(40) }],
    ['exact', { ...ASK, scheme: 'exact' }],
    ['a withdrawDelay over one day', { ...ASK, extra: { ...ASK.extra, withdrawDelay: 86_401 } }],
    ['a withdrawDelay that is not a number', { ...ASK, extra: { ...ASK.extra, withdrawDelay: '60' } }],
    ['a Permit2 deposit', { ...ASK, extra: { ...ASK.extra, assetTransferMethod: 'permit2' } }],
    ['a maxTimeoutSeconds over DOOR_MAX_TIMEOUT_SECONDS', { ...ASK, maxTimeoutSeconds: DOOR_MAX_TIMEOUT_SECONDS + 1 }],
    ['a maxTimeoutSeconds that is not a number', { ...ASK, maxTimeoutSeconds: '300' as unknown as number }],
  ];
  for (const [why, r] of variants) assert.deepEqual(keep(2, [r]), [], why);
  const oneDay = { ...ASK, extra: { ...ASK.extra, withdrawDelay: 86_400 } };
  const cut = { ...ASK, amount: String(PRICE - 1n) };
  const upper = { ...ASK, payTo: PAY_TO.toUpperCase().replace('0X', '0x'), asset: BASE_USDC.toLowerCase() };
  assert.deepEqual(keep(2, [ASK, cut, oneDay, upper]), [ASK, cut, oneDay, upper], 'asks up to the snapshot are kept; addresses compare case-insensitively');
  const longest = { ...ASK, maxTimeoutSeconds: 300 };
  assert.equal(DOOR_MAX_TIMEOUT_SECONDS, 300);
  assert.deepEqual(keep(2, [longest]), [longest], 'a maxTimeoutSeconds of 300 is kept');
  assert.deepEqual(keep(2, [variants[0]![1], ASK]), [ASK], 'only the matching entry of several is kept');

  // End to end: a host whose 402 asks for another payTo gets nothing signed and the door spends nothing.
  for (const [why, r] of variants) {
    const g = challengeGate([r]);
    const t = await setup(g.gate);
    try {
      const api = t.apiFor();
      const { leaseId } = await api.open(JOB);
      await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment', why);
      assert.deepEqual(g.seen, [{ paid: false }], `${why}: no payment was sent`);
      assert.equal(api.spent(), 0n, why);
    } finally {
      t.done();
    }
  }
  // The payer's fetch on its own throws UnexpectedPaymentError.
  const g = challengeGate([variants[3]![1]]);
  const t = await setup(g.gate);
  try {
    const api = t.apiFor();
    const { leaseId } = await api.open(JOB);
    const pay = doorPayer({ key: KEY, channelDir: t.channelDir, depositFor: () => 500_000n, atRisk: () => 0n }).paidFetch(t.offer, PRICE);
    const path = `/v1/leases/${leaseId}/ticks`;
    const body = JSON.stringify({ index: 0 });
    const headers = { ...(await signDoorRequest(DOOR, t.offer.url, 'POST', path, body, T0)), 'content-type': 'application/json' };
    await assert.rejects(pay(t.offer.url + path, { method: 'POST', headers, body }), (e: unknown) => e instanceof UnexpectedPaymentError);
    assert.deepEqual(g.seen, [{ paid: false }]);
  } finally {
    t.done();
  }
});

test('channel state reloads from disk', async () => {
  // The channel this host's 402 names, as the door's client derives it.
  const channelId = askChannelId();
  const g = challengeGate([ASK], { settle: 'on2xx', charged: 35_000n });
  const t = await setup(g.gate);
  try {
    // The library's own storage, where the door keeps this host's channel: 35000 charged of 500000 deposited.
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    await storage.set(channelId, { chargedCumulativeAmount: '35000', balance: '500000' });

    const first = t.apiFor();
    const { leaseId } = await first.open(JOB);
    await first.tick(leaseId, 0);
    // A restarted door: a new payer on the same directory continues the cumulative amount.
    await t.apiFor().tick(leaseId, 1);

    const vouchers = g.paid.map((p) => ({ type: p.payload.type, max: (p.payload.voucher as { maxClaimableAmount: string }).maxClaimableAmount }));
    assert.deepEqual(vouchers, [{ type: 'voucher', max: '40000' }, { type: 'voucher', max: '45000' }]);
    assert.equal((await storage.get(channelId))?.chargedCumulativeAmount, '45000');
  } finally {
    t.done();
  }
});

test('depositFor over_cap throws CapitalCapError before any request', async () => {
  const g = challengeGate([ASK]);
  const t = await setup(g.gate);
  try {
    const asked: string[] = [];
    const api = t.apiFor({ depositFor: (id) => (asked.push(id), 'over_cap') });
    const { leaseId } = await api.open(JOB);
    // No channel yet: the deposit is known to be needed, so nothing is sent at all.
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof CapitalCapError);
    assert.deepEqual(g.seen, []);
    assert.deepEqual(asked, [HOST_ID]);
    assert.equal(api.spent(), 0n);

    // A channel too low for this tick needs a top-up: refused before anything is signed.
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    await storage.set(askChannelId(), { chargedCumulativeAmount: '100000', balance: '100000' });
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof CapitalCapError);
    assert.deepEqual(g.seen, [{ paid: false }], 'only the unpaid request that drew the 402');
    assert.equal(api.spent(), 0n);
  } finally {
    t.done();
  }
});

test('depositFor below what the channel needs throws CapitalCapError: never raised to the minimum', async () => {
  const g = challengeGate([ASK]);
  const t = await setup(g.gate);
  try {
    const api = t.apiFor({ depositFor: () => PRICE - 1n });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof CapitalCapError);
    assert.deepEqual(g.seen, [{ paid: false }], 'nothing was signed');
    assert.equal(api.spent(), 0n);
  } finally {
    t.done();
  }
});

test('a first tick deposits exactly what depositFor allows', async () => {
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const t = await setup(g.gate);
  try {
    const deposits: Array<[string, string, bigint]> = [];
    const payer = t.payerFor({ depositFor: () => 300_000n, onDeposit: (...a) => void deposits.push(a) });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.equal(g.paid.length, 1);
    assert.equal(g.paid[0]!.payload.type, 'deposit');
    assert.equal((g.paid[0]!.payload.deposit as { amount: string }).amount, '300000');
    assert.deepEqual(deposits, [[HOST_ID, askChannelId(), 300_000n]]);
    assert.equal(api.spent(), PRICE);
    // The settle put the deposit in the record, so it is not pending: the next tick is a plain voucher.
    await api.tick(leaseId, 1);
    assert.equal(g.paid[1]!.payload.type, 'voucher');
  } finally {
    t.done();
  }
});

test('a paid tick keeps its channel config on disk, so the door can withdraw the channel later', async () => {
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const t = await setup(g.gate);
  try {
    const payer = t.payerFor();
    assert.deepEqual(await payer.channels(HOST_ID), [], 'no channel yet');
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    await api.tick(leaseId, 1);
    const sent = g.paid[0]!.payload.channelConfig as Record<string, unknown>;
    const want = [{ channelId: askChannelId(), config: sent, balance: 500_000n, charged: 2n * PRICE }];
    assert.equal((sent.receiver as string).toLowerCase(), PAY_TO.toLowerCase());
    assert.deepEqual(await payer.channels(HOST_ID), want);
    assert.deepEqual(await t.payerFor().channels(HOST_ID), want, 'a restarted door reads it back');
    assert.equal(payer.chargedNow(HOST_ID), 2n * PRICE, 'the synchronous read the allocator uses');
    assert.equal(payer.chargedNow(HOST_ID), await payer.charged(HOST_ID));
    assert.equal(t.payerFor().chargedNow('cd'.repeat(32)), 0n, 'a host with no channel has charged nothing');
  } finally {
    t.done();
  }
});

test('R11: two hosts sharing one payTo get different channels, and dropping one never touches the other\'s', async () => {
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const t = await setup(g.gate);
  try {
    const payer = t.payerFor();
    const B = 'cd'.repeat(32);
    const apiA = t.apiFor({ payer });
    const apiB = httpHostApi({ ...t.offer, hostId: B }, { payer, queue: new HostQueue(), now: () => T0 });
    // The host app serves one lease at a time: B's payment pays the next tick of the same lease.
    const { leaseId } = await apiA.open(JOB);
    await apiA.tick(leaseId, 0);
    await apiB.tick(leaseId, 1);
    const sent = g.paid.map((p) => (p.payload.voucher as { channelId: string }).channelId.toLowerCase());
    assert.deepEqual(sent, [askChannelId(HOST_ID), askChannelId(B)]);
    assert.notEqual(sent[0], sent[1], 'same payTo, receiver authorizer and delay: still two channels');
    assert.equal((g.paid[1]!.payload.channelConfig as { salt: string }).salt, `0x${B}`);
    const [a] = await payer.channels(HOST_ID);
    const [b] = await payer.channels(B);
    assert.equal(a!.channelId, sent[0]);
    assert.equal(b!.channelId, sent[1]);

    // B is dropped: the reaper withdraws B's channel and never writes to A's.
    const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')), [HOST_ID, B]);
    for (let i = 1; i <= 3; i++) registry.probeResult(B, false, T0 + i);
    const writes: string[] = [];
    await reapChannels({
      registry, payer,
      chain: {
        state: async () => ({ balance: 500_000n, totalClaimed: 0n, withdrawInitiatedAt: 0 }),
        initiateWithdraw: async (c) => void writes.push(c.channelId),
        finalizeWithdraw: async (c) => void writes.push(`finalize ${c.channelId}`),
      },
      capital: { locked: () => 0n, withdrawn: () => undefined },
      lastLeaseAt: () => T0, ticking: () => false, now: () => T0 + 60_000, log: () => undefined,
    });
    assert.deepEqual(writes, [sent[1]]);
  } finally {
    t.done();
  }
});

test('a deposit tick that fails leaves the deposit pending: no second deposit is signed', async () => {
  const g = challengeGate([ASK], { answer: 500 });
  const t = await setup(g.gate);
  try {
    const deposits: Array<[string, string, bigint]> = [];
    const payer = t.payerFor({ onDeposit: (...a) => void deposits.push(a) });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(api.spent(), 0n, 'nothing settled, so the record did not move');
    assert.deepEqual(deposits, [[HOST_ID, askChannelId(), 500_000n]]);
    assert.equal(g.seen.length, 2);

    // The signed deposit may be on chain: another is refused before any request.
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof DepositPendingError);
    assert.equal(g.seen.length, 2, 'no request sent');
    assert.equal(deposits.length, 1);

    // The door clears it (after a chain resync): the next tick deposits again.
    payer.clearPendingDeposit(HOST_ID);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(deposits.length, 2);

    // A record that shows the deposit clears it too: the next payment is a voucher on that balance.
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    await storage.set(askChannelId(), { chargedCumulativeAmount: '0', balance: '500000' });
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(g.paid.at(-1)!.payload.type, 'voucher');
    assert.equal(deposits.length, 2);
  } finally {
    t.done();
  }
});

/** A Base reader that answers `channels(id)` from `chain`, counting each read. */
function fakeChain(chain: Map<string, [bigint, bigint]>) {
  const reads: string[] = [];
  const readContract: ReadContract = async (args) => {
    assert.equal(args.functionName, 'channels');
    const id = String(args.args?.[0]).toLowerCase();
    reads.push(id);
    return chain.get(id) ?? [0n, 0n];
  };
  return { readContract, reads };
}

test('R5: with a chain reader, a pending deposit the chain shows is cleared and the record takes the chain balance', async () => {
  const g = challengeGate([ASK], { answer: 500 });
  const t = await setup(g.gate);
  try {
    const chain = new Map<string, [bigint, bigint]>();
    const c = fakeChain(chain);
    const clock = { t: Date.now() };
    const deposits: bigint[] = [];
    const lapsed: bigint[] = [];
    const payer = t.payerFor({
      readContract: c.readContract, now: () => clock.t, onDeposit: (_h, _c, a) => void deposits.push(a), onDepositLapsed: (_h, _c, a) => void lapsed.push(a),
    });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.deepEqual(deposits, [500_000n]);

    // Not on chain yet: still pending, and the chain is read at most once per PENDING_CHECK_MS.
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof DepositPendingError);
    const reads = c.reads.length;
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof DepositPendingError);
    assert.equal(c.reads.length, reads, 'no second read inside the window');

    // The deposit landed although its answer was lost: the next look clears it, and the tick is a voucher.
    chain.set(askChannelId(), [500_000n, 0n]);
    clock.t += PENDING_CHECK_MS;
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(g.paid.at(-1)!.payload.type, 'voucher');
    assert.deepEqual(deposits, [500_000n], 'no second deposit');
    // Long after its authorization lapsed, a deposit that landed is never released.
    clock.t += 3_600_000;
    const { leaseId: leaseId2 } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId2, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.deepEqual(lapsed, [], 'a landed deposit stays locked');
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    assert.equal((await storage.get(askChannelId()))?.balance, '500000');
  } finally {
    t.done();
  }
});

test('R5/R8: a pending deposit the chain never shows is cleared once its authorization has lapsed, and its capital released', async () => {
  const g = challengeGate([ASK], { answer: 500 });
  const t = await setup(g.gate);
  try {
    const c = fakeChain(new Map());
    const clock = { t: Date.now() };
    const deposits: bigint[] = [];
    // The door's books: a cap that fits one 500000 deposit.
    const book = new CapitalBook(join(t.channelDir, 'capital.json'));
    const payer = t.payerFor({
      readContract: c.readContract, now: () => clock.t,
      depositFor: (id) => (book.locked(id) + 500_000n <= 500_000n ? 500_000n : 'over_cap'),
      onDeposit: (h, _c, a) => (deposits.push(a), book.deposited(h, a)),
      onDepositLapsed: (h, _c, a) => book.withdrawn(h, a),
    });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    const validBefore = Number(((g.paid[0]!.payload.deposit as { authorization: { erc3009Authorization: { validBefore: string } } }).authorization.erc3009Authorization.validBefore));
    clock.t = validBefore * 1000 - 1000;
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof DepositPendingError, 'still able to land');
    assert.equal(book.locked(HOST_ID), 500_000n);
    clock.t = validBefore * 1000 + PENDING_CHECK_MS;
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(deposits.length, 2, 'the lapsed deposit was released, so the next one fits the cap and is signed');
    assert.equal(book.locked(HOST_ID), 500_000n, 'only the live deposit is counted');
  } finally {
    t.done();
  }
});

test('R5: resyncAll brings every record up to the chain; charged may jump several ticks, never back', async () => {
  const t = await setup();
  try {
    const channelId = askChannelId();
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    await storage.set(channelId, { chargedCumulativeAmount: '35000', balance: '500000' });
    const chain = new Map<string, [bigint, bigint]>([[channelId, [600_000n, 50_000n]]]);
    const payer = t.payerFor({ readContract: fakeChain(chain).readContract });
    await payer.resyncAll();
    assert.deepEqual(await storage.get(channelId), { chargedCumulativeAmount: '50000', balance: '600000', totalClaimed: '50000' });
    assert.equal(await payer.charged(HOST_ID), 50_000n);
    chain.set(channelId, [600_000n, 10_000n]);
    await payer.resyncAll();
    assert.equal((await storage.get(channelId))?.chargedCumulativeAmount, '50000', 'a lower claimed amount never lowers charged');
    // Without a chain reader there is nothing to resync from.
    chain.set(channelId, [900_000n, 90_000n]);
    await t.payerFor().resyncAll();
    assert.equal((await storage.get(channelId))?.balance, '600000');
  } finally {
    t.done();
  }
});

test('R5: resyncAll rebuilds a missing client record when config/<channelId>.json exists after a lost first deposit', async () => {
  const t = await setup();
  try {
    const channelId = askChannelId();
    const cfgDir = join(t.channelDir, HOST_ID, 'config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, `${channelId}.json`), JSON.stringify({ channelId }));
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    assert.equal(await storage.get(channelId), undefined, 'no client record yet');
    const chain = new Map<string, [bigint, bigint]>([[channelId, [500_000n, 10_000n]]]);
    const payer = t.payerFor({ readContract: fakeChain(chain).readContract });
    await payer.resyncAll();
    assert.deepEqual(await storage.get(channelId), {
      balance: '500000',
      totalClaimed: '10000',
      chargedCumulativeAmount: '10000',
    });
  } finally {
    t.done();
  }
});

test('R5: resyncAll keeps going when one channel\'s chain read fails, instead of leaving every later host unresynced', async () => {
  const t = await setup();
  try {
    // Two hosts, each with one stale channel record. The chain read throws once (an RPC flake for
    // whichever channel is resynced first) and answers the rest, so the order readdir returns the
    // hosts in cannot change the verdict: exactly one record must still be resynced.
    const HOST2 = 'cd'.repeat(32);
    const records = [];
    for (const hostId of [HOST_ID, HOST2]) {
      const channelId = askChannelId(hostId);
      const storage = new FileClientChannelStorage({ directory: join(t.channelDir, hostId) });
      await storage.set(channelId, { chargedCumulativeAmount: '35000', balance: '500000' });
      records.push({ hostId, channelId, storage });
    }
    let calls = 0;
    const readContract: ReadContract = async (args) => {
      assert.equal(args.functionName, 'channels');
      calls += 1;
      if (calls === 1) throw new Error('rpc down');
      return [600_000n, 50_000n];
    };
    const payer = t.payerFor({ readContract });
    await assert.rejects(payer.resyncAll(), /rpc down/, 'the failed read is still reported');
    let updated = 0;
    for (const r of records) {
      const rec = await r.storage.get(r.channelId);
      if (rec?.balance === '600000' && rec?.chargedCumulativeAmount === '50000') updated += 1;
    }
    assert.equal(updated, 1, 'the channel whose read succeeded is resynced even though the other read failed');
  } finally {
    t.done();
  }
});

test('C2: the first deposit pins the host\'s channel config; a 402 naming another is refused while capital is at risk', async () => {
  const OTHER_AUTH = { ...ASK, extra: { ...ASK.extra, receiverAuthorizer: '0x' + '6'.repeat(40) } };
  const OTHER_DELAY = { ...ASK, extra: { ...ASK.extra, withdrawDelay: 7200 } };
  const OTHER_PAY_TO = '0x' + '7'.repeat(40) as `0x${string}`;
  let asks: PaymentRequirements[] = [ASK];
  const g = challengeGate([], { settle: 'on2xx' });
  const gate: Gate = async (req, res, next) => {
    if (!req.get('payment-signature')) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: asks }));
      return void res.status(402).json({});
    }
    return g.gate(req, res, next);
  };
  const t = await setup(gate);
  try {
    let risk = 0n;
    const deposits: string[] = [];
    const payer = t.payerFor({ atRisk: () => risk, onDeposit: (_h, c) => void deposits.push(c) });
    assert.equal(await payer.pinnedChannel(HOST_ID), undefined, 'nothing funded yet');
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.equal(await payer.pinnedChannel(HOST_ID), askChannelId());
    assert.equal(await t.payerFor().pinnedChannel(HOST_ID), askChannelId(), 'kept on disk');
    risk = 495_000n;
    const signed = g.paid.length;
    for (const [why, r] of [['another receiverAuthorizer', OTHER_AUTH], ['another withdrawDelay', OTHER_DELAY]] as const) {
      asks = [r];
      await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment', why);
    }
    // A host that changed its offer's payTo: a lease on the new offer names a new channel too.
    asks = [{ ...ASK, payTo: OTHER_PAY_TO }];
    const moved = httpHostApi({ ...t.offer, payTo: OTHER_PAY_TO }, { payer, queue: new HostQueue(), now: () => T0 });
    await assert.rejects(moved.tick(leaseId, 1), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment');
    assert.equal(g.paid.length, signed, 'nothing signed for another config');
    assert.deepEqual(deposits, [askChannelId()]);
    // The pinned config itself is still paid.
    asks = [ASK];
    await api.tick(leaseId, 1);
    assert.equal(g.paid.at(-1)!.payload.type, 'voucher');
    // Nothing at risk any more: the new config is paid, and it is pinned from its first deposit.
    risk = 0n;
    asks = [OTHER_AUTH];
    await api.tick(leaseId, 2);
    assert.equal(g.paid.at(-1)!.payload.type, 'deposit');
    const newId = (g.paid.at(-1)!.payload.voucher as { channelId: string }).channelId.toLowerCase();
    assert.notEqual(newId, askChannelId());
    assert.equal(await payer.pinnedChannel(HOST_ID), newId);
  } finally {
    t.done();
  }
});

test('I4: a channel the reaper asked to withdraw is not paid through (CapitalCapError, nothing signed) until the mark is cleared', async () => {
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const t = await setup(g.gate);
  try {
    const payer = t.payerFor();
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.deepEqual(await payer.withdrawing(HOST_ID), []);
    await payer.markWithdrawing(HOST_ID, askChannelId());
    assert.deepEqual(await t.payerFor().withdrawing(HOST_ID), [askChannelId()], 'kept on disk');
    const signed = g.paid.length;
    await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof CapitalCapError);
    assert.equal(g.paid.length, signed, 'nothing signed');
    assert.equal(api.spent(), PRICE);
    await payer.clearWithdrawing(HOST_ID, askChannelId());
    await api.tick(leaseId, 1);
    assert.equal(g.paid.length, signed + 1);
  } finally {
    t.done();
  }
});

test('I5: a tick that carries a deposit gets the longer budget, and timing out says it carried one', async () => {
  let release!: () => void;
  const hung = new Promise<void>((r) => (release = r));
  const g = challengeGate([ASK], { settle: 'on2xx' });
  // The 402 is answered at once; the paid request hangs until released.
  const gate: Gate = async (req, res, next) => {
    if (req.get('payment-signature')) await hung;
    return g.gate(req, res, next);
  };
  const t = await setup(gate);
  try {
    // The short budget is ample for the 402 and the signing on a busy machine: what is measured is the hung request.
    const api = t.apiFor({ timeoutMs: 1000, depositTimeoutMs: 2000 });
    const { leaseId } = await api.open(JOB);
    const start = Date.now();
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof DepositTimeoutError && e instanceof SendTimeoutError);
    assert.ok(Date.now() - start >= 1950, `waited ${Date.now() - start} ms, past the 1000 ms budget`);
    assert.equal(api.spent(), PRICE, 'it may have been paid');
  } finally {
    release();
    t.done();
  }
});

test('I5: a voucher tick keeps the short budget and times out as a plain SendTimeoutError', async () => {
  let release!: () => void;
  const hung = new Promise<void>((r) => (release = r));
  let hang = false;
  const g = challengeGate([ASK], { settle: 'on2xx' });
  const gate: Gate = async (req, res, next) => {
    if (hang && req.get('payment-signature')) await hung;
    return g.gate(req, res, next);
  };
  const t = await setup(gate);
  try {
    const api = t.apiFor({ timeoutMs: 150, depositTimeoutMs: 2000 });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    hang = true;
    const start = Date.now();
    await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof SendTimeoutError && !(e instanceof DepositTimeoutError));
    assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
  } finally {
    release();
    t.done();
  }
});

test('output reads stop at MAX_OUTPUT_PARTS', async () => {
  const t = await setup();
  try {
    const api = t.apiFor();
    await assert.rejects(api.outputPart('a'.repeat(32), MAX_OUTPUT_PARTS), (e: unknown) => e instanceof HostError && e.status === 404);
  } finally {
    t.done();
  }
});

test('web: the door turns a lease\'s web address off and on at its host, signed like every other call', async () => {
  const t = await setup();
  try {
    const api = t.apiFor();
    const { leaseId } = await api.open(JOB);
    await api.web!(leaseId, false);
    assert.equal(t.store.get(leaseId)!.job.args.WEB, '0');
    await api.web!(leaseId, true);
    assert.equal('WEB' in t.store.get(leaseId)!.job.args, false);
    await api.web!(leaseId, 'static');
    assert.equal(t.store.get(leaseId)!.job.args.WEB, 'static');
    await assert.rejects(api.web!('f'.repeat(32), false), (e: unknown) => e instanceof HostError && e.status === 404);
  } finally {
    t.done();
  }
});

test('a tick whose settlement the host\'s facilitator refused names the facilitator\'s reason, not "unknown"', async () => {
  // As the x402 middleware answers a failed settlement: 402, an empty body, the reason in PAYMENT-RESPONSE.
  const gate: Gate = async (req, res) => {
    if (req.get('payment-signature') === undefined && req.get('x-payment') === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [ASK] }));
      return void res.status(402).json({});
    }
    res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: false, errorReason: 'deposit_transaction_failed', transaction: '', network: 'eip155:8453' }));
    res.status(402).json({});
  };
  const t = await setup(gate);
  try {
    const api = t.apiFor();
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'deposit_transaction_failed');
  } finally {
    t.done();
  }
});

test('after a host cuts its tick price, an open lease\'s next tick pays the lower ask instead of refusing unexpected_payment', async () => {
  const store = new LeaseStore();
  let currentPrice = PRICE;
  const priceOf = leasePrices(store, () => currentPrice);
  let charged = 0n;
  const gate: Gate = async (req, res, next) => {
    const id = /^\/v1\/leases\/([^/]+)\/ticks$/.exec(req.path)?.[1] ?? '';
    const ask = priceOf(id);
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [{ ...ASK, amount: String(ask) }] }));
      return void res.status(402).json({});
    }
    const end = res.end.bind(res);
    res.end = ((...a: unknown[]) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        charged += ask;
        const extra = { chargedAmount: String(ask), channelState: { chargedCumulativeAmount: String(charged) } };
        res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }));
      }
      return (end as (...x: unknown[]) => typeof res)(...a);
    }) as typeof res.end;
    next();
  };
  let base = '';
  const app = hostHttpApp({
    store, runner: fakeRunner(), offer: offerAt('https://unused'), now: () => T0, log: () => undefined,
    door: () => DOOR.address, origin: () => base, tickGate: gate, offerJson: () => ({}),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((res) => server.once('listening', res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channelDir = mkdtempSync(join(tmpdir(), 'door-host-http-cut-'));
  try {
    const payer = doorPayer({ key: KEY, channelDir, depositFor: () => 500_000n, atRisk: () => 0n });
    const api = httpHostApi(offerAt(base), { payer, queue: new HostQueue(), now: () => T0 });
    const { leaseId } = await api.open(JOB);

    assert.equal((await api.tick(leaseId, 0)).paidIntervals, 1);
    assert.equal(api.spent(), PRICE);

    // Host lowers CHARTER_TICK_PRICE: leasePrices asks the lower price and the door pays it.
    const cutPrice = 3000n;
    currentPrice = cutPrice;
    assert.equal((await api.tick(leaseId, 1)).paidIntervals, 2);
    assert.equal(api.spent(), PRICE + cutPrice);

    // Host raises CHARTER_TICK_PRICE above the open price: leasePrices holds the open price.
    currentPrice = PRICE + 2000n;
    assert.equal((await api.tick(leaseId, 2)).paidIntervals, 3);
    assert.equal(api.spent(), PRICE + cutPrice + PRICE);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

const MISMATCH = 'invalid_batch_settlement_evm_cumulative_amount_mismatch';
interface SentVoucher { maxClaimableAmount: string; signature: string }
const voucherOf = (p: { payload: Record<string, unknown> }): SentVoucher => p.payload.voucher as SentVoucher;

/**
 * A host's payment gate that keeps its own count of what the door owes it. `act(n, v)` says what it does with
 * the n-th paid request: 'settle' charges it, 'mismatch' answers the corrective 402 claiming `claim()` was
 * charged under that voucher, 'reset' drops the connection, 'fail' answers 500 with no settlement.
 */
function ledgerGate(act: (n: number, v: SentVoucher) => { do: 'settle' | 'reset' | 'fail' } | { do: 'mismatch'; under: SentVoucher; charged?: bigint }) {
  const vouchers: SentVoucher[] = [];
  let charged = 0n;
  const gate: Gate = async (req, res, next) => {
    const ask = (error?: string, extra: Record<string, unknown> = {}) => {
      const accepts = [{ ...ASK, extra: { ...ASK.extra, ...extra } }];
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts, ...(error ? { error } : {}) }));
      res.status(402).json({});
    };
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) return ask();
    const v = voucherOf(decodePaymentSignatureHeader(header) as unknown as { payload: Record<string, unknown> });
    vouchers.push(v);
    const a = act(vouchers.length, v);
    if (a.do === 'reset') return void req.socket.destroy();
    if (a.do === 'fail') return void res.status(500).json({ error: 'boom' });
    if (a.do === 'mismatch') {
      // `charged`: the host says it charged less than the voucher it names (and keeps that voucher all the same).
      charged = a.charged ?? BigInt(a.under.maxClaimableAmount);
      return ask(MISMATCH, {
        channelState: { chargedCumulativeAmount: String(charged) },
        voucherState: { signedMaxClaimable: a.under.maxClaimableAmount, signature: a.under.signature },
      });
    }
    charged = BigInt(v.maxClaimableAmount);
    const extra = { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: String(charged) } };
    res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }));
    next();
  };
  return { gate, vouchers };
}

/** A setup whose channel is already funded, with 10 ticks charged. */
async function funded(gate: Gate) {
  const t = await setup(gate);
  const channelId = askChannelId();
  const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
  await storage.set(channelId, { chargedCumulativeAmount: '50000', balance: '500000', totalClaimed: '0' });
  const chain = new Map<string, [bigint, bigint]>([[channelId, [500_000n, 0n]]]);
  const payer = t.payerFor({ readContract: fakeChain(chain).readContract });
  return { ...t, payer, api: t.apiFor({ payer }) };
}

/** Opens a lease that awaits its first tick. */
async function opened(api: HostApi): Promise<string> {
  const r = await api.open(JOB);
  assert.equal(r.state, 'awaiting_first_tick');
  return r.leaseId;
}

const signedMax = (vs: SentVoucher[]): bigint => vs.reduce((m, v) => (BigInt(v.maxClaimableAmount) > m ? BigInt(v.maxClaimableAmount) : m), 0n);

test('2026-12-15: a host that keeps the tick\'s voucher and answers "mismatch" gets no second voucher for that tick', async () => {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const { leaseId } = await t.api.open(JOB);
    await assert.rejects(t.api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment');
    assert.equal(g.vouchers.length, 1, 'one payment sent for one tick');
    assert.equal(signedMax(g.vouchers), 50_000n + PRICE);
    assert.equal(t.api.spent(), PRICE, 'what the host kept is booked, so the door counts it as that host\'s loss');
    await assert.rejects(t.api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.error === 'duplicate');
  } finally {
    t.done();
  }
});

test('a host that fails a tick, then claims its voucher on the next one, is paid for no more than the door booked', async () => {
  const g = ledgerGate((n) => (n === 1 ? { do: 'fail' } : n === 2 ? { do: 'mismatch', under: g.vouchers[0]! } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const { leaseId } = await t.api.open(JOB);
    await assert.rejects(t.api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    // The signed voucher was booked as spent, so this index is never sent again: no second voucher either.
    await assert.rejects(t.api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.error === 'duplicate');
    assert.equal(signedMax(g.vouchers), 50_000n + PRICE);
    assert.equal(t.api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('a host that keeps a deposit tick\'s voucher and says it charged nothing: the pending deposit that stops a second payment is not "no capacity"', async () => {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v, charged: 0n } : { do: 'settle' }));
  const t = await setup(g.gate);
  try {
    const deposits: bigint[] = [];
    // The chain shows nothing yet: the deposit the door signed has not landed.
    const payer = t.payerFor({ readContract: fakeChain(new Map()).readContract, onDeposit: (_h, _c, amount) => void deposits.push(amount) });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    // The voucher left with the deposit. The second payment of the same call needs another deposit, which is refused.
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment');
    assert.equal(g.vouchers.length, 1, 'one payment sent');
    assert.equal(signedMax(g.vouchers), PRICE);
    assert.deepEqual(deposits, [500_000n], 'one deposit signed');
    assert.equal(api.spent(), PRICE, 'the host holds a voucher for one price: booked, as the host\'s loss');
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.error === 'duplicate');
    assert.equal(api.spent(), PRICE, 'booked once');

    // Unchanged: the same refusal before any voucher is sent is the door's own, and books nothing.
    await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof DepositPendingError);
    assert.equal(g.vouchers.length, 1, 'nothing more was sent');
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('the same when the door\'s capital refuses the second payment: once a voucher has left, it is booked and the host\'s', async () => {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v, charged: 50_000n } : { do: 'settle' }));
  const t = await setup(g.gate);
  try {
    const channelId = askChannelId();
    const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
    // The record has room for one more tick. The chain, read when the host answers "mismatch", has none: a top-up is needed.
    await storage.set(channelId, { chargedCumulativeAmount: '50000', balance: '55000', totalClaimed: '0' });
    const payer = t.payerFor({ depositFor: () => 'over_cap', readContract: fakeChain(new Map([[channelId, [50_000n, 0n]]])).readContract });
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment');
    assert.equal(g.vouchers.length, 1, 'one payment sent');
    assert.equal(signedMax(g.vouchers), 50_000n + PRICE);
    assert.equal(api.spent(), PRICE);

    // Unchanged: with nothing sent in the call, no capital is the door's own "no capacity", and books nothing.
    await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof CapitalCapError);
    assert.equal(g.vouchers.length, 1, 'nothing more was sent');
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('a host that keeps the tick\'s voucher and says it charged 1 is booked the whole price, not 1', async () => {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v, charged: 50_001n } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const { leaseId } = await t.api.open(JOB);
    await assert.rejects(t.api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment');
    assert.equal(g.vouchers.length, 1);
    assert.equal(t.api.spent(), PRICE, 'the voucher it holds is good for the whole price');
  } finally {
    t.done();
  }
});

test('a paid tick whose answer is lost is booked at once, and the honest host that charged it can still be paid the next', async () => {
  const g = ledgerGate((n) => (n === 1 ? { do: 'reset' } : n === 2 ? { do: 'mismatch', under: g.vouchers[0]! } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const { leaseId } = await t.api.open(JOB);
    await assert.rejects(t.api.tick(leaseId, 0));
    assert.equal(t.api.spent(), PRICE, 'it may have been paid');
    // After a door restart (a fresh payer on the same records): the lost voucher is remembered on disk.
    const payer = t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract });
    const api = t.apiFor({ payer });
    // The same tick again has had its price (the door stops that lease). Another lease's tick is paid.
    const other = await opened(api);
    assert.equal((await api.tick(other, 0)).paidIntervals, 1);
    assert.equal(signedMax(g.vouchers), 50_000n + 2n * PRICE, 'two ticks sent, two prices signed');
  } finally {
    t.done();
  }
});

/** A small seeded generator (mulberry32), so a failing run is replayed from its seed. */
function seeded(seed: number): { below: (n: number) => number; pick: <T>(xs: readonly T[]) => T } {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (n: number): number => Math.floor(next() * n);
  return { below, pick: (xs) => xs[below(xs.length)]! };
}

const HOSTILE = ['honest', 'honest', 'honest', 'fail', 'fail_charged', 'reset', 'mismatch_now', 'mismatch_old', 'mismatch_forged', 'inflate', 'deflate', 'price_rise', 'garbage'] as const;

/** A host that does anything it likes with each payment, and keeps every voucher it was ever sent. */
function hostileGate(r: ReturnType<typeof seeded>, log: string[]) {
  const vouchers: SentVoucher[] = [];
  const gate: Gate = async (req, res, next) => {
    const ask = (error?: string, extra: Record<string, unknown> = {}, amount = PRICE) => {
      const accepts = [{ ...ASK, amount: String(amount), extra: { ...ASK.extra, ...extra } }];
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts, ...(error ? { error } : {}) }));
      res.status(402).json({});
    };
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) return r.below(12) === 0 ? ask(undefined, {}, PRICE * 3n) : ask();
    const v = voucherOf(decodePaymentSignatureHeader(header) as unknown as { payload: Record<string, unknown> });
    vouchers.push(v);
    const act = r.pick(HOSTILE);
    log.push(`${act}(${v.maxClaimableAmount})`);
    const mismatch = (claimed: string, signature: string) =>
      ask(MISMATCH, { channelState: { chargedCumulativeAmount: claimed }, voucherState: { signedMaxClaimable: claimed, signature } });
    const charge = (cumulative: bigint) => {
      const extra = { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: String(cumulative) } };
      res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }));
    };
    const max = BigInt(v.maxClaimableAmount);
    if (act === 'reset') return void req.socket.destroy();
    if (act === 'fail') return void res.status(500).json({ error: 'boom' });
    if (act === 'garbage') return void res.status(200).setHeader('PAYMENT-RESPONSE', 'not-base64!').end('{');
    if (act === 'mismatch_now') return mismatch(v.maxClaimableAmount, v.signature);
    if (act === 'mismatch_old') {
      const old = r.pick(vouchers);
      return mismatch(old.maxClaimableAmount, old.signature);
    }
    if (act === 'mismatch_forged') return mismatch(String(max + PRICE * BigInt(1 + r.below(40))), v.signature);
    if (act === 'price_rise') return ask(undefined, {}, PRICE * 2n);
    charge(act === 'inflate' ? max + PRICE * BigInt(1 + r.below(40)) : act === 'deflate' ? max - PRICE * BigInt(r.below(3)) : max);
    if (act === 'fail_charged') return void res.status(500).json({ error: 'boom' });
    next();
  };
  return { gate, vouchers };
}

const RUNS = 60;
const TICKS = 25;

/** Runs the random hostile hosts, checks the rule after every tick, and gives what each host was sent and what each tick came to. */
async function hostileRuns(core?: CoreShadow, ranges?: RangesCore): Promise<string[]> {
  const story: string[] = [];
  // CHARTER_HOSTILE_SEEDS=1001-2000 (or one seed) runs those instead: many ranges side by side for a long check.
  const [from, to] = (process.env.CHARTER_HOSTILE_SEEDS ?? `1-${RUNS}`).split('-').map(Number) as [number, number?];
  const seeds = Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
  for (const seed of seeds) {
    const r = seeded(seed);
    const log: string[] = [];
    const g = hostileGate(r, log);
    const t = await funded(g.gate);
    const deposits: bigint[] = [];
    const chain = new Map<string, [bigint, bigint]>([[askChannelId(), [500_000n, 0n]]]);
    // As the door starts: every record is brought up to the chain, where the host may have claimed anything it was signed for.
    const restart = async () => {
      const [, claimed] = chain.get(askChannelId())!;
      const most = signedMax(g.vouchers);
      if (most > claimed && r.below(2) === 0) chain.set(askChannelId(), [500_000n, r.below(3) === 0 ? claimed + BigInt(r.below(Number(most - claimed))) : most]);
      const payer = t.payerFor({ ...(core ? { core } : {}), ...(ranges ? { ranges } : {}), onDeposit: (_h, _c, amount) => void deposits.push(amount), readContract: fakeChain(chain).readContract });
      await payer.resyncAll();
      return t.apiFor({ payer });
    };
    try {
      let api = await restart();
      const leases = [await opened(api), await opened(api)];
      const next = [0, 0];
      const ticks = new Set<string>();
      let signed = 50_000n;
      for (let i = 0; i < TICKS; i++) {
        if (r.below(6) === 0) {
          api = await restart();
          log.push('restart');
        }
        const l = r.below(2);
        ticks.add(`${l}:${next[l]}`);
        const sent = await api.tick(leases[l]!, next[l]!).then(() => true, (e: unknown) => {
          log.push(e instanceof HostError ? e.error : (e as Error).name);
          return false;
        });
        if (sent || r.below(3) === 0) next[l]!++;
        const now = [signed, signedMax(g.vouchers)].reduce((a, b) => (a > b ? a : b));
        assert.ok(now - signed <= PRICE, `seed ${seed}, tick ${i}: signed ${now - signed} more for one tick of ${PRICE}: ${log.join(' ')}`);
        signed = now;
        assert.ok(signed - 50_000n <= PRICE * BigInt(ticks.size), `seed ${seed}, tick ${i}: signed ${signed - 50_000n} for ${ticks.size} ticks of ${PRICE}: ${log.join(' ')}`);
      }
      assert.deepEqual(deposits, [], `seed ${seed}: a funded channel needed no deposit: ${log.join(' ')}`);
      story.push(`seed ${seed}: ${log.join(' ')}, spent ${api.spent()}`);
    } finally {
      t.done();
    }
  }
  return story;
}


let alone: Promise<string[]> | undefined;
/** What the hostile hosts get from the door's own rule: the same every time, so run once. */
const doorAlone = (): Promise<string[]> => (alone ??= hostileRuns());

test('rule: whatever a host answers or claims, across attempts and door restarts, no more is signed than one price for each tick', async () => {
  await doorAlone();
});

test('the same hostile hosts against charter-core: it decides every voucher as the door does, and changes nothing', { skip: coreRunsHere() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-hostile-'));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), answerMs: 10_000, log: () => undefined });
  try {
    const without = await doorAlone();
    const beside = await hostileRuns(core);
    await core.settled();
    assert.deepEqual(beside, without, 'every payment and every tick came out the same');
    const { asked, same, ...wrong } = core.counts;
    assert.deepEqual(wrong, { different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
    assert.equal(same, asked);
    const said = readFileSync(join(dir, 'core.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; core?: string }).filter((l) => l.kind === 'answer');
    const refusals = said.filter((l) => l.core === 'no charged').length;
    // Pinned exactly for seeds 1-60. On current main this run asks 984 questions and refuses 75; here a
    // pocketed voucher is booked as spent, so mismatch recovery may build on it instead of being
    // refused, and the run asks 894 and refuses 37. Any drift in either number is a behaviour change
    // to explain, not a floor to lower.
    assert.equal(asked, 894, `${asked} questions from hostile hosts`);
    assert.equal(refusals, 37, `${refusals} refused`);
    console.log(`${CORE_PROGRAM}: ${asked} questions from hostile hosts, ${refusals} refused, all answered as the door did`);
  } finally {
    await core.stop();
  }
});

test('charter-core missing, dying, silent or writing nonsense: every payment comes out as without it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-broken-'));
  const run = async (core?: CoreShadow) => {
    const g = ledgerGate((n, v) => (n === 3 ? { do: 'mismatch', under: v } : n === 5 ? { do: 'reset' } : n === 6 ? { do: 'mismatch', under: g.vouchers[4]! } : { do: 'settle' }));
    const t = await funded(g.gate);
    try {
      const payer = t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, ...(core ? { core } : {}) });
      const api = t.apiFor({ payer });
      const { leaseId } = await api.open(JOB);
      const out: string[] = [];
      for (let i = 0; i < 6; i++) out.push(await api.tick(leaseId, i).then((r) => `paid ${r.paidIntervals}`, (e: unknown) => (e instanceof HostError ? e.error : 'lost')));
      return { out, spent: api.spent(), vouchers: g.vouchers };
    } finally {
      t.done();
    }
  };
  const alone = await run();
  assert.ok(alone.out.includes('unexpected_payment') && alone.out.includes('lost'), alone.out.join(' '));
  const node = (script: string) => ({ program: process.execPath, args: ['-e', script] });
  const textFile = join(dir, 'text');
  writeFileSync(textFile, 'not a program', { mode: 0o600 });
  const broken: Record<string, { program: string; args?: string[] }> = {
    missing: { program: join(dir, 'nothing-here') },
    'not a program': { program: textFile },
    'no disk': node('process.exit(3)'),
    'stops listening': node("process.stdin.once('data', () => { require('fs').closeSync(0); setInterval(() => {}, 1000) })"),
    dies: node('process.exit(3)'),
    'dies when asked': node("process.stdin.once('data', () => process.exit(3))"),
    silent: node("process.stdin.on('data', () => {})"),
    nonsense: node("process.stdin.on('data', () => process.stdout.write('hello\\n'))"),
    endless: node("process.stdin.on('data', () => process.stdout.write('x'.repeat(100000)))"),
    'refuses everything': node("process.stdin.on('data', (d) => { for (const l of String(d).trim().split('\\n')) process.stdout.write('1 ' + l.split(' ')[1] + ' no too_big\\n') })"),
  };
  for (const [name, how] of Object.entries(broken)) {
    const said: string[] = [];
    const core = new CoreShadow({ file: join(dir, name === 'no disk' ? 'no-such-folder' : '.', 'core.jsonl'), answerMs: name === 'refuses everything' ? 10_000 : 20, restartMs: 0, log: (m) => said.push(m), ...how });
    try {
      assert.deepEqual(await run(core), alone, name);
      await core.settled();
      assert.equal(core.counts.same, 0, name);
      assert.equal(core.counts.otherVoucher, 0, name);
      assert.equal(core.counts.different + core.counts.unanswered, core.counts.asked, name);
      assert.ok(core.counts.asked >= 6 && said.some((m) => (name === 'missing' ? /ENOENT/ : name === 'refuses everything' ? /DIFFERS/ : /charter-core stopped/).test(m)), `${name}: ${said.join('; ')}`);
      assert.equal(core.counts.lost > 0, name === 'no disk', name);
      if (name === 'refuses everything') assert.equal(core.counts.different, core.counts.asked, name);
    } finally {
      await core.stop();
    }
  }
});

test('charter-core is told each voucher that was signed, also one the rule did not give', async () => {
  const told: Array<{ said: unknown; voucher: bigint }> = [];
  const core = { ask: () => undefined, signed: (_h: string, said: unknown, voucher: bigint) => void told.push({ said, voucher }) } as unknown as CoreShadow;
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const api = t.apiFor({ payer: t.payerFor({ core, readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract }) });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    await api.tick(leaseId, 1);
    assert.deepEqual(told, [{ said: { sign: 55_000n }, voucher: 55_000n }, { said: { sign: 60_000n }, voucher: 60_000n }]);
    assert.deepEqual(told.map((x) => String(x.voucher)), g.vouchers.map((v) => v.maxClaimableAmount));
  } finally {
    t.done();
  }
  // No saved record: the chain is read and saved before the rule is asked, so the client builds on the same number.
  told.length = 0;
  const u = await setup(ledgerGate(() => ({ do: 'settle' })).gate);
  try {
    const api = u.apiFor({ payer: u.payerFor({ core, readContract: fakeChain(new Map([[askChannelId(), [500_000n, 20_000n]]])).readContract }) });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.deepEqual(told, [{ said: { sign: 20_000n + PRICE }, voucher: 20_000n + PRICE }]);
  } finally {
    u.done();
  }
});

// One tick, several attempts. `tickVoucher` and its proof cover one attempt; `TickRanges` holds all of them together. These
// ask what a host gets when the channel record moves between two attempts at the same tick.

/** What the host was sent for ONE tick index over `rounds` attempts, in prices. `between` runs after each failed attempt. */
async function pricesForOneTick(rounds: number, between: (o: { chain: Map<string, [bigint, bigint]>; vouchers: SentVoucher[] }) => 'restart' | 'go_on', o: { fresh?: boolean } = {}): Promise<{ prices: number; booked: bigint; asked: string[] }> {
  const g = ledgerGate(() => ({ do: 'fail' }));
  const t = o.fresh ? await setup(g.gate) : await funded(g.gate);
  const from = o.fresh ? 0n : 50_000n;
  const chain = new Map<string, [bigint, bigint]>([[askChannelId(), o.fresh ? [0n, 0n] : [500_000n, 0n]]]);
  const boot = async () => {
    const payer = t.payerFor({ readContract: fakeChain(chain).readContract });
    await payer.resyncAll(); // as main.ts does at every start
    return t.apiFor({ payer });
  };
  try {
    let api = await boot();
    let booked = 0n;
    const { leaseId } = await api.open(JOB);
    const asked: string[] = [];
    for (let i = 0; i < rounds; i++) {
      const before = api.spent();
      asked.push(await api.tick(leaseId, 0).then(() => 'paid', (e: unknown) => (e instanceof HostError ? e.error : (e as Error).name)));
      booked += api.spent() - before;
      if (between({ chain, vouchers: g.vouchers }) === 'restart') api = await boot();
    }
    return { prices: Number(signedMax(g.vouchers) - from) / Number(PRICE), booked, asked };
  } finally {
    t.done();
  }
}

test('attempts: a host that fails a tick over and over is never sent more than one price for it', async () => {
  for (const next of ['go_on', 'restart'] as const) assert.equal((await pricesForOneTick(4, () => next)).prices, 1, next);
});

/** The host claims what it was signed for, or all but one micro-USDC of it. */
const claims = (less: bigint, next: 'go_on' | 'restart') => ({ chain, vouchers }: { chain: Map<string, [bigint, bigint]>; vouchers: SentVoucher[] }) => (chain.set(askChannelId(), [500_000n, signedMax(vouchers) - less]), next);

test('attempts: a failed tick whose voucher is claimed on chain has had its price: after a restart it is booked, not signed again', async () => {
  for (const less of [0n, 1n]) {
    const r = await pricesForOneTick(4, claims(less, 'restart'));
    assert.equal(r.prices, 1);
    assert.equal(r.asked[1], 'already_paid');
    assert.ok(r.booked >= PRICE, 'the door knows what it lost');
  }
});

test('attempts: the same for a first deposit that lands and is claimed at once, with no restart', async () => {
  for (const less of [0n, 1n]) {
    const r = await pricesForOneTick(4, claims(less, 'go_on'), { fresh: true });
    assert.equal(r.prices, 1);
    assert.deepEqual(r.asked, ['boom', 'already_paid', 'duplicate', 'duplicate']);
    assert.equal(r.booked, PRICE);
  }
});

// charter-core in charge (CHARTER_CORE=on).

const chargeCore = (o: Partial<ConstructorParameters<typeof CoreShadow>[0]>) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-in-charge-'));
  return new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), inCharge: true, answerMs: 20_000, waitMs: 20_000, log: () => undefined, ...o });
};
const blockedOf = (core: CoreShadow) => (core as unknown as { state: { blocked: number } }).state.blocked;

/** What each program that cannot be believed does with a payment. */
const UNFIT: Record<string, { program: string; args?: string[] }> = {
  missing: { program: '/nothing/here' },
  dies: nodeProgram('process.exit(3)'),
  'dies when asked': nodeProgram("process.stdin.once('data', () => process.exit(3))"),
  silent: nodeProgram("process.stdin.on('data', () => {})"),
  // Far past `answerMs`: a right answer that came while the test itself was busy is read, not called late (CoreClient.put).
  slow: nodeProgram(`const say = process.stdout.write.bind(process.stdout); process.stdout.write = (t) => setTimeout(() => say(t), 10_000); ${FAKE_CORE}`),
  nonsense: nodeProgram("process.stdin.on('data', () => process.stdout.write('hello\\n'))"),
  endless: nodeProgram("process.stdin.on('data', () => process.stdout.write('x'.repeat(100000)))"),
  'refuses everything': nodeProgram("process.stdin.on('data', (d) => { for (const l of String(d).trim().split('\\n')) process.stdout.write('1 ' + l.split(' ')[1] + ' no too_big\\n') })"),
  'signs one less': nodeProgram(FAKE_CORE.replace("(now + amount)) + '", "(now + amount - 1n)) + '")),
};

test('in charge: the same hostile hosts get the same as from the door alone', async () => {
  const without = await doorAlone();
  const core = chargeCore(nodeProgram(FAKE_CORE));
  try {
    assert.deepEqual(await hostileRuns(core), without);
    assert.equal(blockedOf(core), 0);
    assert.deepEqual({ ...core.counts, asked: 0, same: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('in charge: the same hostile hosts against the real charter-core', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const without = await doorAlone();
  const core = chargeCore({});
  try {
    assert.deepEqual(await hostileRuns(core), without);
    assert.equal(blockedOf(core), 0);
    console.log(`${CORE_PROGRAM} in charge: ${without.length} hostile hosts, ${core.counts.asked} questions, all as the door alone`);
  } finally {
    await core.stop();
  }
});

test('in charge: with no answer, a wrong one or a refusal nothing is signed or booked, and the same tick is paid once it is well', async () => {
  await Promise.all(Object.entries(UNFIT).map(async ([name, how]) => {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await funded(g.gate);
    const core = chargeCore({ ...how, answerMs: 1000, waitMs: 100 });
    const well = chargeCore(nodeProgram(FAKE_CORE));
    try {
      const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
      const api = t.apiFor({ payer: t.payerFor({ readContract, core }) });
      const leaseId = await opened(api);
      for (let i = 0; i < 2; i++) await assert.rejects(api.tick(leaseId, 0), NotCheckedError, name);
      assert.deepEqual(g.vouchers, [], `${name}: nothing was sent`);
      assert.equal(api.spent(), 0n, name);
      assert.equal(blockedOf(core), 2, name);
      const again = t.apiFor({ payer: t.payerFor({ readContract, core: well }) });
      assert.equal((await again.tick(leaseId, 0)).paidIntervals, 1, name);
      assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), ['55000'], name);
    } finally {
      await core.stop();
      await well.stop();
      t.done();
    }
  }));
});

test('in charge: a first deposit is signed on its yes only, at the number the chain gives', async () => {
  const readContract = fakeChain(new Map([[askChannelId(), [0n, 20_000n]]])).readContract;
  for (const [how, paid] of [[UNFIT.dies!, false], [nodeProgram(FAKE_CORE), true]] as const) {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await setup(g.gate);
    const core = chargeCore({ ...how, waitMs: paid ? 20_000 : 100 });
    const deposits: bigint[] = [];
    try {
      const api = t.apiFor({ payer: t.payerFor({ readContract, core, onDeposit: (_h, _c, a) => void deposits.push(a) }) });
      const tick = api.tick(await opened(api), 0);
      if (paid) await tick;
      else await assert.rejects(tick, NotCheckedError);
      assert.deepEqual(deposits, paid ? [500_000n] : []);
      assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), paid ? ['25000'] : []);
    } finally {
      await core.stop();
      t.done();
    }
  }
});

test('in charge: a chain that cannot be read for a new channel signs nothing and books nothing', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const core = chargeCore(nodeProgram(FAKE_CORE));
  try {
    const api = t.apiFor({ payer: t.payerFor({ readContract: async () => Promise.reject(new Error('rpc down')), core }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.deepEqual(g.vouchers, []);
    assert.equal(api.spent(), 0n);
  } finally {
    await core.stop();
    t.done();
  }
});

test('in charge: a call that times out while it waits for the answer signs nothing then or later, and is not the host\'s fault', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  let answer!: (yes: boolean) => void;
  const core = { inCharge: true, ask: () => undefined, signed: () => undefined, held: () => undefined, decide: () => new Promise<boolean>((r) => (answer = r)) } as unknown as CoreShadow;
  try {
    const api = t.apiFor({ timeoutMs: 300, payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core }) });
    const leaseId = await opened(api);
    await assert.rejects(api.tick(leaseId, 0), NotCheckedError);
    assert.equal(api.spent(), 0n);
    answer(true);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(g.vouchers, []);
    assert.throws(() => readFileSync(join(t.channelDir, HOST_ID, 'ticks.json')), /ENOENT/, 'and none is written down as signed');
  } finally {
    t.done();
  }
});

test('in charge: a voucher other than the one allowed is not signed, also when the record moves in between', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const storage = new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) });
  const core = {
    inCharge: true, ask: () => undefined, signed: () => undefined, held: () => undefined,
    decide: async () => (await storage.set(askChannelId(), { chargedCumulativeAmount: '52000', balance: '500000', totalClaimed: '0' }), true),
  } as unknown as CoreShadow;
  try {
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.deepEqual(g.vouchers, []);
  } finally {
    t.done();
  }
});

test('attempts: a host that drains its channel and then names a new one gets no second price for the tick', async () => {
  let authorizer = AUTHORIZER;
  const vouchers: Array<{ channelId: string; maxClaimableAmount: string }> = [];
  const gate: Gate = async (req, res) => {
    const header = req.get('payment-signature');
    if (header !== undefined) {
      vouchers.push(voucherOf(decodePaymentSignatureHeader(header) as unknown as { payload: Record<string, unknown> }) as unknown as (typeof vouchers)[0]);
      return void res.status(500).json({ error: 'boom' });
    }
    res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [{ ...ASK, extra: { ...ASK.extra, receiverAuthorizer: authorizer } }] }));
    res.status(402).json({});
  };
  const t = await funded(gate);
  const chain = new Map<string, [bigint, bigint]>([[askChannelId(), [500_000n, 0n]]]);
  const boot = async () => {
    const payer = t.payerFor({ readContract: fakeChain(chain).readContract });
    await payer.resyncAll();
    return t.apiFor({ payer });
  };
  try {
    let api = await boot();
    const leaseId = await opened(api);
    await assert.rejects(api.tick(leaseId, 0), /boom/);
    chain.set(askChannelId(), [500_000n, BigInt(vouchers[0]!.maxClaimableAmount)]);
    authorizer = '0x' + '5'.repeat(40);
    api = await boot();
    await assert.rejects(api.tick(leaseId, 0), /already_paid/);
    assert.equal(vouchers.length, 1);
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('in charge: a payment held back for the door\'s own records is told to charter-core\'s state, so it alerts too', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const core = chargeCore(nodeProgram(FAKE_CORE));
  try {
    writeFileSync(join(t.channelDir, HOST_ID, 'ticks.json'), '');
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.equal(blockedOf(core), 1);
    assert.deepEqual(g.vouchers, []);
  } finally {
    await core.stop();
    t.done();
  }
});

test('in charge: what is left of a call that timed out says nothing about the next one', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const answers: Array<(yes: boolean) => void> = [];
  const core = { inCharge: true, ask: () => undefined, signed: () => undefined, held: () => undefined, decide: () => new Promise<boolean>((r) => answers.push(r)) } as unknown as CoreShadow;
  try {
    const api = t.apiFor({ timeoutMs: 300, payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core }) });
    const leaseId = await opened(api);
    await assert.rejects(api.tick(leaseId, 0), NotCheckedError);
    const next = assert.rejects(api.tick(leaseId, 0), NotCheckedError);
    while (answers.length < 2) await new Promise((r) => setTimeout(r, 2));
    answers[0]!(true);
    await next;
    assert.equal(api.spent(), 0n);
    assert.deepEqual(g.vouchers, []);
  } finally {
    t.done();
  }
});

test('in charge: a call that timed out before the check began asks nothing and raises no alert', async () => {
  // The host answers "mismatch", and the client's chain read outlasts the call.
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v } : { do: 'settle' }));
  const t = await funded(g.gate);
  let asked = 0;
  const heldBack: string[] = [];
  const core = { inCharge: true, ask: () => void asked++, signed: () => undefined, held: (why: string) => void heldBack.push(why), decide: async () => (asked++, true) } as unknown as CoreShadow;
  let read!: () => void;
  const readContract: ReadContract = async () => (await new Promise<void>((r) => (read = r)), [500_000n, 0n]);
  try {
    const api = t.apiFor({ timeoutMs: 300, payer: t.payerFor({ readContract, core }) });
    await assert.rejects(api.tick(await opened(api), 0), SendTimeoutError);
    assert.equal(asked, 1);
    read();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(asked, 1);
    assert.deepEqual(heldBack, []);
    assert.equal(g.vouchers.length, 1);
  } finally {
    t.done();
  }
});

// One price per tick across attempts (kind 2, CHARTER_CORE_RANGES): the door's TickRanges, and charter-core beside it.

/** A book in which tick 0 of `leaseId` already owns nine parts inside (50000, 55000]: the old decision signs 55000 over them. */
function nineInside(channelDir: string, leaseId: string): void {
  const ranges = Array.from({ length: 9 }, (_, i) => [String(50_000 + i * 10), String(50_000 + i * 10 + 1)]);
  writeFileSync(join(channelDir, HOST_ID, 'ticks.json'), JSON.stringify({ [askChannelId()]: { charged: '50000', leases: { [leaseId]: { index: 0, ranges } } } }));
}

/** console.error lines while `run` runs. */
async function errorsOf<T>(run: () => Promise<T>): Promise<{ result: T; said: string[] }> {
  const said: string[] = [];
  const error = console.error;
  console.error = (m: string) => void said.push(String(m));
  try {
    return { result: await run(), said };
  } finally {
    console.error = error;
  }
}

test('off: nine parts for one tick are decided as before this rule existed', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract }) });
    const leaseId = await opened(api);
    nineInside(t.channelDir, leaseId);
    const { result, said } = await errorsOf(() => api.tick(leaseId, 0));
    assert.equal(result.paidIntervals, 1);
    assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), ['55000']);
    assert.deepEqual(said, []);
  } finally {
    t.done();
  }
});

test('off and in shadow: a late tick over a damaged ticks.json is already_paid, as before this rule existed', async () => {
  for (const mode of ['off', 'shadow'] as const) {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await funded(g.gate);
    const core = mode === 'off' ? undefined : new CoreShadow({ file: join(t.channelDir, 'shadow.jsonl'), ...nodeProgram(FAKE_CORE), answerMs: 10_000, ranges: 'shadow', log: () => undefined });
    try {
      const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, ...(core?.ranges ? { ranges: core.ranges } : {}) }) });
      const leaseId = await opened(api);
      writeFileSync(join(t.channelDir, HOST_ID, 'ticks.json'), JSON.stringify({ [askChannelId()]: { charged: 'x', leases: { [leaseId]: { index: 1, ranges: [] } } } }));
      await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.error === 'already_paid', mode);
      assert.equal(g.vouchers.length, 0);
    } finally {
      await core?.stop();
      t.done();
    }
  }
});

test('shadow: nine parts are decided as before, a difference is recorded and an alert is raised', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const dir = mkdtempSync(join(tmpdir(), 'core-ranges-shadow-'));
  const said: string[] = [];
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, CORE_DIFFERS_FILE), ranges: 'shadow', answerMs: 20_000, log: (m) => said.push(m), ...nodeProgram(FAKE_CORE) });
  try {
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, ranges: core.ranges! }) });
    const leaseId = await opened(api);
    nineInside(t.channelDir, leaseId);
    assert.equal((await api.tick(leaseId, 0)).paidIntervals, 1);
    assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), ['55000'], 'paid as before');
    await core.settled();
    const lines = readFileSync(join(dir, 'core.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(lines.some((l) => l.kind === 'ranges_differs' && l.rule_says === 'no many'), JSON.stringify(lines));
    assert.ok(said.some((m) => /in shadow DIFFERS: .*no many, 9 parts/.test(m)), said.join('; '));
    // The alert: deploy/ops/charter-core-check.sh reads this file.
    const differ = JSON.parse(readFileSync(join(dir, CORE_DIFFERS_FILE), 'utf8')) as { count: number; why: string };
    assert.equal(differ.count, 1);
    assert.match(differ.why, /no many/);
  } finally {
    await core.stop();
    t.done();
  }
});

test('on: nine parts: retry_later, host not blamed, lease running, alert raised', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const dir = mkdtempSync(join(tmpdir(), 'core-ranges-on-'));
  const stateFile = join(dir, 'core-state.json');
  // Both settings on, one program: one refusal counts once.
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile, inCharge: true, ranges: 'on', answerMs: 20_000, waitMs: 20_000, log: () => undefined, ...nodeProgram(FAKE_CORE) });
  const registry = listedRegistry(dir, [HOST_ID]);
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core, ranges: core.ranges! }) });
  const server = doorApp({
    offers: async () => [{ ...t.offer, expiresAt: T0 + 3_600_000 }], api: () => api, registry, ledger, x402: 'free-for-tests', now: () => T0,
    webDir: join(dir, 'no-web'), dataDir: dir,
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const door = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(door + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  try {
    const open = await post('/v1/leases', { offerId: `${HOST_ID}:${t.offer.id}`, urls: ['https://example.com/a'] });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const leaseId = open.body.leaseId as string;
    nineInside(t.channelDir, leaseId);
    const { result: tick, said } = await errorsOf(() => post(`/v1/leases/${leaseId}/ticks`, { index: 0 }));
    assert.deepEqual(tick, { status: 503, body: { error: 'retry_later' } });
    assert.deepEqual(g.vouchers, [], 'nothing was signed');
    const rec = ledger.get(leaseId)!;
    assert.deepEqual([rec.losses, rec.stopped, rec.ticksPaidToHost, rec.nextIndex], [0n, false, 0, 0], 'no loss, not stopped, the same index next');
    assert.equal(registry.get(HOST_ID)!.leases.hostFailed, 0, 'the host is not blamed');
    assert.equal(t.store.get(leaseId)?.state, 'awaiting_first_tick', "the host's lease goes on");
    // The alert: core-state.json, read by deploy/ops/charter-core-check.sh, and a log line.
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { blocked: number; why: string };
    assert.equal(state.blocked, 1);
    assert.match(state.why, /no many/);
    assert.ok(said.some((m) => /not checked, so not signed: .*no many/.test(m)), said.join('; '));
  } finally {
    server.closeAllConnections();
    server.close();
    await core.stop();
    t.done();
  }
});

test('ranges in charge, a program that does not answer: nothing signed, nothing booked, not the host\'s fault', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  const core = chargeCore({ ...nodeProgram("process.stdin.on('data', () => {})"), inCharge: false, ranges: 'on', answerMs: 100, waitMs: 100 });
  try {
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, ranges: core.ranges! }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.equal(blockedOf(core), 1);
    assert.deepEqual(g.vouchers, []);
    assert.equal(api.spent(), 0n);
  } finally {
    await core.stop();
    t.done();
  }
});

test('ranges in charge: a call that times out while kind 2 waits for the program is not the host\'s fault, and is sent again', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  let answer!: (yes: boolean) => void;
  let slow = true;
  const ranges: RangesCore = {
    inCharge: true, ask: () => undefined, held: () => undefined, differs: () => undefined,
    decide: (_h, _q, ours) => (slow ? new Promise<boolean>((r) => (answer = r)) : Promise.resolve('take' in ours)),
  };
  try {
    const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
    const api = t.apiFor({ timeoutMs: 300, payer: t.payerFor({ readContract, ranges }) });
    const leaseId = await opened(api);
    await assert.rejects(api.tick(leaseId, 0), NotCheckedError);
    assert.equal(api.spent(), 0n, 'nothing booked against the host');
    answer(true);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(g.vouchers, [], 'and nothing signed later');
    slow = false;
    assert.equal((await api.tick(leaseId, 0)).paidIntervals, 1, 'the same tick is paid once the program answers');
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('ranges in charge: the same hostile hosts get the same as from the door alone, and every take is asked', async () => {
  const without = await doorAlone();
  const core = chargeCore({ ...nodeProgram(FAKE_CORE), inCharge: false, ranges: 'on' });
  try {
    assert.deepEqual(await hostileRuns(undefined, core.ranges), without);
    assert.equal(blockedOf(core), 0);
    assert.ok(core.counts.asked > 100, String(core.counts.asked));
    assert.deepEqual({ ...core.counts, asked: 0, same: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('ranges in charge: a program that refuses or says another number signs nothing, and is not the host\'s fault', async () => {
  const other = nodeProgram(FAKE_CORE.replace("' take ' + owned", "' take ' + (owned + 1n)"));
  const refuses = nodeProgram(FAKE_CORE.replace("(no ? ' no ' + no : ' take ' + owned)", "' no price'"));
  for (const [name, how] of Object.entries({ other, refuses })) {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await funded(g.gate);
    const core = chargeCore({ ...how, ranges: 'on' });
    try {
      const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract, core, ranges: core.ranges! }) });
      await assert.rejects(api.tick(await opened(api), 0), NotCheckedError, name);
      assert.deepEqual(g.vouchers, [], name);
      assert.equal(api.spent(), 0n, name);
      assert.equal(blockedOf(core), 1, name);
      assert.throws(() => readFileSync(join(t.channelDir, HOST_ID, 'ticks.json')), /ENOENT/, `${name}: and none is written down as signed`);
    } finally {
      await core.stop();
      t.done();
    }
  }
});

test('ranges, the real charter-core beside the door: the same hostile hosts, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const without = await doorAlone();
  for (const ranges of ['shadow', 'on'] as const) {
    const core = chargeCore({ inCharge: ranges === 'on', ranges, answerMs: 10_000 });
    try {
      assert.deepEqual(await hostileRuns(core, core.ranges), without, ranges);
      await core.settled();
      assert.equal(blockedOf(core), 0, ranges);
      assert.deepEqual({ ...core.counts, asked: 0, same: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 }, ranges);
      console.log(`${CORE_PROGRAM}, ranges ${ranges}: ${without.length} hostile hosts, ${core.counts.asked} questions, all as the door alone`);
    } finally {
      await core.stop();
    }
  }
});

// ---- Kind 3: how much the door deposits into a host's channel (CHARTER_CORE_DEPOSIT)

/** A depositFor as capitalAllocator makes one: its number, and the question behind it. A first probe deposit by default. */
const ruledDeposit = (question: DepositQuestion = { deposit: 300_000n, cap: 1_000_000n, tier: 0n, locked: 0n }): DepositFor => {
  const answer = depositVerdict(question);
  return Object.assign(() => ('give' in answer ? answer.give : ('over_cap' as const)), { ruling: () => ({ question, answer }) });
};

/** The fake program, whose kind 3 refuses every deposit, or gives one more than asked. */
const DEPOSIT_REFUSES = nodeProgram(FAKE_CORE.replace("(no ? ' no ' + no : ' give ' + deposit)", "' no cap'"));
const DEPOSIT_OTHER = nodeProgram(FAKE_CORE.replace("' give ' + deposit)", "' give ' + (deposit + 1n))"));

test('deposit off: a first deposit is what depositFor gives, and nothing is asked', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const asked: string[] = [];
  try {
    const deposits: bigint[] = [];
    const depositFor = Object.assign(() => 300_000n, { ruling: () => (asked.push('ruling'), undefined) });
    const api = t.apiFor({ payer: t.payerFor({ depositFor, onDeposit: (_h, _c, a) => void deposits.push(a) }) });
    await api.tick(await opened(api), 0);
    assert.deepEqual(deposits, [300_000n]);
    assert.deepEqual(asked, [], 'no question is built while CHARTER_CORE_DEPOSIT is off');
  } finally {
    t.done();
  }
});

test('deposit in shadow: the door deposits what its own rule gives, and a program that refuses is only recorded', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const dir = mkdtempSync(join(tmpdir(), 'core-deposit-shadow-'));
  const said: string[] = [];
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, CORE_DIFFERS_FILE), deposit: 'shadow', answerMs: 20_000, log: (m) => said.push(m), ...DEPOSIT_REFUSES });
  try {
    const deposits: bigint[] = [];
    const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), deposits: core.deposits!, onDeposit: (_h, _c, a) => void deposits.push(a) }) });
    await api.tick(await opened(api), 0);
    assert.deepEqual(deposits, [300_000n], 'deposited as before');
    await core.settled();
    const lines = readFileSync(join(dir, 'core.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const answer = lines.find((l) => l.kind === 'answer' && l.rule === 'deposit');
    assert.deepEqual([answer?.fields, answer?.ours, answer?.core, answer?.same], [['300000', '1000000', '0', '0'], 'give 300000', 'no cap', false], JSON.stringify(lines));
    assert.ok(said.some((m) => /DIFFERS on deposit/.test(m)), said.join('; '));
    assert.equal(core.counts.different, 1);
    // The alert: deploy/ops/charter-core-check.sh reads this file, under the key core-shadow.
    const differ = JSON.parse(readFileSync(join(dir, CORE_DIFFERS_FILE), 'utf8')) as { count: number; why: string };
    assert.equal(differ.count, 1);
    assert.match(differ.why, /kind 3 \(deposit\) says no cap where the door says give 300000/);
  } finally {
    await core.stop();
    t.done();
  }
});

test('deposit in charge: signed on its yes only; no answer, a refusal or another number signs nothing and books nothing', async () => {
  const unfit = { silent: UNFIT.silent!, missing: UNFIT.missing!, refuses: DEPOSIT_REFUSES, other: DEPOSIT_OTHER };
  await Promise.all(Object.entries(unfit).map(async ([name, how]) => {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await setup(g.gate);
    const core = chargeCore({ ...how, inCharge: false, deposit: 'on', answerMs: 1000, waitMs: 100 });
    const well = chargeCore({ ...nodeProgram(FAKE_CORE), inCharge: false, deposit: 'on' });
    try {
      const deposits: bigint[] = [];
      const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), deposits: core.deposits!, onDeposit: (_h, _c, a) => void deposits.push(a) }) });
      const leaseId = await opened(api);
      await assert.rejects(api.tick(leaseId, 0), NotCheckedError, name);
      assert.deepEqual(deposits, [], `${name}: no deposit`);
      assert.deepEqual(g.vouchers, [], `${name}: nothing was sent`);
      assert.equal(api.spent(), 0n, name);
      assert.equal(blockedOf(core), 1, name);
      const again = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), deposits: well.deposits!, onDeposit: (_h, _c, a) => void deposits.push(a) }) });
      assert.equal((await again.tick(leaseId, 0)).paidIntervals, 1, name);
      assert.deepEqual(deposits, [300_000n], `${name}: deposited once the program gives the same`);
      assert.equal(blockedOf(well), 0, name);
    } finally {
      await core.stop();
      await well.stop();
      t.done();
    }
  }));
});

test('deposit in charge: a deposit the door\'s rule refuses is refused without a question', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  let asked = 0;
  const deposits: DepositCore = { inCharge: true, ask: () => void asked++, held: () => undefined, decide: async () => (asked++, true) };
  try {
    const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit({ deposit: 300_000n, cap: 1_000_000n, tier: 800_000n, locked: 0n }), deposits }) });
    await assert.rejects(api.tick(await opened(api), 0), CapitalCapError);
    assert.equal(asked, 0);
    assert.deepEqual(g.vouchers, []);
  } finally {
    t.done();
  }
});

test('deposit in charge: a call that times out while kind 3 waits for the program is not the host\'s fault, and is sent again', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  let answer!: (yes: boolean) => void;
  let slow = true;
  const held: string[] = [];
  const deposits: DepositCore = {
    inCharge: true, ask: () => undefined, held: (why) => void held.push(why),
    decide: (_h, _q, ours) => (slow ? new Promise<boolean>((r) => (answer = r)) : Promise.resolve('give' in ours)),
  };
  try {
    const paid: bigint[] = [];
    const api = t.apiFor({ timeoutMs: 300, payer: t.payerFor({ depositFor: ruledDeposit(), deposits, onDeposit: (_h, _c, a) => void paid.push(a) }) });
    const leaseId = await opened(api);
    await assert.rejects(api.tick(leaseId, 0), NotCheckedError);
    assert.equal(api.spent(), 0n, 'nothing booked against the host');
    answer(true);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual([g.vouchers, paid], [[], []], 'and nothing signed later');
    assert.ok(held.some((w) => /ran out of time/.test(w)), held.join('; '));
    slow = false;
    assert.equal((await api.tick(leaseId, 0)).paidIntervals, 1, 'the same tick is paid once the program answers');
    assert.deepEqual(paid, [300_000n]);
  } finally {
    t.done();
  }
});

test('deposit in charge: capital that moves while the program is asked signs nothing', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const q = { deposit: 300_000n, cap: 1_000_000n, tier: 0n, locked: 0n };
  // Another host's deposit is booked while this one waits for its yes: the standing's total is no longer what was asked.
  const depositFor = Object.assign(() => 300_000n, { ruling: () => ({ question: { ...q }, answer: depositVerdict(q) }) });
  const held: string[] = [];
  const deposits: DepositCore = { inCharge: true, ask: () => undefined, held: (why) => void held.push(why), decide: async () => ((q.tier = 800_000n), true) };
  try {
    const paid: bigint[] = [];
    const api = t.apiFor({ payer: t.payerFor({ depositFor, deposits, onDeposit: (_h, _c, a) => void paid.push(a) }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.deepEqual([paid, g.vouchers], [[], []]);
    assert.ok(held.some((w) => /capital moved/.test(w)), held.join('; '));
  } finally {
    t.done();
  }
});

test('capital: in charge a deposit is signed on its yes to both totals only, with kind 3 on or off; in shadow it changes nothing', async () => {
  const risk = { host: { deposited: 0n, charged: 0n }, standing: [{ deposited: 0n, charged: 0n }], locked: 0n, tier: 0n };
  const q = { deposit: 300_000n, cap: 1_000_000n, tier: 0n, locked: 0n };
  const depositFor = Object.assign(() => 300_000n, { ruling: () => ({ question: q, answer: depositVerdict(q), risk }) });
  const wrong = nodeProgram(FAKE_CORE.replace("' risk ' + risk", "' risk ' + (hosts.length === 2 ? risk + 1n : risk)"));
  for (const [name, how, mode, deposit, pays] of [
    ['yes', nodeProgram(FAKE_CORE), 'on', 'on', true], ['yes, kind 3 off', nodeProgram(FAKE_CORE), 'on', 'off', true],
    ['another total', wrong, 'on', 'on', false], ['another total, kind 3 off', wrong, 'on', 'off', false], ['silent', UNFIT.silent!, 'on', 'off', false],
    ['another total in shadow', wrong, 'shadow', 'off', true],
  ] as const) {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const t = await setup(g.gate);
    const core = chargeCore({ ...how, inCharge: false, capital: mode, deposit, answerMs: 2000, waitMs: name === 'silent' ? 100 : 2000 });
    try {
      const deposits: bigint[] = [];
      const api = t.apiFor({ payer: t.payerFor({ depositFor, risks: core.risks!, ...(core.deposits ? { deposits: core.deposits } : {}), onDeposit: (_h, _c, a) => void deposits.push(a) }) });
      const leaseId = await opened(api);
      if (pays) assert.equal((await api.tick(leaseId, 0)).paidIntervals, 1, name);
      else {
        await assert.rejects(api.tick(leaseId, 0), NotCheckedError, name);
        assert.deepEqual(g.vouchers, [], `${name}: nothing was sent`);
        assert.equal(api.spent(), 0n, name);
        assert.equal(blockedOf(core), 1, name);
      }
      assert.deepEqual(deposits, pays ? [300_000n] : [], name);
    } finally {
      await core.stop();
      t.done();
    }
  }
});

test('capital in charge: a deposit whose ruling has no capital question is not signed', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const held: string[] = [];
  const risks: RiskCore = { inCharge: true, ask: () => undefined, held: (why) => void held.push(why), decide: async () => true };
  try {
    const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), risks }) });
    await assert.rejects(api.tick(await opened(api), 0), NotCheckedError);
    assert.deepEqual(g.vouchers, []);
    assert.ok(held.some((w) => /no capital at risk/.test(w)), held.join('; '));
  } finally {
    t.done();
  }
});

/** Hosts that passed a probe, sharing one door payer and one capital book: deposits of 300000 under a cap of 1000000. */
async function fiveHosts(gate: Gate) {
  const t = await setup(gate);
  const dir = mkdtempSync(join(tmpdir(), 'five-hosts-'));
  const ids = Array.from({ length: 5 }, (_, i) => `${i + 1}`.repeat(64));
  const book = new CapitalBook(join(dir, 'capital.json'));
  const depositFor = capitalAllocator({ registry: listedRegistry(dir, ids), locked: (h) => book.locked(h), probeDeposit: 100_000n, probeCap: 1_000_000n, hostDeposit: 300_000n, hostCap: 1_000_000n });
  return { t, ids, book, depositFor };
}

const leaseOn = async (api: HostApi): Promise<string> => (await api.open(JOB)).leaseId;

test('deposit on: five hosts ask while the program is slow: the tier cap holds', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const { t, ids, book, depositFor } = await fiveHosts(g.gate);
  // Each answer takes 200 ms, all inside the 3 s a decision may wait.
  const deposits: DepositCore = { inCharge: true, ask: () => undefined, held: () => undefined, decide: async (_h, _q, ours) => (await new Promise((r) => setTimeout(r, 200)), 'give' in ours) };
  try {
    const payer = t.payerFor({ depositFor, deposits, onDeposit: (h, _c, a) => book.deposited(h, a) });
    const apis = ids.map((hostId) => t.apiFor({ payer, hostId }));
    const leases = await Promise.all(apis.map(leaseOn));
    const ends = await Promise.allSettled(apis.map((api, i) => api.tick(leases[i]!, 0)));
    const locked = ids.map((h) => book.locked(h));
    assert.equal(locked.reduce((a, b) => a + b, 0n), 900_000n, `at most the cap: ${locked.join(' ')}`);
    assert.deepEqual(ends.map((e) => e.status === 'fulfilled' ? 'paid' : (e.reason as Error).name).sort(), ['CapitalCapError', 'CapitalCapError', 'paid', 'paid', 'paid']);
  } finally {
    t.done();
  }
});

test('deposit on: a deposit that fails releases the turn', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const { t, ids, book, depositFor } = await fiveHosts(g.gate);
  let first = true;
  const deposits: DepositCore = { inCharge: true, ask: () => undefined, held: () => undefined, decide: async (_h, _q, ours) => (first ? ((first = false), false) : 'give' in ours) };
  try {
    const payer = t.payerFor({ depositFor, deposits, onDeposit: (h, _c, a) => book.deposited(h, a) });
    const [a, b, c] = ids.map((hostId) => t.apiFor({ payer, hostId, timeoutMs: 2000 }));
    // A refusal, then a host over the cap: each ends its attempt and frees the turn for the next.
    await assert.rejects(a!.tick(await leaseOn(a!), 0), NotCheckedError);
    book.deposited(ids[3]!, 1_000_000n);
    await assert.rejects(b!.tick(await leaseOn(b!), 0), CapitalCapError);
    book.withdrawn(ids[3]!, 1_000_000n);
    const started = Date.now();
    assert.equal((await c!.tick(await leaseOn(c!), 0)).paidIntervals, 1);
    assert.ok(Date.now() - started < 1500, 'it did not wait for a turn nobody holds');
    assert.equal(book.locked(ids[2]!), 300_000n);
  } finally {
    t.done();
  }
});

/** A kind 2 in charge that holds host `held`'s first voucher, which is signed after its deposit is sized and before it is booked. */
function holdingRanges(held: string) {
  let release!: () => void;
  let reached!: () => void;
  const there = new Promise<void>((r) => (reached = r));
  const ranges: RangesCore = {
    inCharge: true, ask: () => undefined, held: () => undefined, differs: () => undefined,
    decide: (h, _q, ours) => (h === held ? (reached(), new Promise<boolean>((r) => (release = () => r('take' in ours)))) : Promise.resolve('take' in ours)),
  };
  return { ranges, there, release: () => release() };
}

test('deposit off or in shadow: two deposits are not serialized', async () => {
  for (const mode of ['off', 'shadow'] as const) {
    const g = ledgerGate(() => ({ do: 'settle' }));
    const { t, ids, book, depositFor } = await fiveHosts(g.gate);
    const hold = holdingRanges(ids[0]!);
    const deposits: DepositCore | undefined = mode === 'off' ? undefined : { inCharge: false, ask: () => undefined, held: () => undefined, decide: async () => false };
    try {
      const payer = t.payerFor({ depositFor, ranges: hold.ranges, ...(deposits ? { deposits } : {}), onDeposit: (h, _c, a) => book.deposited(h, a) });
      const [a, b] = ids.map((hostId) => t.apiFor({ payer, hostId }));
      const first = a!.tick(await leaseOn(a!), 0);
      await hold.there;
      // The first host's deposit is sized and not yet booked: the second is not held behind it.
      assert.equal((await b!.tick(await leaseOn(b!), 0)).paidIntervals, 1, mode);
      assert.deepEqual([book.locked(ids[0]!), book.locked(ids[1]!)], [0n, 300_000n], mode);
      hold.release();
      assert.equal((await first).paidIntervals, 1, mode);
      assert.equal(book.locked(ids[0]!), 300_000n, mode);
    } finally {
      t.done();
    }
  }
});

test('deposit on: a deposit waits for the one before it to be booked, as the door\'s own wait', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const { t, ids, book, depositFor } = await fiveHosts(g.gate);
  const hold = holdingRanges(ids[0]!);
  const deposits: DepositCore = { inCharge: true, ask: () => undefined, held: () => undefined, decide: async (_h, _q, ours) => 'give' in ours };
  try {
    const payer = t.payerFor({ depositFor, ranges: hold.ranges, deposits, onDeposit: (h, _c, a) => book.deposited(h, a) });
    const a = t.apiFor({ payer, hostId: ids[0]! });
    const b = t.apiFor({ payer, hostId: ids[1]!, timeoutMs: 300 });
    const first = a.tick(await leaseOn(a), 0);
    await hold.there;
    // Its turn does not come within its own time limit: not checked, nothing signed, not the host's fault.
    const lease = await leaseOn(b);
    await assert.rejects(b.tick(lease, 0), NotCheckedError);
    assert.equal(b.spent(), 0n);
    assert.equal(book.locked(ids[1]!), 0n);
    hold.release();
    assert.equal((await first).paidIntervals, 1);
    const again = t.apiFor({ payer, hostId: ids[1]! });
    assert.equal((await again.tick(lease, 0)).paidIntervals, 1, 'and once the turn is free, the same tick is paid');
    assert.deepEqual([book.locked(ids[0]!), book.locked(ids[1]!)], [300_000n, 300_000n]);
  } finally {
    t.done();
  }
});

test('deposit on: no yes: retry_later, host not blamed, lease running, alert raised', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(g.gate);
  const dir = mkdtempSync(join(tmpdir(), 'core-deposit-on-'));
  const stateFile = join(dir, 'core-state.json');
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile, deposit: 'on', answerMs: 20_000, waitMs: 20_000, log: () => undefined, ...DEPOSIT_REFUSES });
  const registry = listedRegistry(dir, [HOST_ID]);
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), deposits: core.deposits! }) });
  const server = doorApp({
    offers: async () => [{ ...t.offer, expiresAt: T0 + 3_600_000 }], api: () => api, registry, ledger, x402: 'free-for-tests', now: () => T0,
    webDir: join(dir, 'no-web'), dataDir: dir,
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const door = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(door + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  try {
    const open = await post('/v1/leases', { offerId: `${HOST_ID}:${t.offer.id}`, urls: ['https://example.com/a'] });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const leaseId = open.body.leaseId as string;
    const tick = await post(`/v1/leases/${leaseId}/ticks`, { index: 0 });
    assert.deepEqual(tick, { status: 503, body: { error: 'retry_later' } });
    assert.deepEqual(g.vouchers, [], 'nothing was signed');
    const rec = ledger.get(leaseId)!;
    assert.deepEqual([rec.losses, rec.stopped, rec.ticksPaidToHost, rec.nextIndex], [0n, false, 0, 0], 'no loss, not stopped, the same index next');
    assert.equal(registry.get(HOST_ID)!.leases.hostFailed, 0, 'the host is not blamed');
    assert.equal(t.store.get(leaseId)?.state, 'awaiting_first_tick', "the host's lease goes on");
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { blocked: number; why: string };
    assert.equal(state.blocked, 1);
    assert.match(state.why, /no yes to a deposit of give 300000/);
  } finally {
    server.closeAllConnections();
    server.close();
    await core.stop();
    t.done();
  }
});

// The door's own checks and the host's time (30 s a call in production; here a tenth of it).

/** Kinds 1, 2 and 3 in charge, each answering yes after `ms`. */
function slowYes(ms: number) {
  const held: string[] = [];
  const wait = (yes: boolean) => new Promise<boolean>((r) => setTimeout(() => r(yes), ms));
  const own = { inCharge: true, ask: () => undefined, held: (why: string) => void held.push(why) };
  const core = { ...own, signed: () => undefined, decide: (_h: string, _q: unknown, ours: object) => wait('sign' in ours) } as unknown as CoreShadow;
  const ranges: RangesCore = { ...own, differs: () => undefined, decide: (_h, _q, ours) => wait('take' in ours) };
  const deposits: DepositCore = { ...own, decide: (_h, _q, ours) => wait('give' in ours) };
  return { core, ranges, deposits, held };
}
/** `gate`, its answer to a paid request `ms` late. */
const lateHost = (gate: Gate, ms: number): Gate => async (req, res, next) => {
  if (req.get('payment-signature')) await new Promise((r) => setTimeout(r, ms).unref());
  return gate(req, res, next);
};

test('in charge: the door\'s own checks are not taken from the host\'s time: each kind answers after 2.9 s, an honest host after 25 s (a tenth of each)', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(lateHost(g.gate, 2500));
  const { held, ...cores } = slowYes(290);
  try {
    const api = t.apiFor({ timeoutMs: 3000, depositTimeoutMs: 3000, payer: t.payerFor({ depositFor: ruledDeposit(), ...cores }) });
    const leaseId = await opened(api);
    // A first deposit: kinds 1, 3 and 2, 870 ms. Then a voucher alone: kinds 1 and 2, 580 ms.
    for (const [index, checks] of [[0, 870], [1, 580]] as const) {
      const at = Date.now();
      assert.equal((await api.tick(leaseId, index)).paidIntervals, index + 1);
      assert.ok(Date.now() - at >= 2500 + checks - 20, 'the checks and the host together took longer than the host\'s limit');
    }
    assert.equal(api.spent(), PRICE * 2n, 'what was paid, and nothing booked as perhaps paid');
    assert.deepEqual(held, []);
  } finally {
    t.done();
  }
});

test('in charge: a host that does not answer still gets its own limit and no more, and is blamed', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(lateHost(g.gate, 20_000));
  const { held, ...cores } = slowYes(200);
  try {
    const api = t.apiFor({ timeoutMs: 800, depositTimeoutMs: 800, payer: t.payerFor({ depositFor: ruledDeposit(), ...cores }) });
    const leaseId = await opened(api);
    const at = Date.now();
    await assert.rejects(api.tick(leaseId, 0), SendTimeoutError);
    const took = Date.now() - at;
    assert.ok(took >= 1350 && took < 4000, `took ${took} ms: 600 of checks and 800 of the host's`);
    assert.equal(api.spent(), PRICE, 'it may have been paid');
  } finally {
    t.done();
  }
});

test('in charge: checks that leave less than MIN_SEND_MS of the caller\'s deadline send nothing, as the door\'s own wait', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  for (const kind of ['core', 'ranges', 'deposits'] as const) {
    const t = await setup(g.gate);
    const { held, ...cores } = slowYes(400);
    try {
      const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), [kind]: cores[kind] }) });
      const leaseId = await opened(api);
      const at = Date.now();
      await assert.rejects(api.tick(leaseId, 0, { deadline: T0 + MIN_SEND_MS + 300 }), NotCheckedError, kind);
      assert.ok(Date.now() - at < 2000, kind);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(api.spent(), 0n, kind);
      assert.deepEqual(g.vouchers, [], `${kind}: nothing was sent, then or later`);
      assert.ok(held.some((w) => /ran out of time/.test(w)), `${kind}: ${held.join('; ')}`);
      assert.equal((await api.tick(leaseId, 0, { deadline: T0 + 60_000 })).paidIntervals, 1, `${kind}: the same tick is paid with time enough`);
      g.vouchers.length = 0;
    } finally {
      t.done();
    }
  }
});

test('in charge: the caller\'s deadline still ends a call whose host does not answer after slow checks', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await setup(lateHost(g.gate, 20_000));
  const { held, ...cores } = slowYes(100);
  try {
    const api = t.apiFor({ payer: t.payerFor({ depositFor: ruledDeposit(), ...cores }) });
    const leaseId = await opened(api);
    const at = Date.now();
    await assert.rejects(api.tick(leaseId, 0, { deadline: T0 + MIN_SEND_MS + 1000 }), SendTimeoutError);
    const took = Date.now() - at;
    assert.ok(took >= 5900 && took < 8000, `took ${took} ms`);
    assert.deepEqual(held, []);
  } finally {
    t.done();
  }
});

test('deposit on: a CapitalCapError raised inside the turn releases it: the next deposit proceeds', async () => {
  const g = ledgerGate(() => ({ do: 'settle' }));
  const { t, ids } = await fiveHosts(g.gate);
  const deposits: DepositCore = { inCharge: true, ask: () => undefined, held: () => undefined, decide: async (_h, _q, ours) => 'give' in ours };
  // Less than the channel needs: not `over_cap`, so it is refused only once the deposit is sized, in its turn.
  let gives = 1n;
  const depositFor: DepositFor = Object.assign(() => gives, { ruling: () => ({ question: { deposit: gives, cap: 1_000_000n, tier: 0n, locked: 0n }, answer: { give: gives } }) });
  try {
    const payer = t.payerFor({ depositFor, deposits });
    const [a, b] = ids.map((hostId) => t.apiFor({ payer, hostId, timeoutMs: 2000 }));
    const lease = await leaseOn(a!);
    await assert.rejects(a!.tick(lease, 0), CapitalCapError);
    gives = 300_000n;
    assert.equal((await b!.tick(await leaseOn(b!), 0)).paidIntervals, 1, 'another host\'s');
    assert.equal((await a!.tick(lease, 0)).paidIntervals, 1, 'and the same host\'s');
  } finally {
    t.done();
  }
});

// A voucher that has left the door in a call is booked, and the host answers for it, whatever the door's checks do afterwards.

/** One tick, with 6 s of deadline unless said, on a funded channel, against a host that keeps the first voucher and answers it "mismatch", claiming it as charged, after `stall` ms. */
async function keptVoucher(o: { stall: number; deadline?: number; timeoutMs?: number; kinds: { core?: CoreShadow; ranges?: RangesCore } }) {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v } : { do: 'settle' }));
  const t = await funded(lateHost(g.gate, o.stall));
  try {
    const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
    const api = t.apiFor({ ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }), payer: t.payerFor({ readContract, ...o.kinds }) });
    const leaseId = await opened(api);
    const error = await api.tick(leaseId, 0, { deadline: T0 + (o.deadline ?? 6000) }).then(() => assert.fail('paid'), (e: Error) => e);
    return { error, spent: api.spent(), vouchers: g.vouchers.length };
  } finally {
    t.done();
  }
}
/** Kind 1 in charge: the door's own rule, answered by `nth(n)` for its nth question. */
const kind1 = (nth: (n: number) => boolean | Promise<boolean> = () => true): CoreShadow => {
  let n = 0;
  return { inCharge: true, ask: () => undefined, signed: () => undefined, held: () => undefined, decide: async (_h: string, _q: unknown, ours: object) => (await nth(++n)) && 'sign' in ours } as unknown as CoreShadow;
};

test('in charge: a host that keeps the voucher, stalls until under 5 s are left and answers "mismatch" is booked and blamed as with time to spare', async () => {
  for (const deadline of [6000, 60_000]) {
    const { error, spent, vouchers } = await keptVoucher({ stall: 1300, deadline, kinds: { core: kind1() } });
    assert.ok(error instanceof HostError && error.error === 'unexpected_payment', `${deadline}: ${error.name}: ${error.message}`);
    assert.equal(spent, PRICE, `${deadline}: the voucher sent is booked`);
    assert.equal(vouchers, 1, `${deadline}: and no second one signed`);
  }
});

test('in charge: with a voucher out, a second check that gives no yes, or outlasts the call, is not the door\'s own wait: the tick is booked', async () => {
  // Tick 0 is paid. The host keeps tick 1's voucher and answers "mismatch" under tick 0's: the door's rule allows that voucher
  // again, so the program is asked a third time. It says no, or never answers.
  let late!: (yes: boolean) => void;
  for (const [name, third, o] of [
    ['no yes', () => false, {}],
    ['never answers', () => new Promise<boolean>((r) => (late = r)), { timeoutMs: 600 }],
  ] as const) {
    const g: ReturnType<typeof ledgerGate> = ledgerGate((n) => (n === 2 ? { do: 'mismatch', under: g.vouchers[0]! } : { do: 'settle' }));
    const t = await funded(g.gate);
    try {
      const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
      let asked = 0;
      const api = t.apiFor({ ...o, payer: t.payerFor({ readContract, core: kind1((n) => ((asked = n), n === 3 ? third() : true)) }) });
      const leaseId = await opened(api);
      await api.tick(leaseId, 0);
      const error = await api.tick(leaseId, 1).then(() => assert.fail('paid'), (e: Error) => e);
      assert.equal(asked, 3, name);
      assert.ok(name === 'no yes' ? error instanceof HostError && error.error === 'unexpected_payment' : error instanceof SendTimeoutError, `${name}: ${error.name}`);
      assert.equal(api.spent(), PRICE * 2n, `${name}: the voucher that is out is booked, once`);
      if (name === 'never answers') late(true);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(g.vouchers.length, 2, `${name}: nothing more is sent`);
      assert.equal((JSON.parse(readFileSync(join(t.channelDir, HOST_ID, 'unanswered.json'), 'utf8')) as Record<string, string>)[askChannelId()], '60000', `${name}: and the host may still charge it`);
      await assert.rejects(api.tick(leaseId, 1), (e: unknown) => e instanceof HostError && e.error === 'duplicate', `${name}: the index is not sent again`);
    } finally {
      t.done();
    }
  }
});

test('in charge: with a voucher out, a yes that leaves under 5 s does not end the call: the same voucher goes out again', async () => {
  const g: ReturnType<typeof ledgerGate> = ledgerGate((n) => (n === 2 ? { do: 'mismatch', under: g.vouchers[0]! } : { do: 'settle' }));
  const t = await funded(lateHost(g.gate, 1300));
  try {
    const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
    const api = t.apiFor({ payer: t.payerFor({ readContract, core: kind1() }) });
    const leaseId = await opened(api);
    await api.tick(leaseId, 0);
    assert.equal((await api.tick(leaseId, 1, { deadline: T0 + 6000 })).paidIntervals, 2);
    assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), ['55000', '60000', '60000']);
    assert.equal(api.spent(), PRICE * 2n);
  } finally {
    t.done();
  }
});

test('in charge: a voucher kept from a deposit tick is booked when the door\'s own pending deposit stops the second payment', async () => {
  const ranges: RangesCore = { inCharge: true, ask: () => undefined, held: () => undefined, differs: () => undefined, decide: async () => true };
  for (const [name, kinds] of [['kind 1', { core: kind1() }], ['kinds 1 and 2', { core: kind1(), ranges }]] as const) {
    const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v, charged: 0n } : { do: 'settle' }));
    const t = await setup(g.gate);
    try {
      const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map()).readContract, ...kinds }) });
      const leaseId = await opened(api);
      await assert.rejects(api.tick(leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 402 && e.error === 'unexpected_payment', name);
      assert.equal(g.vouchers.length, 1, `${name}: one payment sent`);
      assert.equal(api.spent(), PRICE, `${name}: booked, once`);
      // Before any voucher has left, the same refusal is still the door's own and books nothing.
      await assert.rejects(api.tick(leaseId, 1), DepositPendingError, name);
      assert.equal(api.spent(), PRICE, name);
    } finally {
      t.done();
    }
  }
});

test('in charge: a refusal by the door\'s own rule with under 5 s left is the host\'s, not the door\'s own wait', async () => {
  // The host asks for more than was agreed to be charged before the call: refused with no voucher sent.
  const g = ledgerGate(() => ({ do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const readContract = fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract;
    const ranges: RangesCore = { inCharge: true, ask: () => undefined, held: () => undefined, differs: () => undefined, decide: async () => true };
    const api = t.apiFor({ payer: t.payerFor({ readContract: async (a) => (await new Promise((r) => setTimeout(r, 1300)), readContract(a)), ranges, core: kind1() }) });
    const leaseId = await opened(api);
    // The tick has had its price, on another channel; this channel has no record, so the check reads the chain, slowly.
    writeFileSync(join(t.channelDir, HOST_ID, 'ticks.json'), JSON.stringify({ other: { charged: '0', leases: { [leaseId]: { index: 0, ranges: [['0', '5000']] } } } }));
    await new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) }).delete(askChannelId());
    await assert.rejects(api.tick(leaseId, 0, { deadline: T0 + 6000 }), (e: unknown) => e instanceof HostError && e.error === 'already_paid');
    assert.equal(g.vouchers.length, 0);
    assert.equal(api.spent(), PRICE);
  } finally {
    t.done();
  }
});

test('a host that omits PAYMENT-RESPONSE after receiving a signed voucher still counts as spent and is never re-sent', async () => {
  let mode: 'settle' | 'steal_409' = 'settle';
  const paid: Array<{ payload: Record<string, unknown> }> = [];
  let charged = 0n;
  const gate: Gate = async (req, res, next) => {
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [ASK] }));
      return void res.status(402).json({});
    }
    paid.push(decodePaymentSignatureHeader(header) as unknown as { payload: Record<string, unknown> });
    if (mode === 'settle') {
      charged += PRICE;
      res.setHeader(
        'PAYMENT-RESPONSE',
        encodePaymentResponseHeader({
          success: true,
          transaction: '',
          network: 'eip155:8453',
          extra: { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: String(charged) } },
        }),
      );
      return next();
    }
    // Pocket the signed voucher without sending PAYMENT-RESPONSE and answer 409 lease_done.
    res.status(409).json({ error: 'lease_done' });
  };
  const t = await setup(gate);
  try {
    const api = t.apiFor();
    const first = await api.open(JOB);
    await api.tick(first.leaseId, 0);
    assert.equal(api.spent(), PRICE);

    mode = 'steal_409';
    const second = await api.open(JOB);
    await assert.rejects(api.tick(second.leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'lease_done');
    assert.equal(paid.length, 2);
    assert.equal(paid[1]!.payload.type, 'voucher');
    assert.equal(api.spent(), 2n * PRICE, 'the unacknowledged signed voucher still counts as spent');

    await assert.rejects(api.tick(second.leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'duplicate');
    assert.equal(paid.length, 2, 'the retry signed nothing');
  } finally {
    t.done();
  }
});

test('a storage read failing while noting a booked voucher does not fail a tick the host answered 2xx', async () => {
  // The host pockets the voucher and answers 200 duplicate with no PAYMENT-RESPONSE, and the channel
  // record is unreadable by the time noteBooked reads it: noting the pocketed voucher is best-effort,
  // as on the error path, so the answered tick still comes back 2xx.
  let t!: Awaited<ReturnType<typeof funded>>;
  const gate: Gate = async (req, res) => {
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [ASK] }));
      return void res.status(402).json({});
    }
    writeFileSync(join(t.channelDir, HOST_ID, 'client', `${askChannelId()}.json`), 'not json');
    res.status(200).json({ paidIntervals: 1, paidThrough: T0 + 30_000, duplicate: true });
  };
  t = await funded(gate);
  try {
    const payer = t.payerFor();
    const api = t.apiFor({ payer });
    const { leaseId } = await api.open(JOB);
    const pay = payer.paidFetch(t.offer, PRICE);
    const path = `/v1/leases/${leaseId}/ticks`;
    const body = JSON.stringify({ index: 0 });
    const auth = await signDoorRequest(DOOR, new URL(t.offer.url).origin, 'POST', path, body, T0);
    const res = await pay(`${t.offer.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body });
    assert.equal(res.status, 200, 'the answered tick is not turned into a failure by the noting read');
  } finally {
    t.done();
  }
});

test('pocketed vouchers on two channels are both noted as unanswered', async () => {
  // One tick paid on the first channel, the next on a second channel config: both vouchers are
  // pocketed, and both must be remembered for later mismatch recovery. (Within one call the x402
  // client's corrective retry re-signs the original channel, so the per-channel map in paidFetch is
  // what keeps this true if a call ever does sign on two.)
  const ASK_B: PaymentRequirements = { ...ASK, extra: { ...ASK.extra, receiverAuthorizer: '0x' + '5'.repeat(40) } };
  const configB = new BatchSettlementEvmScheme({ address: DOOR.address, signTypedData: async () => '0x' }, { salt: channelSalt(HOST_ID) }).buildChannelConfig(ASK_B);
  const channelB = computeChannelId(configB, ASK_B.network).toLowerCase();
  let paidCount = 0;
  const gate: Gate = async (req, res) => {
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (header === undefined) {
      res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: req.originalUrl }, accepts: [paidCount === 0 ? ASK : ASK_B] }));
      return void res.status(402).json({});
    }
    paidCount++;
    res.status(409).json({ error: 'lease_done' });
  };
  const t = await funded(gate);
  try {
    await new FileClientChannelStorage({ directory: join(t.channelDir, HOST_ID) }).set(channelB, { chargedCumulativeAmount: '0', balance: '500000', totalClaimed: '0' });
    const api = t.apiFor();
    const first = await api.open(JOB);
    await assert.rejects(api.tick(first.leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'lease_done');
    const second = await api.open(JOB);
    await assert.rejects(api.tick(second.leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 409 && e.error === 'lease_done');
    assert.equal(paidCount, 2, 'one voucher signed on each channel');
    const noted = JSON.parse(readFileSync(join(t.channelDir, HOST_ID, 'unanswered.json'), 'utf8')) as Record<string, string>;
    assert.deepEqual(noted, { [askChannelId()]: '55000', [channelB]: '5000' }, 'both channels are remembered');
    assert.equal(api.spent(), 2n * PRICE, 'both pocketed vouchers are booked');
  } finally {
    t.done();
  }
});

test('steal, restart, recovery: the pocketed amount is not booked a second time after a restart', async () => {
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'fail' } : n === 2 ? { do: 'mismatch', under: g.vouchers[0]! } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    const first = await t.api.open(JOB);
    await assert.rejects(t.api.tick(first.leaseId, 0), (e: unknown) => e instanceof HostError && e.status === 500);
    assert.equal(t.api.spent(), PRICE, 'the pocketed voucher is booked at the steal');
    assert.deepEqual(JSON.parse(readFileSync(join(t.channelDir, HOST_ID, 'counted-unacked.json'), 'utf8')), { [askChannelId()]: String(PRICE) }, 'the booked baseline is kept on disk');

    // A restarted door: a new payer and api over the same channel dir, with no in-memory baseline.
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract }) });
    const second = await api.open(JOB);
    await api.tick(second.leaseId, 0);
    assert.equal(api.spent(), PRICE, 'recovery books only its own tick, not the stolen price again');
    assert.deepEqual(JSON.parse(readFileSync(join(t.channelDir, HOST_ID, 'counted-unacked.json'), 'utf8')), { [askChannelId()]: '0' }, 'the baseline clears once the record catches up');
  } finally {
    t.done();
  }
});

test('a legacy unanswered.json with no counted baseline still loads, and recovery does not double-book', async () => {
  // The shape written before the baseline was kept: channel id to the unanswered voucher, nothing else.
  const g = ledgerGate((n, v) => (n === 1 ? { do: 'mismatch', under: v } : { do: 'settle' }));
  const t = await funded(g.gate);
  try {
    mkdirSync(join(t.channelDir, HOST_ID), { recursive: true });
    writeFileSync(join(t.channelDir, HOST_ID, 'unanswered.json'), JSON.stringify({ [askChannelId()]: '55000' }));
    assert.deepEqual(t.payerFor().countedUnacked(HOST_ID), new Map([[askChannelId(), PRICE]]), 'the already-booked excess is derived from the legacy file');
    const api = t.apiFor({ payer: t.payerFor({ readContract: fakeChain(new Map([[askChannelId(), [500_000n, 0n]]])).readContract }) });
    const { leaseId } = await api.open(JOB);
    await api.tick(leaseId, 0);
    assert.deepEqual(g.vouchers.map((v) => v.maxClaimableAmount), ['55000', '60000'], 'recovery builds on the legacy unanswered voucher');
    assert.equal(api.spent(), PRICE, 'only this tick is booked; the pocketed price was booked before the restart');
  } finally {
    t.done();
  }
});

test('a signed channel missing from channels() books at most this call\'s price, not its whole cumulative', async () => {
  const ch = '0x' + 'a'.repeat(64);
  const payerWith = (channels: Array<{ channelId: string; charged: bigint }>): DoorPayer =>
    ({
      address: DOOR.address,
      account: DOOR,
      paidFetch: (_o: Offer, _price: bigint, _onDeposit?: () => void, onVoucher?: (channelId: string, maxClaimable: bigint) => void) =>
        (async () => {
          onVoucher?.(ch, 999_000n);
          return Response.json({ error: 'lease_done' }, { status: 409 });
        }) as typeof fetch,
      charged: async () => 0n,
      chargedNow: () => 0n,
      channels: async () => channels.map((c) => ({ ...c, config: {}, balance: 0n })),
      countedUnacked: () => new Map(),
      noteCountedUnacked: () => undefined,
      clearPendingDeposit: () => undefined,
      resyncAll: async () => undefined,
      resync: async () => undefined,
      pinnedChannel: async () => undefined,
      withdrawing: async () => [],
      markWithdrawing: async () => undefined,
      clearWithdrawing: async () => undefined,
    }) as unknown as DoorPayer;
  const tickOnce = async (channels: Array<{ channelId: string; charged: bigint }>): Promise<bigint> => {
    const api = httpHostApi(offerAt('https://host.example'), { payer: payerWith(channels), queue: new HostQueue(), now: () => T0 });
    await assert.rejects(api.tick('f'.repeat(32), 0), (e: unknown) => e instanceof HostError && e.status === 409);
    return api.spent();
  };
  assert.equal(await tickOnce([]), PRICE, 'unknown channel: capped at what this call could have signed');
  assert.equal(await tickOnce([{ channelId: ch, charged: 0n }]), 999_000n, 'a channel recorded at 0 is known, and books its signed excess in full');
});
