import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBounty } from './bounties.js';

const row = { id: 'rent-cold', title: 'Rent <from> cold', payUsdc: '3.00', summary: 's', proof: ['payoutWallet', 'leaseId'], checks: 'c', status: 'open' as const, pendingClaims: 2 };

test('a bounty renders escaped, with pending claims while open', () => {
  const html = renderBounty(row);
  assert.match(html, /Rent &lt;from&gt; cold: 3.00 USDC/);
  assert.match(html, /2 claims waiting/);
});

test('a taken bounty links its payout and only a real tx hash', () => {
  const tx = '0x' + 'ab'.repeat(32);
  assert.match(renderBounty({ ...row, status: 'taken', payoutTx: tx }), new RegExp(`basescan.org/tx/${tx}`));
  const upper = '0x' + 'AB'.repeat(32);
  assert.match(renderBounty({ ...row, status: 'taken', payoutTx: upper }), new RegExp(`basescan.org/tx/${upper}`));
  assert.equal(renderBounty({ ...row, status: 'taken', payoutTx: 'javascript:x' }).includes('basescan'), false);
});
