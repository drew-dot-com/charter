import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timedFetch } from './runtime.js';

test('timedFetch keeps a signal carried by a Request input, not only one in init', async () => {
  let handed: AbortSignal | undefined;
  const base = (async (_input: unknown, init?: RequestInit) => {
    handed = init?.signal ?? undefined;
    return new Response('ok');
  }) as typeof fetch;
  const ctl = new AbortController();
  await timedFetch(60_000, base)(new Request('https://x.example/', { signal: ctl.signal }));
  assert.equal(handed?.aborted, false);
  ctl.abort();
  assert.equal(handed?.aborted, true, 'the caller aborting its Request aborts the timed call');
});

test('timedFetch keeps an init signal and still times out on its own', async () => {
  let handed: AbortSignal | undefined;
  const base = (async (_input: unknown, init?: RequestInit) => {
    handed = init?.signal ?? undefined;
    return new Response('ok');
  }) as typeof fetch;
  const ctl = new AbortController();
  await timedFetch(60_000, base)('https://x.example/', { signal: ctl.signal });
  ctl.abort();
  assert.equal(handed?.aborted, true);
  await timedFetch(1, base)('https://x.example/');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(handed?.aborted, true, 'the limit fires with no caller signal');
});
