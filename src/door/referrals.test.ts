import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReferral, shareOf, ReferralStore, REFERRALS_FILE } from './referrals.js';

test('parseReferral', () => {
  const a = '0x52908400098527886E0F7030069857D2E4169EE7'; // valid checksum
  assert.equal(parseReferral(undefined, []), undefined);
  assert.equal(parseReferral(a, []), a.toLowerCase());
  assert.equal(parseReferral(a.toLowerCase(), []), a.toLowerCase());
  assert.equal(parseReferral('0x52908400098527886E0F7030069857D2E4169Ee7', []), 'bad_referral'); // checksum broken
  assert.equal(parseReferral('0x' + '0'.repeat(40), []), 'bad_referral');
  assert.equal(parseReferral(a, [a.toLowerCase()]), 'bad_referral');
  assert.equal(parseReferral(a, [undefined]), a.toLowerCase());
  for (const v of [7, '', '0x12', {}, [a]]) assert.equal(parseReferral(v, []), 'bad_referral');
  assert.equal(parseReferral(null, []), undefined, 'null is the same as no referral');
});

test('shareOf', () => {
  assert.equal(shareOf({ paid: 7000n, fee: 0n, bps: 1000, hostListed: true }), 700n);
  assert.equal(shareOf({ paid: 7000n, fee: 0n, bps: 1000, hostListed: false }), 0n);
  assert.equal(shareOf({ paid: 7700n, fee: 700n, bps: 1000, hostListed: false }), 700n);
  assert.equal(shareOf({ paid: 7700n, fee: 300n, bps: 1000, hostListed: false }), 300n);
  assert.equal(shareOf({ paid: 7001n, fee: 0n, bps: 1000, hostListed: true }), 700n); // floor
  assert.equal(shareOf({ paid: 7000n, fee: 0n, bps: 0, hostListed: true }), 0n);
});

const R = '0x' + 'ab'.repeat(20);
const file = () => join(mkdtempSync(join(tmpdir(), 'referrals-')), REFERRALS_FILE);

test('store: accrue keeps the first owedSince; markPaid to zero clears it; a later accrue sets a new one', () => {
  const s = new ReferralStore(file());
  s.accrue(R, 700n, 1_000);
  s.accrue(R, 300n, 2_000);
  assert.deepEqual(s.get(R), { earned: 1000n, paid: 0n, seconds: 7_200, hours: 2, owedSince: 1_000 });
  assert.equal(s.owed(R), 1000n);
  assert.equal(s.totalOwed(), 1000n);
  s.markPaid(R, 400n, 'p1');
  assert.equal(s.get(R)?.owedSince, 1_000);
  s.markPaid(R, 600n, 'p2');
  assert.equal(s.owed(R), 0n);
  assert.equal(s.get(R)?.owedSince, undefined);
  s.accrue(R, 5n, 9_000);
  assert.equal(s.get(R)?.owedSince, 9_000);
  assert.equal(s.owed('0xunknown'), 0n);
  assert.equal(s.get('0xunknown'), undefined);
  assert.deepEqual(s.all().map((r) => r.address), [R]);
});

test('store: markPaid twice with the same payout id adds once, also after a reload', () => {
  const f = file();
  const s = new ReferralStore(f);
  s.accrue(R, 1000n, 1);
  s.markPaid(R, 300n, 'x');
  s.markPaid(R, 300n, 'x');
  assert.equal(s.get(R)?.paid, 300n);
  const t = new ReferralStore(f);
  t.markPaid(R, 300n, 'x');
  assert.equal(t.get(R)?.paid, 300n);
  assert.equal(t.get(R)?.lastPayoutId, 'x');
  t.markPaid(R, 200n, 'y');
  assert.equal(t.get(R)?.paid, 500n);
  assert.equal(new ReferralStore(f).owed(R), 500n);
});

test('store: hold and release', () => {
  const s = new ReferralStore(file());
  s.accrue(R, 1n, 1);
  s.hold(R, 'bad transfer');
  assert.equal(s.get(R)?.held, 'bad transfer');
  s.release(R);
  assert.equal(s.get(R)?.held, undefined);
});

test('store: hold on an address never seen creates a held record with nothing owed', () => {
  const f = file();
  const s = new ReferralStore(f);
  s.hold(R.toUpperCase().replace('0X', '0x'), 'unresolved payout x');
  assert.deepEqual(s.get(R), { earned: 0n, paid: 0n, seconds: 0, hours: 0, held: 'unresolved payout x' });
  assert.equal(new ReferralStore(f).get(R)?.held, 'unresolved payout x');
  s.release('0x' + '99'.repeat(20));
  assert.equal(s.get('0x' + '99'.repeat(20)), undefined);
});

test('store: accrue counts the interval in hours, not the tick', () => {
  const s = new ReferralStore(file());
  // Two 30-minute ticks are one paid hour, not two.
  s.accrue(R, 700n, 1_000, 1800);
  s.accrue(R, 700n, 2_000, 1800);
  assert.equal(s.get(R)?.hours, 1);
  // Four 15-minute ticks are one paid hour.
  s.accrue(R, 700n, 3_000, 900);
  s.accrue(R, 700n, 4_000, 900);
  s.accrue(R, 700n, 5_000, 900);
  s.accrue(R, 700n, 6_000, 900);
  assert.equal(s.get(R)?.hours, 2);
  // A two-hour tick is two paid hours; no interval is an hourly tick, as before.
  s.accrue(R, 700n, 7_000, 7200);
  assert.equal(s.get(R)?.hours, 4);
  s.accrue(R, 700n, 8_000);
  assert.equal(s.get(R)?.hours, 5);
});

test('store: 3,600 one-minute ticks read as exactly 60 hours, no float drift', () => {
  const s = new ReferralStore(file());
  for (let i = 0; i < 3600; i++) s.accrue(R, 1n, i * 1_000, 60);
  assert.equal(s.get(R)?.seconds, 216_000);
  // Strict equality: adding 60/3600 to a float total 3,600 times leaves 59.999999999997875.
  assert.equal(s.get(R)?.hours, 60);
});

test('store: a legacy file with float hours migrates to whole seconds on load', () => {
  const f = file();
  const other = '0x' + 'cd'.repeat(20);
  // The first record is what the old float accumulation left after 3,600 one-minute ticks;
  // the second is a plain fractional total. Neither file record carries `seconds`.
  writeFileSync(f, JSON.stringify({
    referrers: {
      [R]: { earned: '3600', paid: '0', hours: 59.999999999997875 },
      [other]: { earned: '700', paid: '0', hours: 1.5 },
    },
    homes: {},
  }));
  const s = new ReferralStore(f);
  assert.equal(s.get(R)?.seconds, 216_000, 'rounding to whole seconds repairs the drifted total');
  assert.equal(s.get(R)?.hours, 60);
  assert.equal(s.get(other)?.seconds, 5_400);
  assert.equal(s.get(other)?.hours, 1.5);
  // Migrated records keep accruing in whole seconds and survive a reload.
  s.accrue(R, 1n, 9_000, 60);
  assert.equal(new ReferralStore(f).get(R)?.seconds, 216_060);
});

test('store: hours ahead of seconds on load wins, so a downgrade does not lose accruals', () => {
  const f = file();
  // This build wrote seconds 3,600 / hours 1; an older build then accrued two more ticks
  // into `hours` alone, leaving `seconds` stale. The larger total is the paid time.
  writeFileSync(f, JSON.stringify({ referrers: { [R]: { earned: '300', paid: '0', seconds: 3_600, hours: 3 } }, homes: {} }));
  const s = new ReferralStore(f);
  assert.equal(s.get(R)?.seconds, 10_800);
  assert.equal(s.get(R)?.hours, 3);
  // And the reverse: seconds ahead of the derived hours (the normal save) is kept as-is.
  writeFileSync(f, JSON.stringify({ referrers: { [R]: { earned: '300', paid: '0', seconds: 5_400, hours: 1.5 } }, homes: {} }));
  assert.equal(new ReferralStore(f).get(R)?.seconds, 5_400);
});

test('store: accrue refuses a negative/fractional interval and changes nothing; zero accrues money only', () => {
  const s = new ReferralStore(file());
  s.accrue(R, 700n, 1_000, 1800);
  for (const bad of [-60, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => s.accrue(R, 700n, 2_000, bad), RangeError, `interval ${bad}`);
  }
  assert.deepEqual(s.get(R), { earned: 700n, paid: 0n, seconds: 1_800, hours: 0.5, owedSince: 1_000 });
  // The settled-tick fallback for an unusable snapshot interval: the earned share
  // still lands, the paid-time figure just does not move.
  s.accrue(R, 700n, 2_000, 0);
  assert.deepEqual(s.get(R), { earned: 1400n, paid: 0n, seconds: 1_800, hours: 0.5, owedSince: 1_000 });
});

test('store: corrupt stored seconds/hours fail loudly instead of migrating to NaN/negative', () => {
  const f = file();
  for (const rec of [
    { earned: '0', paid: '0', seconds: -3_600 },
    { earned: '0', paid: '0', hours: -2 },
    { earned: '0', paid: '0', hours: 'x' },
    { earned: '0', paid: '0', seconds: 3_600, hours: {} },
    { earned: '0', paid: '0', seconds: null, hours: 1 },
    { earned: '0', paid: '0', seconds: 1.5 },
    { earned: '0', paid: '0', seconds: 1e308 },
    { earned: '0', paid: '0', hours: 1e308 },
  ]) {
    writeFileSync(f, JSON.stringify({ referrers: { [R]: rec }, homes: {} }));
    assert.throws(() => new ReferralStore(f), /invalid (seconds|hours)/, JSON.stringify(rec));
  }
});

test('store: bindHome keeps the first; setHome replaces and unbinds', () => {
  const s = new ReferralStore(file());
  const other = '0x' + 'cd'.repeat(20);
  assert.equal(s.bindHome('h1', R), true);
  assert.equal(s.bindHome('h1', other), false);
  assert.equal(s.homeReferrer('h1'), R);
  s.setHome('h1', other);
  assert.equal(s.homeReferrer('h1'), other);
  s.setHome('h1', undefined);
  assert.equal(s.homeReferrer('h1'), undefined);
  assert.equal(s.bindHome('h1', R), true);
});

test('store: a new store on the same file reads everything back', () => {
  const f = file();
  const s = new ReferralStore(f);
  s.accrue(R, 1234n, 5);
  s.markPaid(R, 34n, 'p1');
  s.hold(R, 'why');
  s.bindHome('h1', R);
  const t = new ReferralStore(f);
  assert.deepEqual(t.get(R), { earned: 1234n, paid: 34n, seconds: 3_600, hours: 1, held: 'why', owedSince: 5, lastPayoutId: 'p1' });
  assert.equal(t.homeReferrer('h1'), R);
  assert.equal(t.totalOwed(), 1200n);
});

test('store: a missing file is empty; unparseable JSON throws', () => {
  const f = file();
  const s = new ReferralStore(f);
  assert.equal(s.totalOwed(), 0n);
  assert.deepEqual(s.all(), []);
  writeFileSync(f, '{');
  assert.throws(() => new ReferralStore(f));
});
