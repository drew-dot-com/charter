// The world of a host under test (world.ts): what it takes for a host that has started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { coreRunsHere } from '../door/test-core.js';
import { KINDS, World } from './world.js';

test('a host whose port another program has is not taken for one that started, though that one answers', { skip: coreRunsHere(), timeout: 120_000 }, async (t) => {
  const w = await World.make(t);
  const other = createServer((_req, res) => res.end('{}')).listen(w.port, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => { other.closeAllConnections(); other.close(); });
  for (const kind of KINDS) {
    await assert.rejects(w.start(kind), /another program has the port/, kind);
    await w.kill();
  }
  other.closeAllConnections();
  other.close();
  await once(other, 'close');
  for (const kind of KINDS) {
    await w.start(kind);
    await w.kill();
  }
});
