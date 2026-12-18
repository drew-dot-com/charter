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

test('a status naming an Object.prototype member reads as itself, not the inherited function', () => {
  for (const status of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const html = renderBounty({ ...row, status: status as never });
    assert.ok(html.includes(`<strong>${status}</strong>`), status);
    assert.equal(html.includes('[native code]'), false);
    assert.equal(html.includes('[object Object]'), false);
  }
});
