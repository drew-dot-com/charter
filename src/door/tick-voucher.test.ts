import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerText, tickVoucher } from './tick-voucher.js';

const TOP = (1n << 64n) - 1n;
const Q = { price: 5000n, amount: 5000n, start: 50_000n, charged: 50_000n, unanswered: 0n };

test('kind 1: one tick signs at most one tick\'s price', () => {
  assert.deepEqual(tickVoucher(Q), { sign: 55_000n });
  assert.deepEqual(tickVoucher({ ...Q, amount: 0n }), { no: 'amount' });
  assert.deepEqual(tickVoucher({ ...Q, amount: 5001n }), { no: 'amount' });
  assert.deepEqual(tickVoucher({ ...Q, charged: 50_001n }), { no: 'charged' });
  assert.equal(answerText({ sign: 55_000n }), 'sign 55000');
  assert.equal(answerText({ no: 'too_big' }), 'no too_big');
});

test('kind 1: a field no line can carry is too_big, however the voucher comes out', () => {
  assert.deepEqual(tickVoucher({ ...Q, start: 0n, charged: 0n, unanswered: TOP + 1n }), { no: 'too_big' });
  assert.deepEqual(tickVoucher({ ...Q, charged: -100n }), { no: 'too_big' });
  assert.deepEqual(tickVoucher({ ...Q, price: TOP + 1n }), { no: 'too_big' });
});
