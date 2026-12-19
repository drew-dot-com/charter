import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiptSucceeded } from './tx-receipt.js';

const TX = ('0x' + '12'.repeat(32)) as `0x${string}`;
const OTHER = ('0x' + '34'.repeat(32)) as `0x${string}`;

test('receiptSucceeded: our own success is true, our own revert is false', () => {
  assert.equal(receiptSucceeded(TX, { transactionHash: TX, status: 'success' }), true);
  assert.equal(receiptSucceeded(TX, { transactionHash: TX, status: 'reverted' }), false);
});

test('receiptSucceeded: a replacement receipt throws, whatever its status', () => {
  for (const status of ['success', 'reverted'] as const) {
    assert.throws(() => receiptSucceeded(TX, { transactionHash: OTHER, status }), /replaced by/);
  }
});
