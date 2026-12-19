import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceWeb, WEB_BLOCKS_FILE, WebBlocks, webCommand, type WebLease, type WebState } from './web-blocks.js';
import { CorruptStateFile } from './state-file.js';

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
  const calls: Array<[string, WebState]> = [];
  const web = async (leaseId: string, on: WebState) => {
    if (down.has(leaseId)) throw new Error('host down');
    calls.push([leaseId, on]);
  };
  return { calls, web, down };
}

const lease = (leaseId: string, homeId: string, over: Partial<WebLease> = {}): WebLease => ({ leaseId, homeId, stopped: false, http: true, ...over });

test('enforceWeb: a blocked home\'s running lease is turned off once, and on again once the block is lifted', async () => {
  const blocks = new WebBlocks();
  const h = hosts();
  const applied = new Map<string, WebState>();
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
  const applied = new Map<string, WebState>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('l1', A)], web: h.web, applied, grantWeb: () => undefined });
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', true]], 'sent once, not repeated on the next pass');
});

test('enforceWeb: skips a stopped lease and a host with no web names, never turns a grant home on, and retries a failed call', async () => {
  const blocks = new WebBlocks();
  blocks.set(A, true, T0);
  const h = hosts(new Set(['l1']));
  const applied = new Map<string, WebState>();
  const leases = () => [lease('l1', A), lease('l3', A, { stopped: true }), lease('l4', A, { http: false })];
  const pass = (onGrant = false) => enforceWeb({ blocks, leases, web: h.web, applied, grantWeb: () => (onGrant ? 'static' : undefined) });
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
  const applied = new Map<string, WebState>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('dead', A), lease('l1', A)], web, applied, grantWeb: () => undefined, log: (m) => void logs.push(m) });
  await pass();
  await pass();
  assert.deepEqual(calls, ['dead', 'l1'], 'each asked once');
  assert.deepEqual(logs, ['web off for lease l1 (home 0123456789abcdef)'], 'only the live lease is reported');
});

test('enforceWeb: a grant home is static until the grantee pays an hour, then full; a block wins over both', async () => {
  const blocks = new WebBlocks();
  const h = hosts(new Set());
  const applied = new Map<string, WebState>();
  let grant: 'on' | 'static' | undefined = 'static';
  const pass = () => enforceWeb({ blocks, leases: () => [lease('g1', A, { staticWeb: true }), lease('p1', B, { staticWeb: true })], web: h.web, applied, grantWeb: (id) => (id === A ? grant : undefined) });
  await pass();
  assert.deepEqual(h.calls, [['g1', 'static']], 'told once; a home with no grant and no block is left alone');
  await pass();
  assert.equal(h.calls.length, 1, 'not sent again');
  blocks.set(A, true, T0);
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', false], 'a block takes a static address down');
  blocks.set(A, false, T0);
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', 'static'], 'lifted: static again, not full');
  grant = 'on';
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', true], 'the grantee paid an hour: full web');
  blocks.set(A, true, T0);
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', false], 'a block still takes it down');
});

test('enforceWeb: on a host that cannot serve static files a grant home stays off, and turns static once the host can', async () => {
  const h = hosts(new Set());
  const applied = new Map<string, WebState>();
  let staticWeb = false;
  const pass = () => enforceWeb({ blocks: new WebBlocks(), leases: () => [lease('g1', A, { staticWeb })], web: h.web, applied, grantWeb: () => 'static' });
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['g1', false]], 'never full web for want of static');
  staticWeb = true;
  await pass();
  assert.deepEqual(h.calls.at(-1), ['g1', 'static']);
});

test('a corrupt web-blocks.json refuses with the file named, never starts with no blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
  const file = join(dir, WEB_BLOCKS_FILE);
  writeFileSync(file, '{torn write');
  const blocks = new WebBlocks(file);
  const named = (e: unknown) => e instanceof CorruptStateFile && /web-blocks\.json is corrupt/.test(e.message);
  assert.throws(() => blocks.blocked(A), named, 'not a raw SyntaxError, and not silently unblocked');
  assert.throws(() => blocks.all(), named);
  assert.throws(() => blocks.set(A, true, T0), named, 'a write cannot pave over the corrupt file either');
  assert.equal(readFileSync(file, 'utf8'), '{torn write', 'left in place, so a restart re-detects it');
  const copies = readdirSync(dir).filter((n) => n.startsWith(`${WEB_BLOCKS_FILE}.corrupt-`));
  assert.equal(copies.length, 1, 'one copy aside, not one per reader');
  assert.equal(readFileSync(join(dir, copies[0]!), 'utf8'), '{torn write');
  // The operator command refuses cleanly instead of crashing.
  const out: string[] = [];
  assert.equal(webCommand(['list'], { CHARTER_DATA_DIR: dir }, () => T0, (m) => void out.push(m)), 1);
  assert.match(out.at(-1)!, /web-blocks\.json is corrupt/);
  assert.equal(webCommand(['block', A], { CHARTER_DATA_DIR: dir }, () => T0, (m) => void out.push(m)), 1);
});

test('a web-blocks.json with a malformed block refuses instead of reading it as no block', () => {
  for (const body of ['{"homeId":"x"}', '[{"homeId":"' + A + '"}]', '[{"homeId":"' + A + '","blocked":"yes","at":1}]', '[null]']) {
    const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
    const file = join(dir, WEB_BLOCKS_FILE);
    writeFileSync(file, body);
    assert.throws(() => new WebBlocks(file).blocked(A), CorruptStateFile, body);
  }
});
