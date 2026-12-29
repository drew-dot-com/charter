import { test } from 'node:test';
import assert from 'node:assert/strict';
import { s3Server } from './s3-stand-in.mjs';

test('an unsatisfiable range is 416 InvalidRange, like S3', async (t) => {
  const server = s3Server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/bucket/key`;
  assert.equal((await fetch(base, { method: 'PUT', body: '12345' })).status, 200);
  for (const range of ['bytes=999-', 'bytes=5-', 'bytes=3-1']) {
    const res = await fetch(base, { headers: { range } });
    assert.equal(res.status, 416, range);
    assert.match(await res.text(), /InvalidRange/);
  }
  const ok = await fetch(base, { headers: { range: 'bytes=1-3' } });
  assert.equal(ok.status, 206);
  assert.equal(ok.headers.get('content-range'), 'bytes 1-3/5');
  assert.equal(await ok.text(), '234');
});
