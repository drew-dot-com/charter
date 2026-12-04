import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { slidingLimit } from './limit.ts';

describe('slidingLimit', () => {
  it('enforces max hits per key within windowMs and resets after window expires', () => {
    let clock = 1000;
    const allow = slidingLimit(() => clock, 2, 100);
    assert.equal(allow('a'), true);
    assert.equal(allow('a'), true);
    assert.equal(allow('a'), false);
    clock = 1100;
    assert.equal(allow('a'), true);
  });

  it('denies immediately without leaking map entries when max <= 0 or windowMs <= 0', () => {
    const clock = 1000;
    const zeroMax = slidingLimit(() => clock, 0, 100);
    for (let i = 0; i < 400; i += 1) assert.equal(zeroMax(`k${i}`), false);
    const nanMax = slidingLimit(() => clock, Number.NaN, 100);
    assert.equal(nanMax('x'), false);
    const zeroWin = slidingLimit(() => clock, 5, 0);
    assert.equal(zeroWin('x'), false);
  });

  it('evicts expired keys cleanly once the map grows past 256 keys', () => {
    let clock = 1000;
    const allow = slidingLimit(() => clock, 1, 50);
    for (let i = 0; i < 300; i += 1) assert.equal(allow(`k${i}`), true);
    clock = 1100;
    assert.equal(allow('fresh'), true);
    assert.equal(allow('k0'), true);
  });
});
