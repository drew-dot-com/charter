import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceWeb, WEB_BLOCKS_FILE, WebBlocks, webCommand, type WebLease } from './web-blocks.js';

const A = '0123456789abcdef';
const B = 'fedcba9876543210';
const T0 = 1_800_000_000_000;

test('WebBlocks: a block is kept in the file, seen by another instance, and lifted by unblock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
  const file = join(dir, WEB_BLOCKS_FILE);
  const a = new WebBlocks(file);
  const b = new WebBlocks(file);
  assert.equal(a.blocked(A), false);
  a.set(A, true, T0);
  assert.equal(b.blocked(A), true);
  assert.equal(b.blocked(B), false);
  b.set(A, false, T0 + 1);
  assert.equal(a.blocked(A), false);
  assert.deepEqual(a.all(), [{ homeId: A, blocked: false, at: T0 + 1 }], 'a lifted block is remembered, so a running lease is turned on again');
  assert.deepEqual(readdirSync(dir), [WEB_BLOCKS_FILE], 'no temp file left');
});

test('webCommand: block, list and unblock a home id in the data dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
  const env = { CHARTER_DATA_DIR: dir };
  const out: string[] = [];
  const run = (...args: string[]) => webCommand(args, env, () => T0, (m) => void out.push(m));
  assert.equal(run('block', A), 0);
  assert.equal(new WebBlocks(join(dir, WEB_BLOCKS_FILE)).blocked(A), true);
  assert.equal(run('list'), 0);
  assert.match(out.at(-1)!, new RegExp(A));
  assert.equal(run('unblock', A), 0);
  assert.equal(new WebBlocks(join(dir, WEB_BLOCKS_FILE)).blocked(A), false);
  for (const bad of [[], ['block'], ['block', 'xyz'], ['block', A.toUpperCase() + 'z'], ['drop', A]]) assert.equal(run(...bad), 2, bad.join(' '));
  assert.equal(webCommand(['block', A], {}, () => T0, () => undefined), 2, 'no data dir');
});

/** A fake of the hosts: records every web call, and fails those for the lease ids in `down`. */
function hosts(down = new Set<string>()) {
  const calls: Array<[string, boolean]> = [];
  const web = async (leaseId: string, on: boolean) => {
    if (down.has(leaseId)) throw new Error('host down');
    calls.push([leaseId, on]);
  };
  return { calls, web, down };
}

const lease = (leaseId: string, homeId: string, over: Partial<WebLease> = {}): WebLease => ({ leaseId, homeId, stopped: false, http: true, ...over });

test('enforceWeb: a blocked home\'s running lease is turned off once, and on again once the block is lifted', async () => {
  const blocks = new WebBlocks();
  const h = hosts();
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('l1', A), lease('l2', B)], web: h.web, applied, grantWeb: () => undefined });
  await pass();
  assert.deepEqual(h.calls, [], 'no block: nothing is sent');
  blocks.set(A, true, T0);
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', false]], 'sent once, and only for the blocked home');
  blocks.set(A, false, T0 + 1);
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', false], ['l1', true]]);
});

test('enforceWeb: a lifted block turns a never-told running lease on once, even after a restart', async () => {
  // A lease opened on a blocked home (WEB=0), or a door restarted before its first pass, has never been
  // told anything: `applied` is empty, but the host is off, not on. The first pass must send `on`.
  const blocks = new WebBlocks();
  blocks.set(A, false, T0);
  const h = hosts();
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('l1', A)], web: h.web, applied, grantWeb: () => undefined });
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', true]], 'sent once, not repeated on the next pass');
});

test('enforceWeb: skips a stopped lease and a host with no web names, never turns a grant home on, and retries a failed call', async () => {
  const blocks = new WebBlocks();
  blocks.set(A, true, T0);
  const h = hosts(new Set(['l1']));
  const applied = new Map<string, boolean>();
  const leases = () => [lease('l1', A), lease('l3', A, { stopped: true }), lease('l4', A, { http: false })];
  const pass = (onGrant = false) => enforceWeb({ blocks, leases, web: h.web, applied, grantWeb: () => (onGrant ? 'off' : undefined) });
  await pass();
  assert.deepEqual(h.calls, [], 'the host was down; the others are skipped');
  h.down.clear();
  await pass();
  assert.deepEqual(h.calls, [['l1', false]], 'retried on the next pass');
  blocks.set(A, false, T0 + 1);
  await pass(true);
  assert.deepEqual(h.calls, [['l1', false]], 'a grant home stays off when its block is lifted');
});

test('enforceWeb: a lease its host says is over (409) is done with: not sent again, and not logged as a failure', async () => {
  const blocks = new WebBlocks();
  blocks.set(A, true, T0);
  const calls: string[] = [];
  const logs: string[] = [];
  const web = async (leaseId: string) => {
    calls.push(leaseId);
    if (leaseId === 'dead') throw Object.assign(new Error('host answered 409 not_live'), { status: 409 });
  };
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('dead', A), lease('l1', A)], web, applied, grantWeb: () => undefined, log: (m) => void logs.push(m) });
  await pass();
  await pass();
  assert.deepEqual(calls, ['dead', 'l1'], 'each asked once');
  assert.deepEqual(logs, ['web off for lease l1 (home 0123456789abcdef)'], 'only the live lease is reported');
});

test('enforceWeb: a grant home is off until the grantee pays an hour, then on; a block still wins', async () => {
  const blocks = new WebBlocks();
  const h = hosts(new Set());
  const applied = new Map<string, boolean>();
  let grant: 'on' | 'off' | undefined = 'off';
  const pass = () => enforceWeb({ blocks, leases: () => [lease('g1', A), lease('p1', B)], web: h.web, applied, grantWeb: (id) => (id === A ? grant : undefined) });
  await pass();
  assert.deepEqual(h.calls, [['g1', false]], 'told off once; a home with no grant and no block is left alone');
  await pass();
  assert.deepEqual(h.calls, [['g1', false]], 'not sent again');
  grant = 'on';
  await pass();
  assert.deepEqual(h.calls, [['g1', false], ['g1', true]], 'the grantee paid an hour: on');
  blocks.set(A, true, T0);
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', false], 'a block still takes it down');
});

test('enforceWeb: a lease turned off for a grant is turned back on when the grant ends unpaid', async () => {
  const blocks = new WebBlocks();
  const h = hosts(new Set());
  const applied = new Map<string, boolean>();
  let grant: 'on' | 'off' | undefined = 'off';
  const pass = () => enforceWeb({ blocks, leases: () => [lease('g1', A), lease('p1', B)], web: h.web, applied, grantWeb: (id) => (id === A ? grant : undefined) });
  await pass();
  assert.deepEqual(h.calls, [['g1', false]], 'the live unpaid grant holds it off');
  grant = undefined;
  await pass();
  assert.deepEqual(h.calls, [['g1', false], ['g1', true]], 'the grant ended unpaid: the running lease is ordinary again, not left off');
  await pass();
  assert.equal(h.calls.length, 2, 'not sent again');
});

test('enforceWeb: a lease opened WEB=0 under a grant that ended before the first pass is told on', async () => {
  const blocks = new WebBlocks();
  const h = hosts(new Set());
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({
    blocks,
    leases: () => [lease('g1', A, { openedAt: T0 }), lease('p1', B, { openedAt: T0 })],
    web: h.web,
    applied,
    grantWeb: () => undefined,
    grantEndedAfter: (id, openedAt) => id === A && openedAt <= T0,
  });
  await pass();
  assert.deepEqual(h.calls, [['g1', true]], 'the grant ended before any pass: the WEB=0 lease is told on, the ordinary one left alone');
  await pass();
  assert.equal(h.calls.length, 1, 'not sent again');
});
