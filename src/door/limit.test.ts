import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slidingLimit } from './limit.js';

test('slidingLimit: enforces max hits within windowMs and resets after window expires', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 2, 1_000);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  t += 1_000;
  assert.equal(allow('a'), true);
});

test('slidingLimit: avoids O(N^2) sweep and empty-entry retention under high distinct-key load', () => {
  let t = 1_000;
  const allowZero = slidingLimit(() => t, 0, 60_000);
  const startZero = performance.now();
  for (let i = 0; i < 6_000; i++) assert.equal(allowZero(`z-${i}`), false);
  const elapsedZero = performance.now() - startZero;
  assert.ok(elapsedZero < 250, `expected <250ms for 6k rejected keys, got ${elapsedZero.toFixed(1)}ms`);

  const allow = slidingLimit(() => t, 1, 60_000);
  const start = performance.now();
  for (let i = 0; i < 6_000; i++) assert.equal(allow(`k-${i}`), true);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250, `expected <250ms for 6k distinct active keys, got ${elapsed.toFixed(1)}ms`);
  assert.equal(allow('k-0'), false);
  t += 60_000;
  assert.equal(allow('k-0'), true);
});
