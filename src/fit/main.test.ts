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
  assert.equal(await homeFree('d', f([{ home: { free: 2 } }])), true);
  assert.equal(await homeFree('d', f([{ home: { free: 1 } }, {}])), false);
  assert.equal(await homeFree('d', f([{ home: { slots: 6 } }])), false);
  assert.equal(await homeFree('d', f({}, true)), false);
  assert.equal(await homeFree('d', f([], false)), false);
  assert.equal(await homeFree('d', (async () => { throw new Error('down'); }) as unknown as typeof fetch), false);
});

test('exec feeds stdin, returns the exit code, and kills at the timeout', async () => {
  assert.deepEqual(await exec('sh', ['-c', 'cat; exit 3'], { input: 'hi', timeoutMs: 5000 }), { code: 3, stdout: 'hi', stderr: '' });
  assert.equal((await exec('sleep', ['30'], { timeoutMs: 200 })).code, null);
  assert.equal((await exec('/no/such/program', [], { timeoutMs: 1000 })).code, null);
});

test('exec decodes output whole: a character split across pipe chunks is not corrupted, and the cap is in bytes', async () => {
  const split = "process.stdout.write(Buffer.from([0xf0, 0x9f])); setTimeout(() => process.stdout.write(Buffer.from([0x98, 0x80, 10])), 50)";
  const r = await exec('node', ['-e', split], { timeoutMs: 5000 });
  assert.equal(r.stdout, '\u{1f600}\n');
  const big = await exec('node', ['-e', "process.stdout.write('\u{1f600}'.repeat(20000))"], { timeoutMs: 5000 });
  assert.equal(Buffer.byteLength(big.stdout, 'utf8'), 64 * 1024);
  assert.ok(!big.stdout.includes('\ufffd'));
});
