import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { connectProxy } from './s3-stand-in.mjs';

test('the CONNECT proxy tunnels to an IPv6-literal host', async (t) => {
  const echo = createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '::1', r)).catch(() => t.skip('no IPv6 loopback'));
  if (!echo.listening) return;
  const routed = [];
  const proxy = connectProxy({ route: (h) => (routed.push(h), h) });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); echo.close(); });
  const target = echo.address().port;
  const answer = await new Promise((resolve, reject) => {
    const s = connect(proxy.address().port, '127.0.0.1', () => s.write(`CONNECT [::1]:${target} HTTP/1.1\r\nHost: [::1]:${target}\r\n\r\n`));
    let buf = ''; let sent = false;
    const timer = setTimeout(() => { s.destroy(); resolve(buf); }, 3000);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    s.on('data', (c) => { buf += c; if (!sent && buf.includes('\r\n\r\n')) { sent = true; s.write('ping'); } if (buf.includes('ping')) { s.destroy(); done(buf); } });
    s.on('error', reject);
    s.on('close', () => done(buf));
  });
  assert.match(answer, /^HTTP\/1\.1 200/);
  assert.match(answer, /ping/);
  assert.deepEqual(routed, ['::1']);
});
