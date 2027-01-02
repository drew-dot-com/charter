import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { leaseRefOf } from '../door/receipts.js';
import { asks, exact, idOf, leaseIn, openIn, sendTo, withLeases } from './hours.js';
import { hash, skip } from './made.js';

/** It takes the 10 minutes for which a late payment is looked for, so it has a file of its own. */
test('each late payment gets one last look, also when Base was silent all the time', { skip, timeout: 900_000 }, async (t) => {
  const count = 4;
  const it = await withLeases(Array.from({ length: count + 1 }, () => ({})), { doors: ['rattle'] });
  it.coinbase.settles = 'no';
  const began = Date.now();
  const payments = [];
  for (let n = 0; n <= count; n++) {
    payments.push(await exact(await asks(it, n)));
    assert.equal((await sendTo(it, 0, n, 0, payments[n])).status, 402);
  }
  // From here on it takes each question and says nothing.
  it.base.hangs = true;
  await sleep(began + 599_000 - Date.now());
  assert.equal(openIn(it, 'settling').length, count + 1);
  // All but the last arrived long ago. Base says so from now on.
  const chain = it.base.chains[0]!;
  for (const { payload } of payments.slice(0, count)) {
    const { from, nonce, to, value } = payload.authorization;
    chain.nonces.set(`${from} ${nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${hash(nonce)}`, to, value: BigInt(value) });
  }
  it.base.hangs = false;
  for (const until = Date.now() + 60_000; openIn(it, 'settling').length > 0; await sleep(500)) assert.ok(Date.now() < until, JSON.stringify(openIn(it, 'settling')));
  await sleep(500);
  const said = it.doors[0]!.said!();
  t.diagnostic(said.split('\n').filter((line) => line.includes('undecided')).join('; '));
  assert.deepEqual(Array.from({ length: count + 1 }, (_, n) => [leaseIn(it, n, 0).ticksPaidByRenter, leaseIn(it, n, 0).stopped]), [...Array(count).fill([1, false]), [0, true]]);
  for (let n = 0; n <= count; n++) {
    assert.ok(said.includes(`looking for a payment whose settlement failed: 10000 micro-USDC, lease ref ${leaseRefOf(idOf(n))}`));
    assert.ok(!said.includes(idOf(n)), 'the id of a lease reads the lease, so it is in no log');
  }
});
