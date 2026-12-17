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

test('a closing date no Date can hold renders no line, instead of failing the whole list', () => {
  assert.equal(closesLine(Date.UTC(2027, 0, 15)), '<p>These close 2027-01-15.</p>');
  for (const bad of [1e20, -1e20, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(closesLine(bad), '', String(bad));
});
