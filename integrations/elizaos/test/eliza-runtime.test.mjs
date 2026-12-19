/**
 * The plugin inside a real elizaOS runtime (@elizaos/core's AgentRuntime with an in-memory
 * PGlite database from @elizaos/plugin-sql): the runtime registers the plugin, starts the Charter
 * service at initialization, reads the caps from the character's settings, lists the three actions,
 * and runs one the way it does once the planner has picked it, against the fake door through the
 * real charter-mcp.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { AgentRuntime } from '@elizaos/core';
import sqlPlugin from '@elizaos/plugin-sql';
import charterPlugin, { EXTEND_HOME, READ_OFFERS, RENT_HOME } from '../dist/index.js';
import { LEASE_ID, startFakeDoor } from './fake-door.mjs';
import { charterMcpCommand, KEY, repoRoot } from './harness.mjs';

const command = charterMcpCommand();
const skip = command ? false : `charter-mcp is not built: ${repoRoot}/mcp/dist/main.js (npm run build in mcp/)`;
before(() => assert.ok(command, skip));

async function runtimeWith(settings) {
  const dir = mkdtempSync(join(tmpdir(), 'charter-elizaos-runtime-'));
  const runtime = new AgentRuntime({
    character: { name: 'CharterTester', bio: 'Tests the Charter plugin.', settings: { PGLITE_DATA_DIR: join(dir, 'db'), ...settings } },
    plugins: [sqlPlugin, charterPlugin],
    logLevel: 'error',
  });
  await runtime.initialize();
  return runtime;
}

test('a real elizaOS runtime loads the plugin, starts its service and runs its three actions', { skip }, async (t) => {
  const door = await startFakeDoor();
  const scratch = mkdtempSync(join(tmpdir(), 'charter-elizaos-runtime-mcp-'));
  const runtime = await runtimeWith({
    CHARTER_MCP_COMMAND: command.join(' '),
    CHARTER_DOOR_URL: door.url,
    CHARTER_MCP_KEY_FILE: join(scratch, 'mcp.key'),
    CHARTER_MCP_SPEND_FILE: join(scratch, 'spend.json'),
    CHARTER_MAX_USDC_PER_ACTION: '0.02',
    CHARTER_MAX_USDC_PER_DAY: '0.02',
  });
  t.after(async () => {
    await runtime.stop();
    await door.close();
  });

  const service = runtime.getService('charter');
  assert.equal(typeof service?.caps, 'function');
  assert.equal(service.caps().perDayUsdc, '0.02', 'the day cap comes from the character\'s settings');

  /** The actions as the runtime registered them (2.x keeps `runtime.actions` as an array). */
  const registered = (name) => {
    const action = runtime.actions.find((a) => a.name === name);
    assert.ok(action, `action ${name} is registered`);
    return action;
  };
  for (const name of [READ_OFFERS, RENT_HOME, EXTEND_HOME]) registered(name);
  assert.deepEqual(
    registered(RENT_HOME).parameters.map((p) => p.name),
    ['sshPublicKeys', 'image', 'waitSeconds'],
  );

  const offers = await registered(READ_OFFERS).handler(runtime, {}, undefined, { parameters: {} });
  assert.equal(offers.success, true, offers.error);
  assert.match(offers.text, /0\.012 USDC per 3600 s/);

  const rent = await registered(RENT_HOME).handler(runtime, {}, undefined, { parameters: { sshPublicKeys: [KEY] } });
  assert.equal(rent.success, true, rent.error);
  assert.equal(rent.data.leaseId, LEASE_ID);

  const second = await registered(EXTEND_HOME).handler(runtime, {}, undefined, { parameters: { leaseId: LEASE_ID } });
  assert.equal(second.success, false, 'the day cap of 0.02 holds after one 0.012 hour');
  assert.match(second.error, /the day's cap: 0\.012 of 0\.02 USDC spent today/);
  assert.equal(door.paidIntervals, 1);
});
