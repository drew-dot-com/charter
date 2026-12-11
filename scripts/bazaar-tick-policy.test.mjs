import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE_USDC, onlyDoorTick } from './bazaar-tick-policy.mjs';

const PAY_TO = '0x' + '11'.repeat(20);
const TICK = 12000n;
const req = (over = {}) => ({
  scheme: 'exact',
  network: 'eip155:8453',
  asset: BASE_USDC,
  payTo: PAY_TO,
  amount: '12000',
  ...over,
});

test('only the door tick itself is signable: exact USDC on Base, to the door payee, at most one tick', () => {
  const policy = onlyDoorTick(PAY_TO, TICK);
  assert.deepEqual(policy(2, [req()]), [req()]);
  assert.deepEqual(policy(2, [req({ amount: '1' })]), [req({ amount: '1' })]);
  // A 402 quoting more than the tick, another payee, another asset, network or scheme signs nothing.
  for (const bad of [
    req({ amount: '1000000' }),
    req({ amount: '12001' }),
    req({ payTo: '0x' + 'aa'.repeat(20) }),
    req({ asset: '0x' + 'bb'.repeat(20) }),
    req({ network: 'eip155:1' }),
    req({ scheme: 'batch-settlement' }),
    req({ amount: '12.5' }),
    req({ amount: '' }),
  ]) {
    assert.deepEqual(policy(2, [bad]), [], JSON.stringify(bad));
  }
  // Of a mixed price list only the door's own tick survives.
  assert.deepEqual(policy(2, [req({ amount: '1000000' }), req()]), [req()]);
});
