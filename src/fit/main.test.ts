import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exec, homeFree, priceMicro } from './main.js';

test('priceMicro reads x402 dollars', () => {
  assert.equal(priceMicro('$0.05'), 50_000);
  assert.equal(priceMicro('$1'), 1_000_000);
  assert.equal(priceMicro('$0.000001'), 1);
  for (const bad of ['0.05', '$', '$0', '$0.0000001', '$-1', '$1e3']) assert.throws(() => priceMicro(bad));
});

test('homeFree needs two free homes on some offer, and is false on any failure', async () => {
  const f = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
  const offer = (free: number, tickPrice = '12000', over: Record<string, unknown> = {}) => ({
    images: ['charter-home'], tickPrice, home: { free, tested: true }, record: { new: false, successRate: 0.9 }, ...over,
  });
  assert.equal(await homeFree('d', f([offer(2)])), true);
  assert.equal(await homeFree('d', f([offer(1), {}])), false);
  assert.equal(await homeFree('d', f([{ images: ['charter-home'], tickPrice: '12000', home: { slots: 6 } }])), false);
  assert.equal(await homeFree('d', f({}, true)), false);
  assert.equal(await homeFree('d', f([], false)), false);
  assert.equal(await homeFree('d', (async () => { throw new Error('down'); }) as unknown as typeof fetch), false);
  // The run names no offer, so the door's pick decides: a full pick is refused with no
  // fallthrough, however much room a dearer offer has.
  assert.equal(await homeFree('d', f([offer(0), offer(2, '25000')])), false);
  // And a pick over the rent tool's tick cap is never signed for, even with room to spare.
  assert.equal(await homeFree('d', f([offer(2, '25000')])), false);
  assert.equal(await homeFree('d', f([offer(2, '25000')]), 30_000n), true);
  // A tested home is picked before a cheaper untested one, so its price is the one that counts.
  const untested = { images: ['charter-home'], tickPrice: '9000', home: { free: 2, tested: false }, record: { new: false, successRate: 0.9 } };
  assert.equal(await homeFree('d', f([untested, offer(2, '25000')])), false);
  // Room on an offer the run cannot open (another image, or waiting for funding) does not count.
  assert.equal(await homeFree('d', f([offer(0), { ...offer(2), images: ['charter-rattle-home'] }])), false);
  assert.equal(await homeFree('d', f([offer(0), offer(2, '12000', { record: { new: false, successRate: 0.9, funding: 'waiting' } })])), false);
});

test('exec feeds stdin, returns the exit code, and kills at the timeout', async () => {
  assert.deepEqual(await exec('sh', ['-c', 'cat; exit 3'], { input: 'hi', timeoutMs: 5000 }), { code: 3, stdout: 'hi', stderr: '' });
  assert.equal((await exec('sleep', ['30'], { timeoutMs: 200 })).code, null);
  assert.equal((await exec('/no/such/program', [], { timeoutMs: 1000 })).code, null);
});
