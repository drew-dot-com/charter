import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downgradeForRedirect } from './redirect.mjs';

test('a method spelled with surrounding space downgrades like the bare method', () => {
  assert.equal(downgradeForRedirect(302, ' post '), true);
  assert.equal(downgradeForRedirect(303, ' get '), false);
  assert.equal(downgradeForRedirect(303, ' head '), false);
  assert.equal(downgradeForRedirect(307, ' post '), false);
});
