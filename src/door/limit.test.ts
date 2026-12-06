import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slidingLimit } from './limit.js';

test('slidingLimit bounds the retained set: a flood of distinct keys is refused, never evicted', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 2, 60_000);
  // 'victim' reaches its limit first.
  assert.equal(allow('victim'), true);
  assert.equal(allow('victim'), true);
  assert.equal(allow('victim'), false);
  // Fill the map to the 256-key cap: victim + 255 distinct keys.
  for (let i = 0; i < 255; i++) assert.equal(allow(`key-${i}`), true);
  // Past the cap, new keys fail closed instead of evicting a live key...
  assert.equal(allow('key-255'), false);
  assert.equal(allow('key-256'), false);
  // ...so a saturated key's bucket is NOT reset by the flood: the bypass
  // that oldest-key eviction allowed (victim flipping back to true inside
  // the same window) is closed.
  assert.equal(allow('victim'), false);
  // ...while a key retained through the flood still counts its hits.
  assert.equal(allow('key-0'), true);
  assert.equal(allow('key-0'), false);
  // Once the window passes, expired entries are reclaimed and new keys
  // are admitted again.
  t += 60_001;
  assert.equal(allow('fresh-key'), true);
  assert.equal(allow('victim'), true);
});

test('slidingLimit still enforces the per-key limit inside the window', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 2, 60_000);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  assert.equal(allow('b'), true);
  t += 60_001;
  assert.equal(allow('a'), true);
});
