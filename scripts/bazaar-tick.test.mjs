import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE, BASE_USDC, checkedTerms, onlyDoorExact } from './bazaar-tick.mjs';

const PAYTO = '0x1111111111111111111111111111111111111111';
const ok = {
  scheme: 'exact', network: BASE, asset: BASE_USDC, payTo: PAYTO, amount: '7000',
  maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' },
};

test('the policy signs only exact USDC on Base to the door payee, at or under the checked tick price', () => {
  const policy = onlyDoorExact(PAYTO, 7000n);
  assert.deepEqual(policy(2, [ok]), [ok]);
  const refused = [
    { ...ok, scheme: 'batch-settlement' },
    { ...ok, network: 'eip155:1' },
    { ...ok, asset: '0x0000000000000000000000000000000000000001' },
    { ...ok, payTo: '0x000000000000000000000000000000000000dEaD' },
    { ...ok, amount: '7001' },
    { ...ok, amount: '0' },
    { ...ok, amount: '7e3' },
    { ...ok, maxTimeoutSeconds: 301 },
    { ...ok, maxTimeoutSeconds: 315360000 },
    { ...ok, maxTimeoutSeconds: '300' },
    { ...ok, maxTimeoutSeconds: undefined },
    { ...ok, extra: { assetTransferMethod: 'permit2' } },
  ];
  assert.deepEqual(policy(2, refused), []);
  assert.deepEqual(policy(2, [...refused, ok]), [ok]);
  // Positive controls: the shortest timeout, and EIP-3009 named or unnamed.
  for (const good of [{ ...ok, maxTimeoutSeconds: 1 }, { ...ok, extra: { assetTransferMethod: 'eip3009' } }, { ...ok, extra: undefined }])
    assert.deepEqual(policy(2, [good]), [good]);
});

test('checkedTerms reads the cap and payee off the door and offer answers, or refuses', () => {
  const door = { payTo: PAYTO, network: BASE };
  assert.deepEqual(checkedTerms(door, { tickPrice: '7000' }), { payTo: PAYTO, cap: 7000n });
  assert.deepEqual(checkedTerms(door, { tickPrice: 7000 }), { payTo: PAYTO, cap: 7000n });
  for (const [d, o] of [
    [{ payTo: 'nope', network: BASE }, { tickPrice: '7000' }],
    [{ payTo: PAYTO, network: 'eip155:1' }, { tickPrice: '7000' }],
    [null, { tickPrice: '7000' }],
    [door, { tickPrice: '0' }],
    [door, { tickPrice: '-5' }],
    [door, { tickPrice: '7e3' }],
    [door, {}],
    [door, null],
  ]) assert.equal(checkedTerms(d, o), null, JSON.stringify([d, o]));
});
