import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress } from 'viem';
import { REFERRALS_FILE, shareOf } from '../door/referrals.js';
import { seeded } from '../door/test-core.js';
import { askJson } from './ask.js';
import { sameAnswers } from './both.js';
import { asks, exact, idOf, leaseIn, openIn, paid, seconds, sendTo, tickOf, UNCLEAR, signed, withLeases } from './hours.js';
import { inTime } from './in-time.js';
import { each, killedBefore, logged, nameOf, noStrace, writesIn, type Write } from './killed.js';
import { both, get, hash, skip } from './made.js';
import { tell } from './papers.js';
import { FETCH, home, homeOf, offerId, openOf, rentOf } from './rents.js';
import { BILLER_ADDRESS, FUND_ADDRESS, POOR, RENTER, type Town } from './town.js';

/** What a referrer earns of a paid hour: how much (share.rt, which has a contract), for whom, and that no hour counts twice (ticks.rt). What is read of it is in leases.test.ts. */

const [A, B] = [`0x${'d7'.repeat(20)}`, `0x${'d8'.repeat(20)}`];
// The TypeScript door makes these for everybody to read, and the Rattle door makes none so (rattle/README.md).
const EMPTY = { 'tick-txs.jsonl': '', 'grants.jsonl': '', 'optin-codes.jsonl': '' };
const logs = mkdtempSync(join(tmpdir(), 'charter-referrals-'));
after(() => rmSync(logs, { recursive: true, force: true }));

type Earned = Record<string, { earned: string; hours: number }>;
const earnedIn = (it: Town, door: number): Earned => {
  const file = join(it.doors[door]!.dataDir, REFERRALS_FILE);
  if (!existsSync(file)) return {};
  return Object.fromEntries(Object.entries((JSON.parse(readFileSync(file, 'utf8')) as { referrers: Earned }).referrers).map(([a, { earned, hours }]) => [a, { earned, hours }]));
};

test('the share of a paid hour is that of the other door, for 20,000 prices', { skip }, async () => {
  const below = seeded(1010);
  const prices = [0, 1, 9, 10, 999, 1000, 9999, 10_000, 10_001, 50_000, 400_000, 401_000];
  const all: Array<[string, string, number, boolean]> = [];
  for (const paid of prices) for (const fee of prices) for (const bps of [0, 1, 999, 1000, 2000]) for (const listed of [false, true]) all.push([String(paid), String(fee), bps, listed]);
  while (all.length < 20_000) all.push([String(BigInt(below(2 ** 31)) << BigInt(below(33))), String(below(2) ? below(5000) : BigInt(below(2 ** 31)) << BigInt(below(33))), below(10_001), below(2) === 1]);
  const got = await askJson('f', all) as string[];
  all.forEach(([paid, fee, bps, hostListed], i) => assert.equal(got[i], String(shareOf({ paid: BigInt(paid), fee: BigInt(fee), bps, hostListed })), JSON.stringify(all[i])));
});

test('a referral is named with a rent or an open, and earns of each paid hour; one that is refused, and none, earn nothing', { skip, timeout: 300_000 }, async () => {
  const it = await both({ files: () => EMPTY });
  await sameAnswers(it, [
    openOf({ offerId: offerId(it), ...FETCH, referral: A }), openOf({ offerId: offerId(it), ...home(0), referral: null }), get(`/v1/referrals/${A}`),
    rentOf({ offerId: offerId(it), ...FETCH, referral: getAddress(A) }, { pays: 'exact', keep: { job: 'leaseId' } }), { method: 'POST', path: '/v1/leases/$job/ticks', body: { index: 1 }, pays: 'exact' },
    rentOf({ offerId: offerId(it), ...home(1), referral: A }, { pays: 'exact', keep: { lease: 'leaseId' } }), { method: 'POST', path: '/v1/leases/$lease/ticks', body: { index: 1 }, pays: 'exact' },
    rentOf({ offerId: offerId(it), ...FETCH }, { pays: 'exact' }), rentOf({ offerId: offerId(it), ...FETCH, referral: null }, { pays: 'exact' }),
    rentOf({ referral: A }), openOf({ referral: A }), rentOf({ offerId: offerId(it), ...FETCH, referral: `0x${'0'.repeat(40)}` }), rentOf({ offerId: offerId(it), ...FETCH, referral: FUND_ADDRESS }), get(`/v1/referrals/${A}`), get(`/v1/referrals/${B}`), get('/v1/door'), get('/v1/offers'),
  ]);
  assert.deepEqual(earnedIn(it, 1), { [A]: { earned: '3300', hours: 3 } });
});

test('a home belongs to whom its first paid hour names, on each lease and for good, and one with a paid hour to nobody that a request names', { skip, timeout: 300_000 }, async () => {
  const mine = (n: number, referral?: string, more: object = {}): object => ({ more: { homeId: homeOf(n), ...(referral ? { referral } : {}), ...more } });
  const it = await withLeases([
    // Two leases of a new home that were opened before either was paid, and one that names nobody.
    mine(0, A), mine(0, B), mine(0),
    // A home that had an hour before anybody was named, and one that the operator gave to somebody.
    { ticks: 1, ...mine(1) }, mine(1, A), { ticks: 1, ...mine(2) }, mine(2, A),
  ] as never, { files: () => ({ [REFERRALS_FILE]: { referrers: {}, homes: { [homeOf(2)]: B } } }) });
  await sameAnswers(it, [paid(0), paid(1), paid(2), paid(0, 1), get(`/v1/referrals/${A}`), get(`/v1/referrals/${B}`), paid(4), paid(3, 1), paid(6), paid(5, 1), openOf({ offerId: offerId(it), ...home(0), referral: B }), openOf({ offerId: offerId(it), ...home(1), referral: B })]);
  assert.deepEqual(earnedIn(it, 1), { [A]: { earned: '4400', hours: 4 }, [B]: { earned: '2200', hours: 2 } });
});

test('of a host that is not on the operator\'s list a referrer gets the door\'s part at the most; of what the fund pays nothing, of what the biller pays its share; and with no share nothing', { skip, timeout: 600_000 }, async () => {
  const named = [{ more: { referral: A, fee: '300' } }, { more: { referral: B, fee: undefined } }] as never;
  const earned = async (settings: Record<string, string>, before?: object): Promise<Earned> => {
    const it = await withLeases(named, { settings, files: () => (before ? { [REFERRALS_FILE]: before } : {}) });
    await sameAnswers(it, [paid(0), paid(1), get(`/v1/referrals/${A}`), get('/v1/offers'), get('/v1/door'), get('/openapi.json')]);
    // Without a share an offer says nothing of one.
    const { body } = await tell(it, 1, get('/v1/offers'));
    assert.equal(body.includes('"referralShare"'), settings.CHARTER_REFERRAL_BPS !== '0' && settings.CHARTER_DOOR_FEE !== '0', body);
    return earnedIn(it, 1);
  };
  const [listed, other, fund, biller, none, free] = await Promise.all([
    earned({}), earned({ CHARTER_REFERRAL_HOSTS: '' }), earned({ CHARTER_FUND_ADDRESS: RENTER.address }), earned({ CHARTER_ALLOW_ADDRESS: RENTER.address }), earned({ CHARTER_REFERRAL_BPS: '0' }, { referrers: { [A]: { earned: '5000', paid: '1000', hours: 7 } }, homes: {} }),
    earned({ CHARTER_REFERRAL_HOSTS: '', CHARTER_DOOR_FEE: '0' }),
  ]);
  assert.deepEqual(listed, { [A]: { earned: '1030', hours: 1 }, [B]: { earned: '1000', hours: 1 } });
  assert.deepEqual(other, { [A]: { earned: '300', hours: 1 } });
  // What was earned before is still owed.
  assert.deepEqual([fund, none], [{}, { [A]: { earned: '5000', hours: 7 } }]);
  // The first lease was opened while the door had a fee.
  assert.deepEqual(free, { [A]: { earned: '300', hours: 1 } });
  assert.deepEqual(biller, listed);
  assert.notEqual(BILLER_ADDRESS, RENTER.address);
});

test('an hour whose payment fails earns nothing, and one whose money is found on the chain once', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{ more: { referral: A } }, { more: { referral: A } }] as never);
  await sameAnswers(it, [signed(0, 0, await exact(await asks(it, 0), POOR)), get(`/v1/referrals/${A}`)]);
  it.coinbase.settles = 'lost';
  await sameAnswers(it, [signed(1, 0, await exact(await asks(it, 1)))], [UNCLEAR], { settleMs: 30_000 });
  it.coinbase.settles = undefined;
  await sameAnswers(it, [get(`/v1/referrals/${A}`), tickOf(1, 0), paid(1, 1), get(`/v1/referrals/${A}`)]);
  assert.deepEqual(earnedIn(it, 1), { [A]: { earned: '2200', hours: 2 } });
});

// ---- Once

const one = (dataDir?: string): Promise<Town> => withLeases([{ more: { referral: A } }] as never, { doors: ['rattle'], dataDir, files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }) });
/** Until no payment is open, and what follows a paid hour was written. */
async function settled(it: Town): Promise<void> {
  for (const until = Date.now() + 300_000; openIn(it, 'asked').length + openIn(it, 'settling').length > 0; await sleep(300)) assert.ok(Date.now() < until, JSON.stringify([openIn(it, 'asked'), openIn(it, 'settling')]));
  await sleep(500);
}
/** Hours that the renter paid, and those of which the referrer has its share. */
const hours = (it: Town): [number, number] => {
  const { [A]: mine } = earnedIn(it, 0);
  assert.equal(mine?.earned ?? '0', String(1100 * (mine?.hours ?? 0)));
  return [leaseIn(it, 0, 0).ticksPaidByRenter, mine?.hours ?? 0];
};

test('the share is added once for an hour, also for one that was decided late, after a restart, and at each start after it', { skip, timeout: 600_000 }, async () => {
  const it = await one();
  const [door] = it.doors as [Town['doors'][0]];
  // The settlement fails by no fault of the payer, so the door looks for the money. It ends before it has found it.
  it.coinbase.settles = 'no';
  const required = await asks(it, 0);
  const late = await exact(required, RENTER, { validBefore: String(seconds() + 200) });
  assert.equal((await sendTo(it, 0, 0, 0, late)).status, 402);
  assert.equal(openIn(it, 'settling').length, 1);
  await door.stop('SIGKILL');
  assert.deepEqual(hours(it), [0, 0]);
  it.coinbase.settles = undefined;
  // The money moves after all.
  const { from, nonce, to, value } = late.payload.authorization;
  for (const chain of it.base.chains) chain.nonces.set(`${from} ${nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${hash(nonce)}`, to, value: BigInt(value) });
  await door.start();
  await settled(it);
  await inTime(() => assert.deepEqual(hours(it), [1, 1]));
  for (let n = 0; n < 2; n++) {
    await door.stop(n ? 'SIGKILL' : 'SIGTERM');
    await door.start();
    await sleep(6000);
    assert.deepEqual(hours(it), [1, 1]);
  }
  assert.equal((await sendTo(it, 0, 0, 1, await exact(required))).status, 200);
  await settled(it);
  await inTime(() => assert.deepEqual(hours(it), [2, 2]));
});

test('a door that is killed before any write of a paid hour adds the share once or not at all, and the next hour earns as ever', { skip: noStrace, timeout: 1_100_000 }, async (t) => {
  const first = async (it: Town): Promise<number | string> => sendTo(it, 0, 0, 0, await exact(await asks(it, 0), RENTER, { validBefore: String(seconds() + 125) })).then(({ status }) => status, () => 'killed');
  const under = async (it: Town, by: string[]): Promise<void> => {
    const [door] = it.doors as [Town['doors'][0]];
    await door.stop();
    for (const name of ['asked.jsonl', 'settling.jsonl']) writeFileSync(join(door.dataDir, name), '');
    door.under = by;
    await door.start().catch(() => {});
    delete door.under;
  };
  // Each write of an hour that goes well.
  const log = join(logs, 'log');
  const well = await one();
  await under(well, logged(log));
  assert.equal(await first(well), 200);
  await settled(well);
  const writes = writesIn(log, well.doors[0]!.dataDir).filter(({ call }) => call.startsWith('rename') || call.includes('write'));
  assert.ok(writes.some(({ file }) => file === REFERRALS_FILE), JSON.stringify(writes));
  await well.close();
  let lost = 0;
  const rows = await each(t, writes, nameOf, async (write: Write) => {
    const it = await one();
    await under(it, killedBefore(write)(it.doors[0]!.dataDir));
    const said = await first(it);
    for (let i = 0; i < 100 && it.doors[0]!.pid() !== undefined; i++) await sleep(20);
    if (it.doors[0]!.pid() !== undefined) { await it.close(); return null; }
    await it.doors[0]!.start();
    await settled(it);
    const [byRenter, shares] = hours(it);
    assert.ok(shares === byRenter || shares === byRenter - 1, `${byRenter} hours, ${shares} shares`);
    if (shares < byRenter) lost++;
    // The host was paid and the payment lapsed, so there is no next hour of this lease.
    if (leaseIn(it, 0, 0).stopped) {
      assert.deepEqual([byRenter, shares], [0, 0]);
      t.diagnostic(`${nameOf(write)}: ${said}, then 0/0, stopped`);
      await it.close();
      return nameOf(write);
    }
    const { nextIndex } = leaseIn(it, 0, 0);
    assert.equal((await sendTo(it, 0, 0, nextIndex, await exact(await asks(it, 0, nextIndex)))).status, 200);
    await settled(it);
    const then = hours(it);
    // The home belongs to nobody if it was the first hour whose share was lost.
    t.diagnostic(`${nameOf(write)}: ${said}, then ${byRenter}/${shares}, after one more hour ${then.join('/')}`);
    assert.ok(then[0] === byRenter + 1 && then[1] <= then[0] && then[1] >= shares, String(then));
    await it.close();
    return nameOf(write);
  });
  assert.ok(rows.filter(Boolean).length >= 3, String(rows));
  t.diagnostic(`${rows.filter(Boolean).length} of ${writes.length} killed it, ${lost} lost the share`);
});
