import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smokeFreeOnly } from './smoke-args.mjs';

test('smoke args: no flag runs the paid call, --free skips it', () => {
  assert.equal(smokeFreeOnly([]), false);
  assert.equal(smokeFreeOnly(['--free']), true);
});

test('smoke args: a mistyped or extra flag is refused, instead of falling through to the paid call', () => {
  for (const args of [['--fre'], ['--free=true'], ['free'], ['--free', '--free'], ['--free', 'extra']]) {
    assert.throws(() => smokeFreeOnly(args), /usage: node scripts\/smoke\.mjs \[--free\]/, args.join(' '));
  }
});
