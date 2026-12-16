import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import type { HostApi, OpenResult, TickResult } from '../tenant/host-api.js';
import { HOURLY, listedRegistry } from '../tenant/test-host.js';
import type { Lease, Micro, Offer } from '../types.js';
import { DoorLedger } from './ledger.js';
import { ResidentStore } from './residents.js';
import { BountyStore, BOUNTY_DAYS, WATCH_HOURS } from './bounties.js';
import { doorApp, type DoorDeps } from './server.js';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';

const WALLET = getAddress('0x' + 'ab'.repeat(20));
const OTHER = '0x' + '3c'.repeat(20);
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const HOME = homeIdOf(normalizeSshKeys([KEY])!);
const OFFER: Offer = { ...HOURLY, images: ['charter-job-fetch', 'charter-home'], home: { diskGiB: 10, retentionDays: 30, slots: 2, http: true } };
const WEB = `https://h${HOME}.example.test`;
const HOUR = 3_600_000;

const card = (payTo = WALLET) =>
  JSON.stringify({ name: 'Ada', about: 'a resident', payTo, services: [{ name: 'echo', method: 'POST', path: '/echo', priceMicro: 1000 }] });

async function start(o: { fetchCard?: (url: string) => Promise<string>; webOff?: (h: string) => boolean; noResidents?: boolean; firstParty?: string[]; alert?: (m: string) => void; store?: ResidentStore; opensAt?: number; noBounties?: boolean; fundAddress?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bounty-'));
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const store = o.store ?? new ResidentStore();
  const file = join(dir, 'bounty-claims.jsonl');
  const bounties = new BountyStore(file, () => clock.t);
  const clock = { t: 1_000_000 };
  const state = { status: 'running', url: WEB as string | undefined, paidThrough: 9_999_999 };
  let n = 0;
  let spent: Micro = 0n;
  const api: HostApi = {
    open: async (): Promise<OpenResult> => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' }),
    tick: async (_id, index): Promise<TickResult> => ((spent += OFFER.tickPrice), { paidIntervals: index + 1, paidThrough: 31_000, duplicate: false }),
    status: async (id): Promise<Lease> => ({
      id, offerId: OFFER.id, job: { image: 'charter-home', args: {} }, state: state.status as Lease['state'], createdAt: 1, paidIntervals: 1, paidThrough: state.paidThrough,
      ...(state.url ? { access: { ssh: { host: 'h', port: 22, user: 'u' }, http: { url: state.url, port: 8080 } } } : {}),
    }),
    output: async () => Buffer.alloc(0),
    outputPart: async () => ({ part: 0, parts: 1, data: '' }),
    spent: () => spent,
  };
  const deps: DoorDeps = {
    offers: async () => [OFFER],
    api: () => api,
    registry: listedRegistry(dir),
    ledger,
    x402: 'free-for-tests',
    now: () => clock.t,
    webDir: join(dir, 'no-web'),
    dataDir: dir,
    ...(o.webOff ? { webOff: o.webOff } : {}),
    ...(o.fundAddress ? { fundAddress: o.fundAddress } : {}),
    ...(o.noBounties ? {} : { bounties: { store: bounties, opensAt: o.opensAt ?? 500_000, firstParty: new Set(o.firstParty ?? []) } }),
    ...(o.noResidents ? {} : { residents: { store, fetchCard: o.fetchCard ?? (async () => card()), firstParty: new Set(o.firstParty ?? []), ...(o.alert ? { alert: o.alert } : {}) } }),
  };
  const server = doorApp(deps).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, payer: string | null = WALLET) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(payer ? { 'x-test-payer': payer } : {}) }, body: JSON.stringify(body) });
  const d = {
    base, ledger, store, bounties, file, clock, state, post,
    claim: (id: string, b: unknown) => post(`/v1/bounties/${id}/claims`, b, null),
    board: async () => (await (await fetch(base + '/v1/bounties')).json()) as { bounties: Record<string, unknown>[] },
    close: () => void server.close(),
    tick: (id: string, index: number, payer?: string | null) => post(`/v1/leases/${id}/ticks`, { index }, payer),
    list: (id: string, b: unknown = { category: 'inference', wallet: WALLET }) => post(`/v1/leases/${id}/listing`, b),
    residents: () => fetch(base + '/v1/residents'),
    /** A home lease with `hours` paid hours from `payer`. */
    home: async (hours = 24, payer: string | null = WALLET) => {
      const r = await post('/v1/rent', { home: { sshKeys: [KEY] } }, payer);
      assert.equal(r.status, 200);
      const { leaseId } = (await r.json()) as { leaseId: string };
      for (let i = 1; i < hours; i++) assert.equal((await d.tick(leaseId, i, payer)).status, 200);
      return leaseId;
    },
  };
  return d;
}

async function withDoor(o: Parameters<typeof start>[0], run: (d: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  const d = await start(o);
  try {
    await run(d);
  } finally {
    d.close();
  }
}

const errOf = async (r: Response) => ((await r.json()) as { error: string }).error;
const ME = WALLET.toLowerCase();
const TX = '0x' + 'ee'.repeat(32);
const REPORT = 'POST /v1/rent answered 402 with no hint about the header; '.repeat(5);
const statusOf = async (d: Awaited<ReturnType<typeof start>>, id: string) => (await d.board()).bounties.find((b) => b.id === id)!.status;

test('no bounties dep: the routes are not mounted', async () => {
  await withDoor({ noBounties: true }, async (d) => {
    assert.equal((await fetch(d.base + '/v1/bounties')).status, 404);
  });
});

test('the board lists four open bounties and never a claim\'s wallet, lease or report', async () => {
  await withDoor({}, async (d) => {
    const id = await d.home(1);
    assert.equal((await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: REPORT })).status, 201);
    const text = await (await fetch(d.base + '/v1/bounties')).text();
    const board = JSON.parse(text) as { bounties: Record<string, unknown>[]; closesAt: number; opensAt: number };
    assert.deepEqual(board.bounties.map((b) => b.id), ['rent-cold', 'watch-door', 'paid-inference', 'list-and-sell']);
    assert.ok(board.bounties.every((b) => b.status === 'open'));
    assert.equal(board.bounties[0]!.pendingClaims, 1);
    assert.equal(board.closesAt - board.opensAt, BOUNTY_DAYS * 86_400_000);
    for (const secret of [ME, id, 'no hint about the header']) assert.equal(text.includes(secret), false, secret);
  });
});

test('a claim is checked: shape, lease, first party, payer, one per lease', async () => {
  await withDoor({ firstParty: [OTHER.toLowerCase()] }, async (d) => {
    const id = await d.home(1);
    assert.equal(await errOf(await d.claim('nope', {})), 'not_found');
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: 'too short' })), 'bad_request');
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: 'x', leaseId: id, report: REPORT })), 'bad_request');
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: ME, leaseId: 'f'.repeat(32), report: REPORT })), 'unknown_lease');
    const mine = await d.home(1, OTHER);
    assert.equal(await errOf(await d.claim('paid-inference', { payoutWallet: OTHER, leaseId: mine, txHash: TX })), 'first_party');
    // Someone else's lease cannot be claimed: the payout goes only to the lease's payer.
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: '0x' + '77'.repeat(20), leaseId: id, report: REPORT })), 'wallet_not_payer');
    const r = await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: REPORT });
    assert.equal(r.status, 201);
    const body = (await r.json()) as { claimId: string; claimToken: string; next: string };
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: REPORT })), 'already_claimed');
    assert.equal((await fetch(d.base + body.next)).status, 403);
    const own = await fetch(d.base + body.next, { headers: { 'x-claim-token': body.claimToken } });
    assert.equal(own.status, 200);
    assert.equal(((await own.json()) as { state: string }).state, 'pending');
  });
});

test('the grant fund and the allowance biller count as first party', async () => {
  const fund = '0x' + '5f'.repeat(20);
  await withDoor({ fundAddress: fund }, async (d) => {
    const id = await d.home(1, fund);
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: fund, leaseId: id, report: REPORT })), 'first_party');
  });
});

test('a lease opened before the bounties opened cannot claim, nor can a home that lived here before', async () => {
  await withDoor({ opensAt: 2_000_000 }, async (d) => {
    const old = await d.home(1);
    d.clock.t = 2_000_000;
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: ME, leaseId: old, report: REPORT })), 'lease_too_old');
    const again = await d.home(1);
    assert.equal(await errOf(await d.claim('rent-cold', { payoutWallet: ME, leaseId: again, report: REPORT })), 'not_new');
  });
});

test('not open before opensAt, closed after 30 days', async () => {
  await withDoor({ opensAt: 2_000_000 }, async (d) => {
    assert.equal(await statusOf(d, 'rent-cold'), 'not_open');
    assert.equal(await errOf(await d.claim('rent-cold', {})), 'not_open');
    d.clock.t = 2_000_000 + BOUNTY_DAYS * 86_400_000;
    assert.equal(await statusOf(d, 'rent-cold'), 'closed');
  });
});

test('watch-door needs 168 paid hours since the bounties opened and an https url', async () => {
  await withDoor({ opensAt: 2_000_000 }, async (d) => {
    await d.home(3); // hours before the bounties opened
    d.clock.t = 2_000_000;
    const id = await d.home(2);
    assert.equal(await errOf(await d.claim('watch-door', { payoutWallet: ME, leaseId: id })), 'bad_request');
    const r = await d.claim('watch-door', { payoutWallet: ME, leaseId: id, url: WEB + '/log' });
    assert.equal(r.status, 422);
    assert.deepEqual(await r.json(), { error: 'not_yet', paidHours: 2, needed: WATCH_HOURS });
  });
});

test('watch-door counts only hours paid by the claiming wallet, not grant-fund or other-payer leases on the same home', async () => {
  const fund = '0x' + '5f'.repeat(20);
  await withDoor({ opensAt: 500_000, fundAddress: fund }, async (d) => {
    const payHours = async (hours: number, payer: string) => {
      const r = await d.post('/v1/rent', { home: { sshKeys: [KEY] } }, payer);
      assert.equal(r.status, 200);
      const { leaseId } = (await r.json()) as { leaseId: string };
      for (let i = 1; i < hours; i++) {
        d.clock.t += HOUR;
        assert.equal((await d.tick(leaseId, i, payer)).status, 200);
      }
      d.clock.t += HOUR;
      return leaseId;
    };

    // 167 hours paid by the grant fund on this home, then 1 hour paid by an outside wallet.
    await payHours(WATCH_HOURS - 1, fund);
    const mine = await payHours(1, WALLET);
    const r1 = await d.claim('watch-door', { payoutWallet: ME, leaseId: mine, url: WEB + '/log' });
    assert.equal(r1.status, 422);
    assert.deepEqual(await r1.json(), { error: 'not_yet', paidHours: 1, needed: WATCH_HOURS });

    // Another outside wallet paying 167 hours on the same home also does not count for ME.
    await payHours(WATCH_HOURS - 1, OTHER);
    const r2 = await d.claim('watch-door', { payoutWallet: ME, leaseId: mine, url: WEB + '/log' });
    assert.equal(r2.status, 422);
    assert.deepEqual(await r2.json(), { error: 'not_yet', paidHours: 1, needed: WATCH_HOURS });

    // A second lease paid by the claiming wallet itself brings ME's own paid hours to 168 and passes.
    const mine2 = await payHours(WATCH_HOURS - 1, WALLET);
    const r3 = await d.claim('watch-door', { payoutWallet: ME, leaseId: mine2, url: WEB + '/log' });
    assert.equal(r3.status, 201);
  });
});

test('list-and-sell needs the home listed with a wallet that is not first party; a tx counts once', async () => {
  await withDoor({}, async (d) => {
    const id = await d.home();
    assert.equal(await errOf(await d.claim('list-and-sell', { payoutWallet: ME, leaseId: id, txHash: TX })), 'not_listed');
    assert.equal((await d.list(id)).status, 201);
    assert.equal((await d.claim('list-and-sell', { payoutWallet: ME, leaseId: id, txHash: TX })).status, 201);
    const other = '0x' + '99'.repeat(20);
    const theirs = await d.home(1, other);
    assert.equal(await errOf(await d.claim('paid-inference', { payoutWallet: other, leaseId: theirs, txHash: TX })), 'tx_already_used');
  });
});

test('a claim paid or rejected by the command shows on the running door', async () => {
  await withDoor({}, async (d) => {
    const id = await d.home(1);
    const { claimId, claimToken } = (await (await d.claim('paid-inference', { payoutWallet: ME, leaseId: id, txHash: TX })).json()) as { claimId: string; claimToken: string };
    const payout = '0x' + 'ab'.repeat(32);
    // The command runs in another process, with its own store on the same file.
    new BountyStore(d.file, () => d.clock.t).markPaid(claimId, payout);
    const b = (await d.board()).bounties.find((x) => x.id === 'paid-inference')!;
    assert.equal(b.status, 'taken');
    assert.equal(b.payoutTx, payout);
    const own = (await (await fetch(`${d.base}/v1/bounty-claims/${claimId}`, { headers: { 'x-claim-token': claimToken } })).json()) as { state: string; payoutTx: string };
    assert.deepEqual([own.state, own.payoutTx], ['paid', payout]);
    const other = '0x' + '99'.repeat(20);
    const theirs = await d.home(1, other);
    assert.equal(await errOf(await d.claim('paid-inference', { payoutWallet: other, leaseId: theirs, txHash: '0x' + 'cd'.repeat(32) })), 'taken');
  });
});

test('a rejected claim frees its lease for a new claim', async () => {
  await withDoor({}, async (d) => {
    const id = await d.home(1);
    const { claimId } = (await (await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: REPORT })).json()) as { claimId: string };
    new BountyStore(d.file, () => d.clock.t).reject(claimId, 'no commands named');
    assert.equal((await d.claim('rent-cold', { payoutWallet: ME, leaseId: id, report: REPORT + ' more' })).status, 201);
  });
});
