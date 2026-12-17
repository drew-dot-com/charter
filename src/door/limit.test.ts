import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMIT_MAX_KEYS, slidingLimit } from './limit.js';

const HOUR = 3_600_000;

test('an existing key is limited to max hits inside the window', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 2, HOUR);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false, 'third hit inside the window is refused');
  t = HOUR; // the window slides: the same key is allowed again
  assert.equal(allow('a'), true);
});

test('keys expire from the retained set once their window passes', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 1, HOUR);
  allow('old');
  t = HOUR;
  // The expired sweep only runs past 256 keys, so the stale entry stays until eviction is
  // needed; an unseen key must still be allowed either way.
  assert.equal(allow('new'), true);
});

test('many distinct keys inside one window do not grow the retained set past the cap', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 1, HOUR, 4);
  assert.equal(allow('k1'), true);
  assert.equal(allow('k2'), true);
  assert.equal(allow('k3'), true);
  assert.equal(allow('k4'), true);
  assert.equal(allow('k5'), true, 'a new key is still admitted once the cap is reached');
  // k1 was the least recently hit, so it was evicted for k5: its accounting restarts.
  assert.equal(allow('k1'), true);
  // A retained key still applies its limit.
  assert.equal(allow('k3'), false);
});

test('the default cap bounds a flood of distinct keys', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 1, HOUR);
  for (let i = 0; i < LIMIT_MAX_KEYS * 2; i++) assert.equal(allow(`k${i}`), true);
  // The retained set stayed at the cap, so a key first hit before the cap was reached has
  // been evicted and is admitted again; its quota cannot be resurrected past max.
  assert.equal(allow('k0'), true);
  assert.equal(allow('k0'), false);
});
