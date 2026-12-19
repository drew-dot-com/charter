import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slidingLimit, LIMIT_MAX_KEYS } from './limit.js';

function rig(max: number, windowMs = 60_000) {
  let t = 1_000_000;
  return { allow: slidingLimit(() => t, max, windowMs), advance: (ms: number) => (t += ms) };
}

test('at most max hits per key in the window; other keys and a slid window are unaffected', () => {
  const { allow, advance } = rig(3);
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('a')], [true, true, true, false]);
  assert.equal(allow('b'), true);
  advance(59_999);
  assert.equal(allow('a'), false);
  advance(1); // the first hits are now exactly one window old: expired
  assert.equal(allow('a'), true);
});

test('a refused attempt is not counted, so the key recovers as hits age out one by one', () => {
  const { allow, advance } = rig(2);
  assert.equal(allow('a'), true);
  advance(30_000);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  advance(30_001); // first hit expired, second still in window
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
});

test('distinct keys inside one window do not grow the retained set past the cap', () => {
  const { allow } = rig(1, 3_600_000);
  for (let i = 0; i < LIMIT_MAX_KEYS; i++) assert.equal(allow(`k${i}`), true);
  // At the cap nothing has been forgotten yet: every key is still limited.
  assert.equal(allow('k0'), false);
  assert.equal(allow(`k${LIMIT_MAX_KEYS - 1}`), false);
  // One more distinct key forgets exactly the least-recently-hit key:
  // k0 and the last key were just hit above, so k1 is the one forgotten.
  assert.equal(allow('new'), true);
  assert.equal(allow('k0'), false);
  assert.equal(allow('k1'), true);
});

test('a flood of distinct keys forgets the oldest, not a key still being hit', () => {
  const { allow } = rig(1, 3_600_000);
  assert.equal(allow('victim'), true);
  for (let i = 0; i < LIMIT_MAX_KEYS - 1; i++) assert.equal(allow(`f${i}`), true);
  assert.equal(allow('victim'), false); // still remembered, and now most-recent
  for (let i = 0; i < LIMIT_MAX_KEYS - 1; i++) assert.equal(allow(`g${i}`), true);
  assert.equal(allow('victim'), false); // the flood forgot its own oldest keys first
});

test('expired keys do not crowd out active ones', () => {
  const { allow, advance } = rig(1);
  for (let i = 0; i < LIMIT_MAX_KEYS; i++) assert.equal(allow(`old${i}`), true);
  advance(60_001);
  for (let i = 0; i < LIMIT_MAX_KEYS; i++) assert.equal(allow(`new${i}`), true);
  assert.equal(allow('new0'), false);
  assert.equal(allow(`new${LIMIT_MAX_KEYS - 1}`), false);
});

test('a max of 0 refuses every key and stores nothing to leak', () => {
  const { allow } = rig(0);
  for (let i = 0; i < LIMIT_MAX_KEYS * 3; i++) assert.equal(allow(`k${i}`), false);
  assert.equal(allow('k0'), false);
});
