import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockedAddress } from './safe-fetch.js';

test('the non-global special ranges are refused, like the documentation and benchmarking v4 ranges', () => {
  for (const ip of ['2001:2::1', '2001:10::1', '2001:20::1', '2001:30::1', '3fff::1', '5f00::1', '192.88.99.1']) {
    assert.equal(blockedAddress(ip), true, ip);
  }
  for (const ip of ['2606:4700:4700::1111', '8.8.8.8', '192.12.109.1']) assert.equal(blockedAddress(ip), false, ip);
});
