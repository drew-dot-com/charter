import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fetchReceiptSigner, SIGNER_MAX_BYTES } from './bounty-check.js';

/** A local answer for the door read. safeFetch is left real: only its resolver and the http gate are faked. */
const DEPS = { allowHttp: true, resolve: async () => ['127.0.0.1'], blocked: () => false };

async function serve(handler: (res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const s: Server = createServer((_req, res) => handler(res));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1/door`,
    close: () => new Promise((r) => (s.closeAllConnections(), s.close(() => r()))),
  };
}

const read = (url: string) => fetchReceiptSigner(url, undefined, DEPS);

test('the signer is read off an ordinary answer', async () => {
  const signer = 'Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS';
  const s = await serve((res) => res.end(JSON.stringify({ receiptSigner: signer })));
  try {
    assert.equal(await read(s.url), signer);
  } finally {
    await s.close();
  }
});

test('a declared length past the cap is refused before the body is read', async () => {
  let written = false;
  const s = await serve((res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(SIGNER_MAX_BYTES + 1) });
    // Deliberately short: the refusal has to come from the header, not from counting these bytes.
    res.write('{"receiptSigner":"');
    written = true;
  });
  try {
    await assert.rejects(read(s.url), /too_large: \d+ bytes declared/);
    assert.equal(written, true);
  } finally {
    await s.close();
  }
});

test('an endless body is cut off at the cap and the connection is dropped', async () => {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const s = await serve((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"receiptSigner":"');
    // No content-length, so only reading the stream can find the end of what we will take.
    timer = setInterval(() => {
      if (!res.write('x'.repeat(8192))) return;
    }, 1);
    res.on('close', () => (closed = true));
  });
  try {
    await assert.rejects(read(s.url), /too_large: over 65536 bytes/);
    for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(closed, true);
  } finally {
    clearInterval(timer);
    await s.close();
  }
});

test('a non-ok answer names its status, and the body is not used', async () => {
  const s = await serve((res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ receiptSigner: 'not-this-one' }));
  });
  try {
    await assert.rejects(read(s.url), /the door answered 503/);
  } finally {
    await s.close();
  }
});

test('an answer that is not JSON says so', async () => {
  const s = await serve((res) => res.end('<html>busy</html>'));
  try {
    await assert.rejects(read(s.url), /the door answer is not JSON/);
  } finally {
    await s.close();
  }
});

test('an answer with no signer, or one that is not a string, is refused', async () => {
  for (const body of ['{}', '[]', '{"receiptSigner":42}', '{"receiptSigner":null}', 'null']) {
    const s = await serve((res) => res.end(body));
    try {
      await assert.rejects(read(s.url), /the door names no receipt signer/, body);
    } finally {
      await s.close();
    }
  }
});
