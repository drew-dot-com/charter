import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exec, fitCommand, homeFree, priceMicro } from './main.js';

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

test('fitCommand: no argument serves, socks needs exactly a host and a port, anything else is usage', () => {
  assert.deepEqual(fitCommand([]), { kind: 'serve' });
  assert.deepEqual(fitCommand(['socks', 'home.example', '2222']), { kind: 'socks', host: 'home.example', port: 2222 });
  for (const argv of [['sock', 'home.example', '2222'], ['socks', 'home.example'], ['socks', 'home.example', '2222', 'extra'], ['socks', 'home.example', '0'], ['socks', 'home.example', '65536'], ['socks', 'home.example', '22.5'], ['serve']]) {
    assert.deepEqual(fitCommand(argv), { kind: 'usage' }, argv.join(' '));
  }
});
