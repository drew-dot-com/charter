import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Response } from 'express';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { facilitatorOffersBatch, settleTxOf } from './seller.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
const res = (h: unknown) => ({ getHeader: () => h }) as unknown as Response;
const TX = '0x' + 'ab'.repeat(32);

test('settleTxOf returns the hash from a successful PAYMENT-RESPONSE', () => {
  assert.equal(settleTxOf(res(b64({ success: true, transaction: TX, network: 'eip155:8453' }))), TX);
});

test('settleTxOf ignores a failed or malformed response', () => {
  assert.equal(settleTxOf(res(b64({ success: false, transaction: TX }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true, transaction: '' }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true, transaction: '0x1234' }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true }))), undefined);
  assert.equal(settleTxOf(res('not base64!')), undefined);
  assert.equal(settleTxOf(res(['a'])), undefined);
  assert.equal(settleTxOf(res(undefined)), undefined);
});

test('facilitatorOffersBatch counts a facilitator that accepts then stalls as no, instead of hanging boot', async () => {
  // Accepts the connection and never answers: the unbounded await this replaces never settled.
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    assert.equal(await facilitatorOffersBatch(`http://127.0.0.1:${port}`, 'eip155:8453', 50), false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
