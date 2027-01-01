import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isSshKeyBlob } from './ssh-key.js';

test('ssh-key.ts is the same file in src/shared and in charter-mcp', () => {
  assert.equal(
    readFileSync(new URL('./ssh-key.ts', import.meta.url), 'utf8'),
    readFileSync(new URL('../../mcp/src/ssh-key.ts', import.meta.url), 'utf8'),
  );
});

test('a huge valid-base64 blob is refused, not thrown on', () => {
  // Spreading the decoded bytes into String.fromCharCode threw RangeError at this size;
  // the check must answer false for a blob that is not a key, however large.
  const big = Buffer.alloc(300_000).toString('base64');
  assert.equal(isSshKeyBlob('ssh-ed25519', big), false);
});
