// The example agent against a fake Charter door: no network, no payment.
//
// charter-mcp runs for real (mcp/src/main.ts over stdio) but its door is an in-memory http server on
// 127.0.0.1 that answers every paid route with 200, so the server never sees a 402 and never signs.
// The model is a script: it emits the three tool calls and reads the answers like a model would.
// The wallet key is a throwaway written to a temporary directory (CONTRIBUTING.md: never a real key).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTracingDisabled, Usage } from '@openai/agents';
import { buildAgent, charterMcp, extendGuardrail, outputText, runAgent, TOOLS } from './rent.mjs';

setTracingDisabled(true); // no trace export: this test talks to nothing but 127.0.0.1

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SSH_PUBKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKw8xLZbExKbNzE1RzZ0PvKqYmF0a2V0ZXN0a2V5a2V5 this-is-a-test-key';
const PAY_TO = `0x${'11'.repeat(20)}`;

/** A Charter door in memory: offers a home, rents it, and extends it, all for free, recording every request. */
function startDoor() {
  const requests = [];
  const leases = new Map();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = new URL(req.url, 'http://door').pathname;
      requests.push({ method: req.method, path, body, headers: req.headers });
      const json = (status, o) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (req.method === 'GET' && path === '/v1/door') return json(200, { payTo: PAY_TO, network: 'eip155:8453' });
      if (req.method === 'GET' && path === '/v1/offers') {
        return json(200, [{ offerId: 'offer-1', tickPrice: '1000', intervalSeconds: 3600, images: ['charter-home'], home: { free: 1 }, record: { funding: 'ok' } }]);
      }
      if (req.method === 'POST' && path === '/v1/rent') {
        const leaseId = randomBytes(16).toString('hex');
        leases.set(leaseId, { leaseId, state: 'running', paidIntervals: 1, paidThrough: Date.now() + 3_600_000, access: { ssh: { host: '203.0.113.7', port: 2222, user: 'tenant' } }, offer: { tickPrice: '1000' } });
        return json(200, { leaseId, paidThrough: leases.get(leaseId).paidThrough });
      }
      const lease = /^\/v1\/leases\/([0-9a-f]{32})$/.exec(path);
      if (req.method === 'GET' && lease) return leases.has(lease[1]) ? json(200, { lease: leases.get(lease[1]), offer: { tickPrice: '1000' }, stopped: false }) : json(404, { error: 'unknown lease' });
      const tick = /^\/v1\/leases\/([0-9a-f]{32})\/ticks$/.exec(path);
      if (req.method === 'POST' && tick) {
        const l = leases.get(tick[1]);
        if (!l) return json(404, { error: 'unknown lease' });
        const { index } = JSON.parse(body || '{}');
        if (index !== l.paidIntervals) return json(409, { error: `expected index ${l.paidIntervals}` });
        l.paidIntervals += 1;
        l.paidThrough += 3_600_000;
        return json(200, { index, paidThrough: l.paidThrough });
      }
      return json(404, { error: 'no such route' });
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}`, requests, leases })));
}

/** A throwaway wallet key and spend book in a temporary directory: the test never touches ~/.charter. */
function throwawayWallet() {
  const dir = mkdtempSync(join(tmpdir(), 'charter-agents-'));
  const keyFile = join(dir, 'test.key');
  writeFileSync(keyFile, `0x${randomBytes(32).toString('hex')}`, { mode: 0o600 });
  return { dir, keyFile, spendFile: join(dir, 'spend.json') };
}

/** A model that follows a script: each step sees the model request (tools, and the items so far) and returns the next output. */
class ScriptedModel {
  constructor(steps) {
    this.steps = steps;
    this.requests = [];
  }
  async getResponse(request) {
    this.requests.push(request);
    const step = this.steps.shift();
    assert.ok(step, 'the scripted model ran out of steps');
    const output = await step(request);
    return { usage: new Usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }), output, responseId: `scripted-${this.requests.length}` };
  }
  async *getStreamedResponse() {
    throw new Error('the scripted model does not stream');
  }
}

const call = (callId, name, args) => ({ type: 'function_call', callId, name, arguments: JSON.stringify(args), status: 'completed' });
const say = (text) => ({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
/** The JSON a charter tool answered for `callId` so far in the conversation. */
const answer = (request, callId) => {
  const item = request.input.find((i) => i.type === 'function_call_result' && i.callId === callId);
  assert.ok(item, `no tool answer for ${callId} yet`);
  return JSON.parse(outputText(item.output));
};

/** Runs the example agent against the fake door with the given script. */
async function rentOnFakeDoor(scripts) {
  const door = await startDoor();
  const wallet = throwawayWallet();
  const model = new ScriptedModel(scripts);
  const agent = buildAgent({
    model,
    sshKey: SSH_PUBKEY,
    mcp: charterMcp({
      command: 'node --import tsx mcp/src/main.ts', // the server in this repo, not the published one
      cwd: ROOT,
      env: { CHARTER_DOOR_URL: door.url, CHARTER_MCP_KEY_FILE: wallet.keyFile, CHARTER_MCP_SPEND_FILE: wallet.spendFile, CHARTER_MCP_NO_NEW_KEY: '1' },
    }),
  });
  try {
    const result = await runAgent(agent, 'Rent me a home, show me how to get in, then extend it one hour.', { maxTurns: 10 });
    return { door, wallet, model, result };
  } finally {
    door.server.close();
    rmSync(wallet.dir, { recursive: true, force: true });
  }
}

test('the agent rents, reads the ssh address, and extends one hour, paying nothing on a free door', async () => {
  const { door, model, result } = await rentOnFakeDoor([
    // Turn 1: the model sees the charter tools and rents a home with the user's key.
    (request) => {
      const names = request.tools.map((t) => t.name ?? t.function?.name).filter(Boolean);
      for (const tool of ['charter_rent_home', 'charter_lease', 'charter_extend']) assert.ok(names.includes(tool), `model sees ${tool}`);
      assert.deepEqual(names.filter((n) => n.startsWith('charter_')).sort(), [...TOOLS].sort(), 'only the allowed charter tools');
      return [call('c1', 'charter_rent_home', { sshKeys: [SSH_PUBKEY] })];
    },
    // Turn 2: rent answered with a lease id; read the lease (free).
    (request) => {
      const rent = answer(request, 'c1');
      assert.match(rent.leaseId, /^[0-9a-f]{32}$/);
      assert.equal(rent.paidUsdc, '0.001', 'one interval at tickPrice 1000 micro-USDC');
      return [call('c2', 'charter_lease', { leaseId: rent.leaseId })];
    },
    // Turn 3: the lease answered with its ssh address; extend one hour (paid).
    (request) => {
      const { lease } = answer(request, 'c2');
      assert.ok(lease.ssh.how.endsWith('ssh -p 2222 tenant@203.0.113.7'), lease.ssh.how);
      assert.equal(lease.state, 'running');
      return [call('c3', 'charter_extend', { leaseId: lease.leaseId, hours: 1 })];
    },
    // Turn 4: the extend answered; tell the user.
    (request) => {
      const ext = answer(request, 'c3');
      return [say(`Rented ${ext.leaseId}: ssh -p 2222 tenant@203.0.113.7, extended by ${ext.hoursPaid} hour.`)];
    },
  ]);

  // The conversation went through the three tools in order.
  const calls = result.newItems.filter((i) => i.type === 'tool_call_item').map((i) => i.rawItem.name);
  assert.deepEqual(calls, ['charter_rent_home', 'charter_lease', 'charter_extend']);
  assert.match(result.finalOutput, /^Rented [0-9a-f]{32}: ssh -p 2222 tenant@203\.0\.113\.7, extended by 1 hour\.$/);

  // The door saw the rent and one tick, and no payment header on any request: nothing was signed.
  const route = (method, pattern) => door.requests.filter((r) => r.method === method && pattern.test(r.path));
  const [rent] = route('POST', /^\/v1\/rent$/);
  assert.ok(rent, 'the home was rented');
  assert.deepEqual(JSON.parse(rent.body).home.sshKeys, [SSH_PUBKEY]);
  const ticks = route('POST', /^\/v1\/leases\/[0-9a-f]{32}\/ticks$/);
  assert.equal(ticks.length, 1, 'exactly one tick was bought');
  assert.deepEqual(JSON.parse(ticks[0].body), { index: 1 }, 'the second interval of the same lease');
  // the lease was read twice: by charter_lease, and by charter_extend itself before it paid.
  assert.equal(route('GET', /^\/v1\/leases\/[0-9a-f]{32}$/).length, 2);
  for (const r of door.requests) {
    for (const h of ['payment-signature', 'x-payment', 'authorization']) assert.equal(r.headers[h], undefined, `${r.method} ${r.path} carried no ${h} header`);
  }
  assert.equal(model.requests.length, 4);
});

test('the agent refuses an extend above its cap before charter-mcp is asked, so nothing is paid', async () => {
  const { door, result } = await rentOnFakeDoor([
    () => [call('c1', 'charter_rent_home', { sshKeys: [SSH_PUBKEY] })],
    (request) => [call('c2', 'charter_extend', { leaseId: answer(request, 'c1').leaseId, hours: 3 })],
    (request) => {
      const refusal = outputText(request.input.find((i) => i.type === 'function_call_result' && i.callId === 'c2').output);
      return [say(String(refusal))];
    },
  ]);

  assert.deepEqual(
    result.newItems.filter((i) => i.type === 'tool_call_item').map((i) => i.rawItem.name),
    ['charter_rent_home', 'charter_extend'],
    'the model did ask for the extend; the guardrail answered it',
  );
  assert.match(result.finalOutput, /^Refused: this agent extends a lease by 1 to 1 hour\(s\) at a time, not 3\. Nothing was paid\./);
  assert.equal(door.requests.filter((r) => r.path.endsWith('/ticks')).length, 0, 'the door was never asked for a tick');
  assert.ok(door.requests.some((r) => r.method === 'POST' && r.path === '/v1/rent'), 'the earlier rent did go through');
});

test('the extend guardrail answers a call whose arguments are not JSON instead of throwing', async () => {
  const { behavior } = await extendGuardrail(1).run({
    toolCall: { name: 'charter_extend', arguments: '{"leaseId":"0123456789abcdef0123456789abcdef","hours":' },
  });
  assert.equal(behavior.type, 'rejectContent');
  assert.equal(
    behavior.message,
    'Refused: this agent extends a lease by 1 to 1 hour(s) at a time, not {"leaseId":"0123456789abcdef0123456789abcdef","hours":. Nothing was paid. Call charter_extend again with a smaller number of hours.',
  );
});

test('with CHARTER_MAX_EXTEND_HOURS=0 the refusal says the agent never extends, instead of asking for fewer hours', async () => {
  const { behavior } = await extendGuardrail(0).run({ toolCall: { name: 'charter_extend', arguments: '{"hours":1}' } });
  assert.equal(behavior.type, 'rejectContent');
  assert.equal(behavior.message, 'Refused: this agent never extends a lease (CHARTER_MAX_EXTEND_HOURS=0). Nothing was paid.');
});

test('a charter_extend call whose arguments are not JSON ends the turn without a throw and without a payment', async () => {
  // @openai/agents-core 0.23.1 answers a call with invalid JSON itself, before any tool input guardrail runs,
  // so this checks the door and the run; the guardrail's own answer to that call is the test above.
  const { door, result } = await rentOnFakeDoor([
    () => [call('c1', 'charter_rent_home', { sshKeys: [SSH_PUBKEY] })],
    (request) => [
      { type: 'function_call', callId: 'c2', name: 'charter_extend', arguments: `{"leaseId":${JSON.stringify(answer(request, 'c1').leaseId)},"hours":`, status: 'completed' },
    ],
    (request) => [say(String(outputText(request.input.find((i) => i.type === 'function_call_result' && i.callId === 'c2').output)))],
  ]);

  assert.equal(typeof result.finalOutput, 'string', 'the run finished with an answer');
  assert.equal(door.requests.filter((r) => r.path.endsWith('/ticks')).length, 0, 'the door was never asked for a tick');
});
