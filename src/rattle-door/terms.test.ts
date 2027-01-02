import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { FacilitatorClient } from '@x402/core/server';
import { privateKeyToAccount } from 'viem/accounts';
import { coreRunsHere, seeded } from '../door/test-core.js';
import type { X402Config } from '../x402/seller.js';
import { askDoor, askJson } from './ask.js';
import { gateFor } from './gate.js';
import { texts } from './programs.js';

/** What the door asks for its hours, against the library, as src/door/x402.ts has it write that. */

const skip = coreRunsHere();
const PAY_TO = '0x00000000000000000000000000000000000000B1';
/** It holds nothing. */
const CLAIM_KEY = `0x${'ab'.repeat(32)}` as const;
const CLAIM = privateKeyToAccount(CLAIM_KEY).address;

/** The gate alone on a port. */
async function library(t: TestContext, hasBatch: boolean, facilitator: Partial<FacilitatorClient> = {}): Promise<{ url: string; host: string; price: bigint }> {
  const cfg: X402Config = { payTo: PAY_TO, network: 'eip155:8453', facilitatorUrl: 'http://127.0.0.1:9', claimKey: CLAIM_KEY, channelDir: '.' };
  const it = { url: '', host: '', price: 1n };
  const app = express();
  app.use(gateFor(cfg, () => it.price, hasBatch, facilitator));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  it.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  it.url = `http://${it.host}`;
  return it;
}

test('the 402 is the library\'s, byte for byte: both routes, 200 prices, with and without batch-settlement', { skip }, async (t) => {
  const below = seeded(20261228);
  const folder = await texts();
  const prices = [1n, 9n, 999_999n, 1_000_000n, 1_000_001n, ...Array.from({ length: 195 }, () => BigInt(1 + below(below(2) ? 20_000 : 50_000_000)))];
  for (const hasBatch of [true, false]) {
    const theirs = await library(t, hasBatch);
    const asked: { op: string; bytes: Buffer }[] = [];
    const wanted: unknown[] = [];
    for (const price of prices) {
      theirs.price = price;
      const id = Array.from({ length: 32 }, () => below(16).toString(16)).join('');
      for (const [route, path] of [['tick', `/v1/leases/${id}/ticks`], ['rent', '/v1/rent']] as const) {
        const query = below(4) === 0 ? '?a=b&c' : '';
        const answer = await fetch(`${theirs.url}${path}${query}`, { method: 'POST' });
        wanted.push([answer.status, answer.headers.get('payment-required'), answer.headers.get('cache-control'), answer.headers.get('content-type'), await answer.text()]);
        asked.push({ op: 'p', bytes: Buffer.from(JSON.stringify([[folder, route, path, PAY_TO, CLAIM.toLowerCase(), hasBatch, Number(price), `${theirs.url}${path}${query}`], 'Payment required'])) });
      }
    }
    const got = (await askDoor(asked)).map((it) => {
      assert.ok(it.ok, it.bytes.toString());
      const [status, headers, body] = JSON.parse(it.bytes.toString()) as [number, [string, string][], string];
      const named = new Map(headers.map(([name, value]) => [name.toLowerCase(), value]));
      return [status, named.get('payment-required'), named.get('cache-control'), named.get('content-type'), Buffer.from(body, 'base64').toString()];
    });
    got.forEach((it, i) => assert.deepEqual(it, wanted[i], `${hasBatch} ${i}`));
    const schemes = (at: number): string[] => (JSON.parse(Buffer.from(String((got[at] as string[])[1]), 'base64').toString()) as { accepts: { scheme: string }[] }).accepts.map((it) => it.scheme);
    assert.deepEqual([schemes(0), schemes(1)], hasBatch ? [['batch-settlement', 'exact'], ['exact', 'batch-settlement']] : [['exact'], ['exact']]);
  }
});

test('the lease in a 402 is what the path has, as the library reads it, and there are no terms for nothing', { skip }, async (t) => {
  const theirs = await library(t, true);
  const folder = await texts();
  theirs.price = 5000n;
  for (const path of ['/v1/leases/a%20b/ticks', '/v1/leases/a/ticks/', '/v1/leases/%C3%A9/ticks', '/v1/leases/"/ticks']) {
    const answer = await fetch(`${theirs.url}${path}`, { method: 'POST' });
    // What fetch sent: it writes the quote as %22.
    const sent = new URL(path, theirs.url);
    const got = await askJson('p', [[folder, 'tick', sent.pathname, PAY_TO, CLAIM.toLowerCase(), true, 5000, sent.href], 'Payment required']) as [number, [string, string][], string];
    assert.equal(got[1].find(([name]) => name === 'PAYMENT-REQUIRED')?.[1], answer.headers.get('payment-required'), path);
  }
  assert.deepEqual(await askJson('p', [[folder, 'rent', '', PAY_TO, CLAIM.toLowerCase(), true, 0, 'http://a'], '']), { bad: 'None' });
  assert.deepEqual(await askJson('p', [[folder, 'rent', '', '0x1', CLAIM.toLowerCase(), true, 1, 'http://a'], '']), { bad: 'None' });
});
