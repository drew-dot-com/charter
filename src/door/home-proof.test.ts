// Home proof-of-possession: a home's id is a hash of its public keys (public information), so
// opening, pinning and referral-binding take a signature by a private key once the home is claimed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { HostApi, OpenResult, TickResult } from '../tenant/host-api.js';
import { HOURLY, listedRegistry } from '../tenant/test-host.js';
import type { Lease, Micro, Offer } from '../types.js';
import { DoorLedger } from './ledger.js';
import { REFERRALS_FILE, ReferralStore } from './referrals.js';
import { PAYOUTS_FILE, PayoutLog } from './referral-payouts.js';
import { doorApp, type DoorDeps } from './server.js';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';

const ATTACKER_REF = '0x' + '1a'.repeat(20);
const VICTIM_REF = '0x' + '2b'.repeat(20);
const ATTACKER = '0x' + '3c'.repeat(20);
const VICTIM = '0x' + '7d'.repeat(20);
const DOOR_PAYER = '0x' + '4d'.repeat(20);
const FUND = '0x' + '5e'.repeat(20);
const ALLOW = '0x' + '6f'.repeat(20);
const HOST_B = 'b'.repeat(64);
const OFFER_A: Offer = { ...HOURLY, images: ['charter-job-fetch', 'charter-home'], home: { diskGiB: 10, retentionDays: 30, slots: 2 } };
const OFFER_B: Offer = { ...OFFER_A, id: 'o-b', hostId: HOST_B };
const OFFER_ID_A = `${OFFER_A.hostId}:${OFFER_A.id}`;
const OFFER_ID_B = `${OFFER_B.hostId}:${OFFER_B.id}`;

const str = (b: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};

interface TestKey {
  line: string;
  /** An armored SSHSIG signature of `message` in the charter-home namespace. */
  signMessage: (message: string) => string;
}

function makeKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  const blob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(Buffer.from(jwk.x!, 'base64url'))]);
  const signMessage = (message: string): string => {
    const digest = createHash('sha256').update(message, 'utf8').digest();
    const signed = Buffer.concat([Buffer.from('SSHSIG'), str(Buffer.from('charter-home')), str(Buffer.alloc(0)), str(Buffer.from('sha256')), str(digest)]);
    const sigBlob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(sign(null, signed, privateKey as KeyObject))]);
    const version = Buffer.alloc(4);
    version.writeUInt32BE(1);
    const raw = Buffer.concat([Buffer.from('SSHSIG'), version, str(blob), str(Buffer.from('charter-home')), str(Buffer.alloc(0)), str(Buffer.from('sha256')), str(sigBlob)]);
    return `-----BEGIN SSH SIGNATURE-----\n${raw.toString('base64').replace(/.{70}/g, '$&\n')}\n-----END SSH SIGNATURE-----\n`;
  };
  return { line: `ssh-ed25519 ${blob.toString('base64')}`, signMessage };
}

/** The victim's keypair; the attacker knows only `line` (as published on GitHub). */
const VICTIM_KEY = makeKey();
const ATTACKER_KEY = makeKey();
const HOME = homeIdOf(normalizeSshKeys([VICTIM_KEY.line])!);

function fakeHost() {
  let n = 0;
  let spent: Micro = 0n;
  const api: HostApi = {
    open: async (): Promise<OpenResult> => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' }),
    tick: async (_id, index): Promise<TickResult> => ((spent += OFFER_A.tickPrice), { paidIntervals: index + 1, paidThrough: 31_000, duplicate: false }),
    status: async (id): Promise<Lease> => ({ id, offerId: OFFER_A.id, job: { image: 'charter-home', args: {} }, state: 'running', createdAt: 1, paidIntervals: 1, paidThrough: 2 }),
    output: async () => Buffer.alloc(0),
    outputPart: async () => ({ part: 0, parts: 1, data: '' }),
    spent: () => spent,
  };
  return { api };
}

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'proof-'));
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const store = new ReferralStore(join(dir, REFERRALS_FILE));
  const log = new PayoutLog(join(dir, PAYOUTS_FILE));
  const host = fakeHost();
  const registry = listedRegistry(dir, [OFFER_A.hostId, HOST_B]);
  const clock = { t: 1_000_000 };
  const deps: DoorDeps = {
    offers: async () => [OFFER_A, OFFER_B],
    api: () => host.api,
    registry,
    ledger,
    x402: 'free-for-tests',
    now: () => clock.t,
    webDir: join(dir, 'no-web'),
    dataDir: dir,
    payer: DOOR_PAYER as `0x${string}`,
    fundAddress: FUND,
    allowAddress: ALLOW,
    referrals: { store, log, bps: 1000, hosts: new Set([OFFER_A.hostId, HOST_B]) },
  };
  const server = doorApp(deps).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, payer: string) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-payer': payer }, body: JSON.stringify(body) });
  /** A fresh proof for the victim's home, signed by `key`. */
  const proof = async (key: TestKey): Promise<{ nonce: string; signature: string }> => {
    const ch = (await (await post('/v1/homes/challenge', { sshKeys: [VICTIM_KEY.line] }, VICTIM)).json()) as { nonce: string; message: string };
    return { nonce: ch.nonce, signature: key.signMessage(ch.message) };
  };
  return {
    base, ledger, store, registry, post, proof,
    close: () => void server.close(),
    rentHome: (payer: string, b: Record<string, unknown> = {}, p?: { nonce: string; signature: string }) =>
      post('/v1/rent', { home: { sshKeys: [VICTIM_KEY.line], ...(p ? { proof: p } : {}) }, ...b }, payer),
    openHome: (payer: string, b: Record<string, unknown> = {}, p?: { nonce: string; signature: string }) =>
      post('/v1/leases', { offerId: OFFER_ID_A, home: { sshKeys: [VICTIM_KEY.line], ...(p ? { proof: p } : {}) }, ...b }, payer),
    tick: (leaseId: string, index: number, payer: string) => post(`/v1/leases/${leaseId}/ticks`, { index }, payer),
  };
}

type Door = Awaited<ReturnType<typeof start>>;
async function withDoor(run: (d: Door) => Promise<void>): Promise<void> {
  const d = await start();
  try {
    await run(d);
  } finally {
    d.close();
  }
}

test('an unclaimed home still opens without a proof, but the open claims nothing and binds no referral', async () => {
  await withDoor(async (d) => {
    const r = await d.rentHome(ATTACKER, { referral: ATTACKER_REF });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { leaseId: string; referral?: string };
    assert.equal('referral' in j, false, 'no earner is echoed for an unproved open');
    assert.equal(d.registry.homeClaimed(HOME), false);
    assert.equal(d.store.homeReferrer(HOME), undefined, 'the referral front-run binds nothing');
    assert.equal(d.store.get(ATTACKER_REF), undefined, 'and accrues nothing');
    // The first paid tick still pins (the disk is there), as before.
    assert.equal(d.registry.homeHost(HOME), OFFER_A.hostId);
  });
});

test('a proved open claims the home; after that, opens without a proof are refused', async () => {
  await withDoor(async (d) => {
    const r = await d.rentHome(VICTIM, {}, await d.proof(VICTIM_KEY));
    assert.equal(r.status, 200);
    assert.equal(d.registry.homeClaimed(HOME), true);
    // The attacker, holding only the public keys, is refused on both open routes.
    const rent = await d.rentHome(ATTACKER);
    assert.equal(rent.status, 403);
    assert.equal(((await rent.json()) as { error: string }).error, 'proof_required');
    const open = await d.openHome(ATTACKER);
    assert.equal(open.status, 403);
    assert.equal(((await open.json()) as { error: string }).error, 'proof_required');
    // The key holder opens freely.
    assert.equal((await d.rentHome(VICTIM, {}, await d.proof(VICTIM_KEY))).status, 200);
  });
});

test('a proof signed by another key, or a replayed challenge, is refused as bad_proof', async () => {
  await withDoor(async (d) => {
    const wrongKey = await d.rentHome(ATTACKER, {}, await d.proof(ATTACKER_KEY));
    assert.equal(wrongKey.status, 403);
    assert.equal(((await wrongKey.json()) as { error: string }).error, 'bad_proof');
    // A valid proof works once; the same nonce again does not.
    const p = await d.proof(VICTIM_KEY);
    assert.equal((await d.rentHome(VICTIM, {}, p)).status, 200);
    const replay = await d.rentHome(VICTIM, {}, p);
    assert.equal(replay.status, 403);
    assert.equal(((await replay.json()) as { error: string }).error, 'bad_proof');
  });
});

test('the referral binds only on a proved paid hour, so a stranger cannot front-run it', async () => {
  await withDoor(async (d) => {
    // The stranger's unproved hour binds nothing (see above); the victim's proved hour binds theirs.
    assert.equal((await d.rentHome(ATTACKER, { referral: ATTACKER_REF })).status, 200);
    const own = (await (await d.rentHome(VICTIM, { referral: VICTIM_REF }, await d.proof(VICTIM_KEY))).json()) as { referral?: string };
    assert.equal(own.referral, VICTIM_REF);
    assert.equal(d.store.homeReferrer(HOME), VICTIM_REF);
    assert.equal(d.store.get(VICTIM_REF)!.earned, 700n);
    assert.equal(d.store.get(ATTACKER_REF), undefined);
    // Later hours accrue to the bound address whoever pays.
    assert.equal((await d.rentHome(VICTIM, { referral: ATTACKER_REF }, await d.proof(VICTIM_KEY))).status, 200);
    assert.equal(d.store.get(VICTIM_REF)!.earned, 1400n);
    assert.equal(d.store.get(ATTACKER_REF), undefined);
  });
});

test('the pin moves only for a proved lease: a named offer on another host is honored with a proof, routed to the holder without one', async () => {
  await withDoor(async (d) => {
    // Unproved first tick pins to A.
    assert.equal((await d.rentHome(ATTACKER)).status, 200);
    assert.equal(d.registry.homeHost(HOME), OFFER_A.hostId);
    // Unproved, naming B: the home opens on its holder A anyway.
    const routed = (await (await d.rentHome(ATTACKER, { offerId: OFFER_ID_B })).json()) as { leaseId: string };
    assert.equal(d.ledger.get(routed.leaseId)!.offer.hostId, OFFER_A.hostId);
    assert.equal(d.registry.homeHost(HOME), OFFER_A.hostId);
    // Proved, naming B: the key holder moves the home; the first tick re-pins.
    const moved = (await (await d.rentHome(VICTIM, { offerId: OFFER_ID_B }, await d.proof(VICTIM_KEY))).json()) as { leaseId: string };
    assert.equal(d.ledger.get(moved.leaseId)!.offer.hostId, HOST_B);
    assert.equal(d.registry.homeHost(HOME), HOST_B);
  });
});

test('the challenge says whether the home is claimed, and a bad key set is refused', async () => {
  await withDoor(async (d) => {
    const ch = (await (await d.post('/v1/homes/challenge', { sshKeys: [VICTIM_KEY.line] }, VICTIM)).json()) as { homeId: string; claimed: boolean; message: string };
    assert.equal(ch.homeId, HOME);
    assert.equal(ch.claimed, false);
    assert.match(ch.message, new RegExp(`^charter-home:${HOME}:[0-9a-f]{64}$`));
    assert.equal((await d.rentHome(VICTIM, {}, await d.proof(VICTIM_KEY))).status, 200);
    const after = (await (await d.post('/v1/homes/challenge', { sshKeys: [VICTIM_KEY.line] }, VICTIM)).json()) as { claimed: boolean };
    assert.equal(after.claimed, true);
    assert.equal((await d.post('/v1/homes/challenge', { sshKeys: ['not a key'] }, VICTIM)).status, 400);
  });
});

test('the fund and the biller open a claimed home without a proof (they open for the key holder)', async () => {
  await withDoor(async (d) => {
    assert.equal((await d.rentHome(VICTIM, {}, await d.proof(VICTIM_KEY))).status, 200);
    assert.equal(d.registry.homeClaimed(HOME), true);
    assert.equal((await d.rentHome(FUND)).status, 200);
    assert.equal((await d.rentHome(ALLOW)).status, 200);
  });
});
