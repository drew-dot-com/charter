import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedAddress } from './guard.mjs';

test('documentation TEST-NET ranges are blocked, like the door safe-fetch list', () => {
  for (const ip of ['192.0.2.1', '198.51.100.1', '203.0.113.1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  assert.equal(isBlockedAddress('8.8.8.8'), false);
});
