import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bountiesHtml, renderBounty } from './bounties.js';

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

test('a closesAt outside the Date range still lists the bounties, with no closing date', () => {
  const html = bountiesHtml({ bounties: [row], closesAt: 1e20 });
  assert.match(html, /Rent &lt;from&gt; cold/);
  assert.equal(html.includes('These close'), false);
  assert.match(bountiesHtml({ bounties: [row], closesAt: Date.parse('2027-01-15T00:00:00Z') }), /These close 2027-01-15\./);
  assert.equal(bountiesHtml(null), '<p>No bounties are open right now.</p>');
});

test('an open bounty with several slots says how many are left and links every payout', () => {
  const t1 = '0x' + 'ab'.repeat(32), t2 = '0x' + 'cd'.repeat(32);
  const h = renderBounty({ ...row, status: 'open', slots: 4, slotsLeft: 2, payoutTxs: [t1, t2, 'javascript:x'] });
  assert.match(h, /2 of 4 slots left/);
  assert.match(h, new RegExp(t1));
  assert.match(h, new RegExp(t2));
  assert.equal(h.includes('javascript'), false);
});
