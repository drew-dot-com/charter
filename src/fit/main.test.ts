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

test('exec feeds stdin, returns the exit code, and kills at the timeout', async () => {
  assert.deepEqual(await exec('sh', ['-c', 'cat; exit 3'], { input: 'hi', timeoutMs: 5000 }), { code: 3, stdout: 'hi', stderr: '' });
  assert.equal((await exec('sleep', ['30'], { timeoutMs: 200 })).code, null);
  assert.equal((await exec('/no/such/program', [], { timeoutMs: 1000 })).code, null);
});

test('homeFree stops an endless offers answer at the cap instead of buffering it whole', async () => {
  const flag: { cancelled?: boolean } = {};
  const endless = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(' '.repeat(16 * 1024)));
        },
        cancel() {
          flag.cancelled = true;
        },
      }),
    )) as unknown as typeof fetch;
  assert.equal(await homeFree('d', endless), false);
  assert.equal(flag.cancelled, true, 'the reader is cancelled once the cap is crossed');
  const declared = (async () =>
    new Response(JSON.stringify([{ home: { free: 2 } }]), { headers: { 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  assert.equal(await homeFree('d', declared), false, 'a declared length over the cap is refused before reading');
  const flag2: { cancelled?: boolean } = {};
  const nonOk = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(' '.repeat(16 * 1024)));
        },
        cancel() {
          flag2.cancelled = true;
        },
      }),
      { status: 500 },
    )) as unknown as typeof fetch;
  assert.equal(await homeFree('d', nonOk), false);
  assert.equal(flag2.cancelled, true, 'a non-ok body is cancelled at once, not left to the timeout');
});
