import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { HOURLY } from '../tenant/test-host.js';
import { BOUNTY_CLAIMS_FILE, BountyStore } from './bounties.js';
import { bountyCheckCommand, checkNetworkWeek, liveCheckDeps, NETWORK_TARGETS } from './bounty-check.js';
import { DoorLedger, LEDGER_FILE, snapshotOffer } from './ledger.js';
import { buildReceipt, leaseRefOf, signReceipt, type ReceiptSigner } from './receipts.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2027-01-04T00:00:00Z');
const LEASE = 'a'.repeat(32);
const HOME = 'b'.repeat(16);
const ME = '0x' + '77'.repeat(20);
const URL_ = `https://h${HOME}.example.test/week-1.json`;
const signer: ReceiptSigner = privateKeyToAccount(generatePrivateKey());
const ctx = { periodStart: START, leaseIds: [LEASE], signer: signer.address };

/** One day's log: a line per target every hour from `start`, for `hours` hours. */
const dayLog = (start: number, hours = 24) =>
  Array.from({ length: hours }, (_, h) => NETWORK_TARGETS.map((t) => `${new Date(start + h * HOUR + 5_000).toISOString()} ${t} 200 ${300 + h}`).join('\n')).join('\n') + '\n';

async function day(i: number, o: { log?: string; signedLog?: string; at?: number; lease?: string; by?: ReceiptSigner } = {}) {
  const start = START + i * DAY;
  const log = o.log ?? dayLog(start);
  const sha256 = createHash('sha256').update(o.signedLog ?? log).digest('hex');
  const r = buildReceipt({ kind: 'declared', door: 'https://charterhome.dev', leaseRef: leaseRefOf(o.lease ?? LEASE), hostId: 'h', ticksPaid: 1, intervalSeconds: 3600, sha256, at: o.at ?? start + DAY + 60_000 });
  return { log, receipt: await signReceipt(r, o.by ?? signer) };
}
const week = async (swap: Record<number, Parameters<typeof day>[1]> = {}, n = 7) => ({ days: await Promise.all(Array.from({ length: n }, (_, i) => day(i, swap[i]))) });

test('a full week passes, and so does one with a missing day', async () => {
  const r = await checkNetworkWeek(await week(), ctx);
  assert.deepEqual([r.ok, r.problems, r.goodDays], [true, [], 7]);
  assert.equal((await checkNetworkWeek(await week({}, 6), ctx)).ok, true);
  assert.equal((await checkNetworkWeek(await week({}, 5), ctx)).ok, false);
});

test('each kind of bad day is named and does not count', async () => {
  const other: ReceiptSigner = privateKeyToAccount(generatePrivateKey());
  const cases: [Parameters<typeof day>[1], RegExp][] = [
    [{ signedLog: 'something else' }, /day 1: .*hash/],
    [{ by: other }, /day 1: .*signed by/],
    [{ lease: 'c'.repeat(32) }, /day 1: .*lease/],
    // Written up at the end of the week: the receipt's time says so.
    [{ at: START + 7 * DAY }, /day 1: .*later/],
    // Signed before the day was over.
    [{ at: START + 12 * HOUR }, /day 1: .*before its last line/],
    [{ log: dayLog(START, 10) }, /day 1: .*10 of 24 hours/],
    [{ log: 'hello\n' + dayLog(START) }, /day 1: line 1/],
  ];
  for (const [bad, message] of cases) {
    const r = await checkNetworkWeek(await week({ 0: bad }), ctx);
    assert.equal(r.goodDays, 6, String(message));
    assert.match(r.problems.join('\n'), message);
  }
});

test('the same day twice counts once, and lines outside the period do not count', async () => {
  const doc = await week({}, 5);
  doc.days.push(doc.days[0]!, await day(-1));
  const r = await checkNetworkWeek(doc, ctx);
  assert.deepEqual([r.ok, r.goodDays], [false, 5]);
});

test('a file that is not the format is a problem, not a crash', async () => {
  for (const doc of [null, [], {}, { days: 'x' }, { days: [null, 3, {}, { log: 'x' }, { log: 1, receipt: {} }, { log: 'x', receipt: { receipt: null, message: 'm' } }] }]) {
    const r = await checkNetworkWeek(doc, ctx);
    assert.equal(r.ok, false);
    assert.ok(r.problems.length > 0);
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'bounty-check-'));
  const ledger = new DoorLedger(join(dir, LEDGER_FILE));
  ledger.open({ leaseId: LEASE, offerId: 'x:y', createdAt: START, offer: snapshotOffer(HOURLY), homeId: HOME });
  for (let i = 0; i < 168; i++) ledger.renterTick(LEASE, ME);
  ledger.hostTick(LEASE, START + 167 * HOUR, START + 7 * DAY);
  const store = new BountyStore(join(dir, BOUNTY_CLAIMS_FILE), () => START + 7 * DAY);
  const period = { period: 1, periodStart: START, payMicro: '3000000', homeId: HOME };
  const out: string[] = [];
  const run = (id: string, fetchText: (u: string) => Promise<string>) => bountyCheckCommand([id], { CHARTER_DATA_DIR: dir }, { fetchText, signer: async () => signer.address }, (m) => out.push(m));
  return { store, period, out, run, ledger };
}

test('bounties check: a good network-week claim is ready to pay', async () => {
  const s = setup();
  const c = s.store.add('network-week', { payoutWallet: ME, leaseId: LEASE, url: URL_ }, 't', s.period);
  const doc = JSON.stringify(await week());
  assert.equal(await s.run(c.claimId, async (u) => (assert.equal(u, URL_), doc)), 0);
  const text = s.out.join('\n');
  assert.match(text, /168 paid hours/);
  assert.match(text, /rent 0\.\d+ USDC an hour/);
  assert.match(text, new RegExp(`PASS: pay 3.00 USDC to ${ME}`));
});

test('bounties check: an unreachable log and a claim past a limit both fail before any money moves', async () => {
  const s = setup();
  const c = s.store.add('network-week', { payoutWallet: ME, leaseId: LEASE, url: URL_ }, 't', s.period);
  assert.equal(await s.run(c.claimId, async () => Promise.reject(new Error('timeout'))), 1);
  assert.match(s.out.join('\n'), /FAIL: .*timeout/);
  for (const i of [1, 2]) {
    const o = s.store.add('network-week', { payoutWallet: '0x' + String(i).repeat(40), leaseId: String(i).repeat(32), url: `https://x.test/${i}` }, 't', { ...s.period, homeId: String(i).repeat(16) });
    s.store.markPaid(o.claimId, '0x' + String(i).repeat(64));
  }
  s.out.length = 0;
  assert.equal(await s.run(c.claimId, async () => JSON.stringify(await week())), 1);
  assert.match(s.out.join('\n'), /FAIL: period_full/);
});

test('bounties check: a weekly-fault claim passes the limits and is left to a person', async () => {
  const s = setup();
  const c = s.store.add('weekly-fault', { payoutWallet: ME, leaseId: LEASE, report: 'r' }, 't', s.period);
  assert.equal(await s.run(c.claimId, async () => assert.fail('nothing to fetch')), 0);
  assert.match(s.out.join('\n'), /READ IT: /);
  assert.equal(await s.run('nope', async () => ''), 1);
});

test('bounties check: a home that has slept shows the hours settled in the period, as the claim route counts them', async () => {
  const s = setup();
  s.ledger.markSlept(LEASE);
  for (let i = 0; i < 150; i++) s.ledger.tickTx(LEASE, `0x${i}`, START + i * HOUR);
  const c = s.store.add('network-week', { payoutWallet: ME, leaseId: LEASE, url: URL_ }, 't', s.period);
  await s.run(c.claimId, async () => '{}');
  assert.match(s.out.join('\n'), /: 150 paid hours/);
});

test('the live signer read stops an endless door answer at the cap instead of buffering it whole', async () => {
  const real = globalThis.fetch;
  try {
    const flag: { cancelled?: boolean } = {};
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          type: 'bytes',
          pull(controller) {
            const view = controller.byobRequest?.view;
            if (view) {
              new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x20);
              controller.byobRequest.respond(view.byteLength);
            } else {
              controller.enqueue(new TextEncoder().encode(' '.repeat(16 * 1024)));
            }
          },
          cancel() {
            flag.cancelled = true;
          },
        }),
      )) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /past the receipt-signer cap/);
    assert.equal(flag.cancelled, true, 'the reader is cancelled once the cap is crossed');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ receiptSigner: ME }), { headers: { 'content-length': String(64 * 1024 * 1024) } })) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /past the receipt-signer cap/, 'a declared length over the cap is refused before reading');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ receiptSigner: ME }), { headers: { 'content-length': String(64 * 1024 * 1024), 'content-encoding': 'Identity' } })) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /past the receipt-signer cap/, 'a respelled Identity encoding still refuses a declared length over the cap before reading');
    globalThis.fetch = (async () =>
      new Response(new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => undefined) }), {
        headers: { 'content-length': String(64 * 1024 * 1024) },
      })) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /past the receipt-signer cap/, 'a hanging cancel on the declared-length refusal does not hang signer()');
    globalThis.fetch = (async () => new Response(JSON.stringify({ receiptSigner: ME }))) as typeof fetch;
    assert.equal(await liveCheckDeps.signer(), ME);
    globalThis.fetch = (async () => new Response(JSON.stringify({ receiptSigner: ` ${ME} ` }))) as typeof fetch;
    assert.equal(await liveCheckDeps.signer(), ME, 'a padded signer reads as the address it names');
    globalThis.fetch = (async () => new Response(JSON.stringify({ receiptSigner: '0xabc' }))) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /names no receipt signer/, 'a non-address signer is refused here, not downstream');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ receiptSigner: '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe' }))) as typeof fetch;
    assert.equal(await liveCheckDeps.signer(), '0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae', 'a valid EIP-55 signer reads lowercase');
    globalThis.fetch = (async () => new Response(JSON.stringify({ receiptSigner: '0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD' }))) as typeof fetch;
    assert.equal(await liveCheckDeps.signer(), '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd', 'an all-uppercase signer reads lowercase');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ receiptSigner: '0xde0b295669a9FD93d5F28D9Ec85E40f4cb697BAe' }))) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /names no receipt signer/, 'a broken EIP-55 checksum is refused');
    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /could not be reached/, 'a transport failure is named, not raw');
    globalThis.fetch = (async () => { throw new DOMException('The operation timed out', 'TimeoutError'); }) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /timed out/, 'a timeout is named, not raw');
    globalThis.fetch = (async () => new Response(JSON.stringify({ receiptSigner: ME }), { status: 503 })) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /answered 503/, 'a non-2xx answer is named by status');
    globalThis.fetch = (async () => new Response('null')) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /no readable receipt signer/, 'a JSON null body names no signer');
    globalThis.fetch = (async () => new Response('[]')) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /names no receipt signer/, 'a JSON array body names no signer');
    let pulls = 0;
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(64 * 1024 * 1024).fill(0x61));
          },
          cancel() {
            cancelled = true;
          },
        }),
      )) as typeof fetch;
    await assert.rejects(liveCheckDeps.signer(), /could not be read within bounds/, 'a non-BYOB answer is refused unread and not mislabelled over-cap');
    assert.equal(cancelled, true, 'the non-BYOB body is cancelled without being read');
    assert.ok(pulls <= 1, `pulled ${pulls} times, the oversized chunk is never drained`);
  } finally {
    globalThis.fetch = real;
  }
});
