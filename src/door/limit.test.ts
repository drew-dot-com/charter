import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_KEYS, slidingLimit } from './limit.js';

test('allows max hits per key in the window, then refuses; other keys are independent', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 2, 60_000);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  assert.equal(allow('b'), true, 'a different key has its own count');
  t = 30_000;
  assert.equal(allow('a'), false, 'both hits are still inside the window');
});

test('the window slides per hit, and a refused call does not extend it', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 2, 60_000);
  assert.equal(allow('a'), true);
  t = 40_000;
  assert.equal(allow('a'), true);
  t = 50_000;
  assert.equal(allow('a'), false);
  t = 60_001;
  assert.equal(allow('a'), true, 'the first hit aged out; the refusal at 50s counted for nothing');
  t = 100_001;
  assert.equal(allow('a'), true, 'the 40s hit aged out too');
});

test('a limiter that allows nothing refuses every key and retains none of them', () => {
  let t = 0;
  for (const max of [0, -1, Number.NaN]) {
    const allow = slidingLimit(() => t, max, 3_600_000);
    for (let i = 0; i < MAX_KEYS + 100; i++) assert.equal(allow(`k${i}`), false);
    assert.equal(allow('k0'), false, 'still refused, and no entry was kept to evict or expire');
  }
  t = 3_600_001;
  const allow = slidingLimit(() => t, 0, 3_600_000);
  assert.equal(allow('a'), false);
});

test('distinct keys inside one window are bounded at MAX_KEYS, evicting least-recently-hit first', () => {
  const t = 0;
  const allow = slidingLimit(() => t, 1, 3_600_000);
  for (let i = 0; i < MAX_KEYS; i++) assert.equal(allow(`k${i}`), true);
  assert.equal(allow('k0'), false, 'at the cap the oldest key is still retained and limited');
  assert.equal(allow('new'), true, 'a new key is admitted at the cap');
  // Admitting 'new' evicted the least-recently-hit key. The refused k0 call above refreshed k0,
  // so k1 was the oldest and is the one whose accounting was dropped.
  assert.equal(allow('k1'), true, 'k1 was evicted, so its count starts over');
  assert.equal(allow('k0'), false, 'k0 was refreshed by its refused call and kept its count');
  assert.equal(allow(`k${MAX_KEYS - 1}`), false, 'recent keys keep their counts under a flood');
});

test('a key still being hit survives a distinct-key flood; untouched keys churn', () => {
  const t = 0;
  const allow = slidingLimit(() => t, 1, 3_600_000);
  assert.equal(allow('keep'), true);
  for (let i = 0; i < MAX_KEYS; i++) {
    assert.equal(allow(`flood${i}`), true);
    if (i % 512 === 0) assert.equal(allow('keep'), false, 'keep stays limited while it is being hit');
  }
  assert.equal(allow('keep'), false, 'keep was refreshed through the flood and never evicted');
  assert.equal(allow('flood0'), true, 'the earliest flood key was evicted to bound retention');
});

test('expired keys stop counting after the window, cap or not', () => {
  let t = 0;
  const allow = slidingLimit(() => t, 1, 60_000);
  for (let i = 0; i < MAX_KEYS + 100; i++) allow(`k${i}`);
  t = 60_001;
  assert.equal(allow(`k${MAX_KEYS + 99}`), true, 'the newest key is allowed again once its hit ages out');
  assert.equal(allow('fresh'), true);
  assert.equal(allow('fresh'), false, 'and is limited from there');
});
