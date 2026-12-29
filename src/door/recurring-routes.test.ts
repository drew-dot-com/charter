import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { HOURLY, listedRegistry } from '../tenant/test-host.js';
import type { HostApi } from '../tenant/host-api.js';
import { BountyStore } from './bounties.js';
import { DoorLedger, snapshotOffer } from './ledger.js';
import type { RecurringId } from './recurring.js';
import { doorApp } from './server.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2027-01-04T00:00:00Z');
const w = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const homeId = (i: number) => i.toString(16).padStart(16, '0');
const REPORT = 'curl https://charterhome.dev/v1/offers answered 500 {"error":"x"}; '.repeat(5);

async function withDoor(o: { on?: RecurringId[]; firstParty?: string[]; fundAddress?: string }, run: (d: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  const d = await start(o);
  try {
    await run(d);
  } finally {
    d.close();
  }
}

async function start(o: { on?: RecurringId[]; firstParty?: string[]; fundAddress?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'recurring-routes-'));
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const clock = { t: START };
  const store = new BountyStore(join(dir, 'bounty-claims.jsonl'), () => clock.t);
  const server = doorApp({
    offers: async () => [],
    api: () => ({}) as HostApi,
    registry: listedRegistry(dir),
    ledger,
    x402: 'free-for-tests',
    now: () => clock.t,
    webDir: join(dir, 'no-web'),
    dataDir: dir,
    ...(o.fundAddress ? { fundAddress: o.fundAddress } : {}),
    // The one-off board opened long before: its 30 days have nothing to do with a recurring bounty's.
    bounties: { store, opensAt: START - 60 * DAY, firstParty: new Set(o.firstParty ?? []), ...(o.on ? { recurring: new Map(o.on.map((id) => [id, START])) } : {}) },
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let n = 0;
  return {
    base, clock, store,
    close: () => void server.close(),
    /** A home lease opened at `from` with `hours` paid hours from wallet `i`. */
    lease: (i: number, hours: number, from = START, h = i) => {
      const leaseId = (++n).toString(16).padStart(32, '0');
      ledger.open({ leaseId, offerId: 'x:y', createdAt: from, offer: snapshotOffer(HOURLY), homeId: homeId(h) });
      for (let k = 0; k < hours; k++) ledger.renterTick(leaseId, w(i));
      ledger.hostTick(leaseId, from + (hours - 1) * HOUR, from + hours * HOUR);
      return leaseId;
    },
    claim: async (id: string, body: unknown) => {
      const r = await fetch(`${base}/v1/bounties/${id}/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    },
    board: async () => (await (await fetch(base + '/v1/bounties')).json()) as { bounties: Record<string, any>[] },
  };
}

test('switched off: a recurring bounty is not on the board and takes no claim', async () => {
  await withDoor({}, async (d) => {
    assert.deepEqual((await d.board()).bounties.map((b) => b.id), ['rent-cold', 'watch-door', 'paid-inference', 'list-and-sell']);
    assert.equal((await d.claim('weekly-fault', {})).status, 404);
  });
});

test('switched on: only the named one is added, open though the one-off board has closed', async () => {
  await withDoor({ on: ['weekly-fault'] }, async (d) => {
    const rows = (await d.board()).bounties;
    assert.deepEqual(rows.map((b) => b.id), ['rent-cold', 'watch-door', 'paid-inference', 'list-and-sell', 'weekly-fault']);
    assert.equal(rows[0]!.status, 'closed');
    assert.equal(rows[0]!.recurring, undefined);
    assert.equal(rows[4]!.status, 'open');
    assert.equal(rows[4]!.period.number, 1);
    assert.equal((await d.claim('network-week', {})).status, 404);
  });
});

test('a claim needs the home paid through the period, by the claiming wallet, not a first-party one', async () => {
  await withDoor({ on: ['weekly-fault'], firstParty: [w(8)], fundAddress: w(9) }, async (d) => {
    d.clock.t = START + 6.5 * DAY;
    const short = d.lease(1, 100);
    const r = await d.claim('weekly-fault', { payoutWallet: w(1), leaseId: short, report: REPORT });
    assert.equal(r.status, 422);
    assert.deepEqual(r.body, { error: 'not_yet', paidHours: 100, needed: 144, period: 1 });
    assert.equal((await d.claim('weekly-fault', { payoutWallet: w(2), leaseId: d.lease(1, 150, START, 3), report: REPORT })).body.error, 'wallet_not_payer');
    for (const i of [8, 9]) assert.equal((await d.claim('weekly-fault', { payoutWallet: w(i), leaseId: d.lease(i, 150), report: REPORT })).body.error, 'first_party');
    // A home opened before the bounty began may claim: the point is homes that stay.
    const old = d.lease(4, 300, START - 5 * DAY);
    const ok = await d.claim('weekly-fault', { payoutWallet: w(4), leaseId: old, report: REPORT });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.period, 1);
    const own = (await (await fetch(d.base + ok.body.next, { headers: { 'x-claim-token': ok.body.claimToken } })).json()) as Record<string, unknown>;
    assert.deepEqual([own.state, own.period], ['pending', 1]);
  });
});

test('the same wallet claims again the next week, with a new proof', async () => {
  await withDoor({ on: ['weekly-fault'] }, async (d) => {
    const id = d.lease(1, 400);
    const claim = (report: string) => d.claim('weekly-fault', { payoutWallet: w(1), leaseId: id, report });
    d.clock.t = START + 7 * DAY;
    assert.equal((await claim(REPORT)).body.period, 1);
    const again = await claim(REPORT + 'more');
    assert.deepEqual([again.status, again.body.error, again.body.nextPeriodOpensAt], [409, 'already_claimed', START + 14 * DAY]);
    d.clock.t = START + 14 * DAY;
    const reused = await claim(REPORT.toUpperCase());
    assert.deepEqual([reused.status, reused.body.error], [409, 'proof_already_used']);
    const second = await claim(REPORT + 'a second fault');
    assert.deepEqual([second.status, second.body.period], [201, 2]);
  });
});

test('a full period refuses the next claim and says when the next one opens', async () => {
  await withDoor({ on: ['weekly-fault'] }, async (d) => {
    d.clock.t = START + 6.5 * DAY;
    assert.equal((await d.claim('weekly-fault', { payoutWallet: w(1), leaseId: d.lease(1, 150), report: REPORT })).status, 201);
    const r = await d.claim('weekly-fault', { payoutWallet: w(2), leaseId: d.lease(2, 150), report: REPORT + 'other' });
    assert.deepEqual([r.status, r.body], [409, { error: 'period_full', nextPeriodOpensAt: START + 7 * DAY }]);
  });
});

test('network-week takes only a web address of the claiming home', async () => {
  await withDoor({ on: ['network-week'] }, async (d) => {
    d.clock.t = START + 7 * DAY;
    const id = d.lease(1, 168);
    const claim = (url: string) => d.claim('network-week', { payoutWallet: w(1), leaseId: id, url });
    assert.equal((await claim(`https://h${homeId(2)}.example.test/week-1.json`)).body.error, 'not_your_home');
    assert.equal((await claim('https://example.test/week-1.json')).body.error, 'not_your_home');
    assert.equal((await claim(`https://h${homeId(1)}.example.test/week-1.json`)).status, 201);
  });
});

test('not open before the start, closed after the last grace', async () => {
  await withDoor({ on: ['weekly-fault'] }, async (d) => {
    d.clock.t = START - 1;
    assert.deepEqual((await d.claim('weekly-fault', {})).body, { error: 'not_open', nextPeriodOpensAt: START });
    d.clock.t = START + 30 * DAY;
    assert.deepEqual((await d.claim('weekly-fault', {})).body, { error: 'closed', nextPeriodOpensAt: null });
  });
});
