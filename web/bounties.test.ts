import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bountyClosesLine, renderBounty } from './bounties.js';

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

test('a closesAt no Date can hold renders no closing line, instead of throwing the whole list away', () => {
  assert.equal(bountyClosesLine(Date.UTC(2026, 11, 31)), '<p>These close 2026-12-31.</p>');
  // Finite, but past the largest time a Date holds: toISOString on it throws RangeError.
  assert.equal(bountyClosesLine(8_640_000_000_000_001), '');
  assert.equal(bountyClosesLine(-8_640_000_000_000_001), '');
  assert.equal(bountyClosesLine(Number.NaN), '');
});
