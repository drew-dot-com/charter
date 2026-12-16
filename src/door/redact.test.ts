import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorReason } from './redact.js';

test('errorReason: one short line, viem\'s shortMessage first, every URL scheme removed', () => {
  assert.equal(errorReason(new Error('boom at https://rpc.example/v2/KEY?x=1\n  more')), 'boom at <url> more');
  assert.equal(errorReason(Object.assign(new Error('long'), { shortMessage: 'short http://x.example/KEY' })), 'short <url>');
  assert.equal(errorReason(new Error('ws failed at wss://base.example/v2/SECRET_KEY')), 'ws failed at <url>');
  assert.equal(errorReason(new Error('db failed postgres://user:pass@db.internal:5432/app')), 'db failed <url>');
  assert.equal(errorReason('boom {"url":"https:\\/\\/rpc.example\\/v2\\/SECRETKEY"}'), 'boom {"url":"<url>"}');
  assert.equal(errorReason('boom at https:\\\\rpc.example\\v2\\SECRETKEY'), 'boom at <url>');
  assert.equal(errorReason('plain'), 'plain');
  assert.equal(errorReason(new Error('x'.repeat(300))).length, 200);
});
