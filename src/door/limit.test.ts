import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slidingLimit } from './limit.js';

test('allows max hits per key in the window, then refuses until hits age out', () => {
  let t = 1_000_000;
  const allow = slidingLimit(() => t, 2, 60_000);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), true);
  assert.equal(allow('a'), false);
  assert.equal(allow('b'), true);
  t += 60_001;
  assert.equal(allow('a'), true);
});

test('a non-positive max refuses every key, however many distinct keys arrive', () => {
  let t = 1_000_000;
  const allow = slidingLimit(() => t, 0, 60_000);
  for (let i = 0; i < 1_000; i++) assert.equal(allow(`k${i}`), false);
  t += 3_600_000;
  assert.equal(allow('k0'), false);
});

test('many distinct active keys stay correct across sweeps', () => {
  let t = 1_000_000;
  const allow = slidingLimit(() => t, 1, 60_000);
  for (let i = 0; i < 600; i++) assert.equal(allow(`k${i}`), true);
  for (let i = 0; i < 600; i++) assert.equal(allow(`k${i}`), false);
  t += 61_000;
  for (let i = 0; i < 600; i++) assert.equal(allow(`k${i}`), true);
});
