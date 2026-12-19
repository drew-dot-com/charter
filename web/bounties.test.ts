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

test('a bounty whose proof is not a list of strings still renders, instead of throwing the whole list away', () => {
  for (const proof of ['leaseId', null, undefined, 3, [42, 'leaseId']]) {
    const html = renderBounty({ ...row, proof } as never);
    assert.match(html, /Rent &lt;from&gt; cold/);
  }
  assert.match(renderBounty({ ...row, proof: [42, 'leaseId'] } as never), /<code>leaseId<\/code>/);
});

test('slot and claim counts that are not whole numbers in range are not shown', () => {
  for (const bad of [{ slots: 3, slotsLeft: NaN }, { slots: 3, slotsLeft: 1.5 }, { slots: 3, slotsLeft: -1 }, { slots: 3, slotsLeft: 4 }, { slots: 2.5, slotsLeft: 1 }]) {
    assert.equal(renderBounty({ ...row, ...bad }).includes('slots left'), false);
  }
  assert.match(renderBounty({ ...row, slots: 3, slotsLeft: 0 }), /0 of 3 slots left/);
  for (const pendingClaims of [NaN, 1.5, Infinity, -1]) {
    assert.equal(renderBounty({ ...row, pendingClaims }).includes('waiting for a check'), false);
  }
});

test('an open bounty with several slots says how many are left and links every payout', () => {
  const t1 = '0x' + 'ab'.repeat(32), t2 = '0x' + 'cd'.repeat(32);
  const h = renderBounty({ ...row, status: 'open', slots: 4, slotsLeft: 2, payoutTxs: [t1, t2, 'javascript:x'] });
  assert.match(h, /2 of 4 slots left/);
  assert.match(h, new RegExp(t1));
  assert.match(h, new RegExp(t2));
  assert.equal(h.includes('javascript'), false);
});
