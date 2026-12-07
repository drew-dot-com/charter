import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slidingLimit } from './limit.js';

test('slidingLimit allows up to max hits per window and recovers after windowMs', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 2, 100);
  assert.equal(allow('a'), true);
  t += 40;
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  t += 60; // first hit at 1000 is now <= t - 100
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  assert.equal(allow('b'), true);
});

test('slidingLimit with max <= 0 rejects without retaining empty entries', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 0, 100);
  for (let i = 0; i < 400; i++) {
    assert.equal(allow(`k${i}`), false);
  }
  t += 200;
  assert.equal(allow('k0'), false);
});

test('slidingLimit prunes expired keys once map grows past 256', () => {
  let t = 1_000;
  const allow = slidingLimit(() => t, 1, 100);
  for (let i = 0; i < 300; i++) assert.equal(allow(`old-${i}`), true);
  t += 100;
  // All 300 old keys are expired and pruned on the next check; reusing an old key succeeds.
  assert.equal(allow('old-0'), true);
  assert.equal(allow('old-0'), false);
});
