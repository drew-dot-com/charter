import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closesLine, renderBounty } from './bounties.js';

const row = { id: 'rent-cold', title: 'Rent <from> cold', payUsdc: '3.00', summary: 's', proof: ['payoutWallet', 'leaseId'], checks: 'c', status: 'open' as const, pendingClaims: 2 };

test('a bounty renders escaped, with pending claims while open', () => {
  const html = renderBounty(row);
  assert.match(html, /Rent &lt;from&gt; cold: 3.00 USDC/);
  assert.match(html, /2 claims waiting/);
});

test('a taken bounty links its payout and only a real tx hash', () => {
  const tx = '0x' + 'ab'.repeat(32);
  assert.match(renderBounty({ ...row, status: 'taken', payoutTx: tx }), new RegExp(`basescan.org/tx/${tx}`));
  assert.equal(renderBounty({ ...row, status: 'taken', payoutTx: 'javascript:x' }).includes('basescan'), false);
});

test('an open bounty with several slots says how many are left and links every payout', () => {
  const t1 = '0x' + 'ab'.repeat(32), t2 = '0x' + 'cd'.repeat(32);
  const h = renderBounty({ ...row, status: 'open', slots: 4, slotsLeft: 2, payoutTxs: [t1, t2, 'javascript:x'] });
  assert.match(h, /2 of 4 slots left/);
  assert.match(h, new RegExp(t1));
  assert.match(h, new RegExp(t2));
  assert.equal(h.includes('javascript'), false);
});

const DAY = 86_400_000;
const S = Date.parse('2027-01-04T00:00:00Z');
const repeating = {
  ...row, id: 'weekly-fault', pendingClaims: 1, slots: 2, slotsLeft: 1, nextPeriodOpensAt: S + 7 * DAY,
  recurring: { periodDays: 7, takersPerPeriod: 2, maxPeriods: 4, capUsdc: '24.00', paidUsdc: '3.00', minPaidHours: 144, claimGraceHours: 48 },
  period: { number: 1, opensAt: S, endsAt: S + 7 * DAY, claimBy: S + 9 * DAY, placesLeft: 1 },
  claimsCountFor: { number: 1, placesLeft: 1, claimBy: S + 9 * DAY },
};

test('a recurring bounty shows its period, places left, next opening and limits', () => {
  const h = renderBounty(repeating);
  assert.match(h, /3\.00 USDC a period/);
  assert.match(h, /Period 1 of 4: 2027-01-04 00:00 to 2027-01-11 00:00 UTC/);
  assert.match(h, /1 of 2 places left/);
  assert.match(h, /Next period opens 2027-01-11 00:00 UTC/);
  assert.match(h, /144 paid hours/);
  assert.match(h, /24\.00 USDC in all/);
  assert.equal(h.includes('slots left'), false);
  assert.equal(h.includes('—'), false);
});

test('in the grace the page says which period a claim counts for, and a last period names no next one', () => {
  const h = renderBounty({ ...repeating, status: 'full', nextPeriodOpensAt: null, period: { ...repeating.period, number: 2, placesLeft: 0 } });
  assert.match(h, /Claims sent now count for period 1 \(1 place left\), until 2027-01-13 00:00 UTC/);
  assert.equal(h.includes('Next period'), false);
  assert.match(h, /Full for now/);
});

test('the closing line names the minute in UTC, and reads closed once it has passed', () => {
  const closesAt = Date.UTC(2027, 0, 19, 15, 30);
  assert.equal(closesLine(closesAt, closesAt - 1), '<p>The bounties paid once close 2027-01-19 15:30 UTC.</p>');
  assert.equal(closesLine(closesAt, closesAt + 1), '<p>The bounties paid once closed 2027-01-19 15:30 UTC.</p>');
  assert.equal(closesLine(Number.NaN, closesAt), '');
});
