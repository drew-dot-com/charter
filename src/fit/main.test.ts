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
  const f = (body: unknown, ok = true) => (async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 })) as unknown as typeof fetch;
  assert.equal(await homeFree('d', f([{ home: { free: 2 } }])), true);
  assert.equal(await homeFree('d', f([{ home: { free: 1 } }, {}])), false);
  assert.equal(await homeFree('d', f([{ home: { slots: 6 } }])), false);
  assert.equal(await homeFree('d', f({}, true)), false);
  assert.equal(await homeFree('d', f([], false)), false);
  assert.equal(await homeFree('d', (async () => { throw new Error('down'); }) as unknown as typeof fetch), false);
});

test('homeFree stops reading an offers answer past the cap instead of buffering it whole', async () => {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls > 200) return controller.close();
      controller.enqueue(new TextEncoder().encode(' '.repeat(64 * 1024)));
    },
    cancel() {
      cancelled = true;
    },
  });
  const big = (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  assert.equal(await homeFree('d', big), false);
  assert.equal(cancelled, true, 'the answer is cut off once the cap is crossed');
  assert.ok(pulls <= 70, `pulled ${pulls} chunks of 64 KiB for a 4 MiB cap`);
});

test('exec feeds stdin, returns the exit code, and kills at the timeout', async () => {
  assert.deepEqual(await exec('sh', ['-c', 'cat; exit 3'], { input: 'hi', timeoutMs: 5000 }), { code: 3, stdout: 'hi', stderr: '' });
  assert.equal((await exec('sleep', ['30'], { timeoutMs: 200 })).code, null);
  assert.equal((await exec('/no/such/program', [], { timeoutMs: 1000 })).code, null);
});
