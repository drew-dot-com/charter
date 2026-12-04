import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchPinned } from './pinned-fetch.mjs';

/** A local HTTP server that records what it was asked. */
async function serve(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, host: req.headers.host, body: Buffer.concat(chunks).toString() });
      handler(req, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, port: server.address().port, close: () => void server.close() };
}

const LOCAL = [{ address: '127.0.0.1', family: 4 }];

test('connects to the checked address only, keeping the hostname for Host', async () => {
  const s = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello');
  });
  try {
    // nonexistent.invalid does not resolve: success proves no second resolution happens.
    const r = await fetchPinned(`http://nonexistent.invalid:${s.port}/a?b=1`, { addresses: LOCAL });
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), 'hello');
    assert.equal(s.seen.length, 1);
    assert.equal(s.seen[0].host, `nonexistent.invalid:${s.port}`);
    assert.equal(s.seen[0].url, '/a?b=1');
  } finally {
    s.close();
  }
});

test('a rebinding name cannot flip the connection: only the checked address is ever dialed', async () => {
  const good = await serve((_req, res) => res.end('good'));
  const bad = await serve((_req, res) => res.end('bad'));
  try {
    // The guard checked 127.0.0.1:<good port> at check time. A second resolution at
    // connect time would be free to answer the bad server instead; pinning forbids it.
    const r = await fetchPinned(`http://rebind.test:${good.port}/`, { addresses: LOCAL });
    assert.equal(r.body.toString(), 'good');
    assert.equal(good.seen.length, 1);
    assert.equal(bad.seen.length, 0);
  } finally {
    good.close();
    bad.close();
  }
});

test('redirects are returned, not followed', async () => {
  const s = await serve((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
    res.end();
  });
  try {
    const r = await fetchPinned(`http://rebind.test:${s.port}/`, { addresses: LOCAL });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, 'http://169.254.169.254/latest/meta-data');
  } finally {
    s.close();
  }
});

test('method, headers and body pass through', async () => {
  const s = await serve((_req, res) => res.end('ok'));
  try {
    const r = await fetchPinned(`http://rebind.test:${s.port}/submit`, {
      addresses: LOCAL,
      method: 'POST',
      headers: { 'x-test': '1', host: 'evil.example' },
      body: Buffer.from('payload'),
    });
    assert.equal(r.status, 200);
    assert.equal(s.seen[0].method, 'POST');
    assert.equal(s.seen[0].body, 'payload');
    assert.equal(s.seen[0].host, `rebind.test:${s.port}`, 'a caller-supplied Host is dropped');
  } finally {
    s.close();
  }
});

test('a body over the cap is refused', async () => {
  const s = await serve((_req, res) => res.end('x'.repeat(4096)));
  try {
    await assert.rejects(fetchPinned(`http://rebind.test:${s.port}/`, { addresses: LOCAL, maxBytes: 1024 }), /over 1024 bytes/);
  } finally {
    s.close();
  }
});
