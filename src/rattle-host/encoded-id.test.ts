// A lease id with one hex digit percent-encoded is a difference between the hosts (drew-dot-com/charter#3171):
// Express decodes the `:id` parameter, so the TypeScript host finds the lease; the Rattle host looks the
// raw segment up in its records and finds nothing. Not listed in rattle/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { keyOf } from './webs.js';
import { World } from './world.js';

const skip = coreRunsHere();

test('a percent-encoded lease id is read by the TypeScript host and not by the Rattle host', { skip, timeout: 60_000 }, async (t) => {
  const got: Record<string, number> = {};
  for (const kind of ['ours', 'theirs'] as const) {
    const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
    await w.start(kind);
    const opened = await w.open(homeJob(keyOf(0)));
    assert.equal(opened.status, 200, `${kind}: ${JSON.stringify(opened.json)}`);
    const id = String(opened.json.leaseId);
    const encoded = `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
    assert.equal((await w.ask('GET', `/v1/leases/${id}`)).status, 200, `${kind}: plain id`);
    got[kind] = (await w.ask('GET', `/v1/leases/${encoded}`)).status;
    await w.kill();
  }
  assert.deepEqual(got, { ours: 404, theirs: 200 });
});
