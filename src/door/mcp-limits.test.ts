import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo, type Socket } from 'node:net';
import express from 'express';
import { MCP_ANSWERS_BYTES, MCP_ANSWER_BYTES, mountMcp } from './mcp.js';

const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const OFFERS_BYTES = 300 * 1024;
const PARTS = 16;
const PART_BYTES = 48 * 1024;
const leaseCall = { jsonrpc: '2.0', id: 'lease', method: 'tools/call', params: { name: 'charter_lease', arguments: { leaseId: 'ab'.repeat(16) } } };
const offersCall = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'charter_offers', arguments: {} } });
const waiting = { jsonrpc: '2.0', id: 'waiting', method: 'tools/call', params: { name: 'charter_referral_status', arguments: { address: `0x${'ab'.repeat(20)}` } } };
const batch = (n: number) => Array.from({ length: n }, (_, id) => offersCall(id));

/** /mcp alone, over an offers route whose answer has a known size. */
async function start(opts: { unreadMs?: number; offersBytes?: number } = {}) {
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  // An answer nobody reads: how much of it the system's own buffers take differs, so the socket itself takes none.
  app.use((req, _res, next) => {
    if (req.get('x-unread')) req.socket._write = req.socket._writev = () => undefined;
    next();
  });
  // A call that stays under way.
  app.get('/v1/referrals/:address', () => undefined);
  app.get('/v1/offers', (_req, res) => void res.json(['x'.repeat(opts.offersBytes ?? OFFERS_BYTES)]));
  // A finished job with the most output that is read: a JSON string whose bytes are not UTF-8, so each one grows.
  const output = Buffer.alloc(PARTS * PART_BYTES, 0xff);
  output[0] = output[output.length - 1] = 0x22;
  app.get('/v1/leases/:id', (_req, res) => void res.json({ lease: { state: 'done', outputParts: PARTS } }));
  app.get('/v1/leases/:id/output/:part', (req, res) => {
    const from = Number(req.params.part) * PART_BYTES;
    res.json({ data: output.subarray(from, from + PART_BYTES).toString('base64') });
  });
  mountMcp(app, () => 1_000_000, opts);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const sockets: Socket[] = [];
  return {
    post: async (body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
      const raw = await r.text();
      return { status: r.status, bytes: Buffer.byteLength(raw), body: JSON.parse(raw) };
    },
    /** Posts over a socket of its own, for a test to watch or to leave. */
    open: (body: unknown, unread = false): Socket => {
      const s = connect(port, '127.0.0.1');
      s.on('error', () => undefined);
      const json = JSON.stringify(body);
      s.write(`POST /mcp HTTP/1.1\r\nhost: door\r\n${unread ? 'x-unread: 1\r\n' : ''}${Object.entries(HEADERS).map(([k, v]) => `${k}: ${v}\r\n`).join('')}content-length: ${json.length}\r\n\r\n${json}`);
      sockets.push(s);
      return s;
    },
    close: () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Asks until some request of the post is, or none is, answered with an error. */
async function until(ask: () => Promise<{ body: any }>, error: boolean): Promise<any[]> {
  const end = Date.now() + 10_000;
  for (;;) {
    const errors = (await ask()).body.filter((m: any) => m.error);
    if (errors.length > 0 === error) return errors;
    if (Date.now() > end) assert.fail(`the answer still ${error ? 'has no' : 'has an'} error`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test('an /mcp post with several requests is answered with at most MCP_ANSWER_BYTES of results, and a short error for each request past it', async () => {
  const d = await start();
  try {
    const r = await d.post(batch(20));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((m: any) => m.id).sort((a: number, b: number) => a - b), batch(20).map((m) => m.id), 'every request is answered');
    const over = r.body.filter((m: any) => m.error);
    assert.equal(r.body.length - over.length, Math.floor(MCP_ANSWER_BYTES / OFFERS_BYTES));
    for (const m of over) {
      assert.equal(m.error.code, -32000);
      assert.match(m.error.message, /^answer_too_large/);
    }
    assert.ok(r.bytes < MCP_ANSWER_BYTES + 20 * 300, `${r.bytes} bytes`);
  } finally {
    d.close();
  }
});

test('a post with one request is answered in full, also past MCP_ANSWER_BYTES', async () => {
  const d = await start();
  try {
    for (const body of [leaseCall, [leaseCall]]) {
      const r = await d.post(body);
      assert.equal(r.body.error, undefined);
      assert.ok(r.bytes > MCP_ANSWER_BYTES, `${r.bytes} bytes`);
      assert.equal(JSON.parse(r.body.result.content[0].text).lease.state, 'done');
    }
    const two = await d.post([leaseCall, offersCall(1)]);
    assert.match(two.body.find((m: any) => m.id === 'lease').error.message, /^answer_too_large/);
    assert.ok(two.body.find((m: any) => m.id === 1).result);
  } finally {
    d.close();
  }
});

test('a post with one request counts in MCP_ANSWERS_BYTES', async () => {
  const d = await start();
  try {
    for (let n = 0; n < Math.ceil(MCP_ANSWERS_BYTES / MCP_ANSWER_BYTES); n++) d.open(leaseCall, true);
    const end = Date.now() + 10_000;
    let error: any;
    while (!error && Date.now() < end) {
      error = (await d.post(leaseCall)).body.error;
      if (!error) await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(error?.code, -32000);
    assert.match(error.message, /^busy/);
  } finally {
    d.close();
  }
});

/** An initialize with `n` members of the wrong type, each one issue in the error. */
const wrongInit = (n: number) => ({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '0' }, capabilities: { experimental: Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, 1])) } },
});

test('an /mcp error lists at most 20 issues and says how many it left out', async () => {
  const d = await start();
  try {
    const twenty = (await d.post(wrongInit(20))).body.error.message;
    assert.equal(JSON.parse(twenty).length, 20, 'twenty are all listed');
    const many = await d.post(wrongInit(1000));
    assert.equal(many.body.error.message, `${twenty}\n[cut: 980 more issues]`);
  } finally {
    d.close();
  }
});

test('an /mcp error counts in MCP_ANSWER_BYTES as a result does', async () => {
  const d = await start({ offersBytes: MCP_ANSWER_BYTES - 5_000 });
  try {
    const wrong = Array.from({ length: 99 }, (_, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/call', params: { name: 1 } }));
    const r = await d.post([offersCall(0), ...wrong]);
    assert.equal(r.body.length, 100);
    assert.ok(r.body.some((m: any) => /^answer_too_large/.test(m.error?.message)));
  } finally {
    d.close();
  }
});

test('the answers of all /mcp posts under way are held to MCP_ANSWERS_BYTES, and room comes back when a client leaves', async () => {
  const d = await start();
  try {
    const each = Math.floor(MCP_ANSWER_BYTES / OFFERS_BYTES);
    const held = Array.from({ length: Math.ceil(MCP_ANSWERS_BYTES / (each * OFFERS_BYTES)) + 1 }, () => d.open([...batch(each), waiting]));
    for (const m of await until(() => d.post(batch(each)), true)) {
      assert.equal(m.error.code, -32000);
      assert.match(m.error.message, /^busy/);
    }
    for (const s of held) s.destroy();
    await until(() => d.post(batch(each)), false);
  } finally {
    d.close();
  }
});

test('an /mcp answer that is not read in time is dropped', async () => {
  const d = await start({ unreadMs: 300 });
  try {
    let got = 0;
    const s = d.open(batch(1), true);
    s.on('data', (b) => (got += b.length));
    const left = await Promise.race([new Promise((r) => s.once('close', () => r('closed'))), new Promise((r) => setTimeout(() => r('open'), 5000))]);
    assert.equal(left, 'closed');
    assert.equal(got, 0);
  } finally {
    d.close();
  }
});
