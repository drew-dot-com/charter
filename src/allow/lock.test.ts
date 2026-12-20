import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCK_FILE, LOCK_STALE_MS, LockHeld, processAlive, takeLock, type LockWho } from './lock.js';

const dir = () => mkdtempSync(join(tmpdir(), 'allow-lock-'));
const T0 = Date.UTC(2026, 10, 24, 12, 0);
const who = (over: Partial<LockWho> = {}): LockWho => ({ pid: 100, host: 'box', now: () => T0, alive: () => true, ...over });

test('a second loop in the same container refuses while the first one lives', () => {
  const d = dir();
  const first = takeLock(d, who({ pid: 100 }));
  assert.equal(first.mine(), true);
  assert.throws(() => takeLock(d, who({ pid: 200, alive: (p) => p === 100 })), (e: unknown) => e instanceof LockHeld && /another biller loop/.test((e as Error).message) && /pid 100/.test((e as Error).message));
  assert.equal(first.mine(), true, 'the refused one changed nothing');
});

test('a loop in another container refuses while the holder beats, and takes over once it stops beating', () => {
  const d = dir();
  const clock = { t: T0 };
  const first = takeLock(d, who({ host: 'container-a', now: () => clock.t }));
  const second = () => takeLock(d, who({ host: 'container-b', pid: 1, now: () => clock.t, alive: () => true }));
  clock.t += LOCK_STALE_MS - 1000;
  assert.throws(second, LockHeld);
  // Beating keeps it held past the stale age.
  assert.equal(first.beat(), true);
  clock.t += LOCK_STALE_MS - 1000;
  assert.throws(second, LockHeld);
  clock.t += 2000;
  const logs: string[] = [];
  const b = takeLock(d, who({ host: 'container-b', pid: 1, now: () => clock.t }), (m) => logs.push(m));
  assert.equal(b.mine(), true);
  assert.match(logs[0]!, /stale/);
  // The old holder learns it lost the lock and stops.
  assert.equal(first.mine(), false);
  assert.equal(first.beat(), false);
});

test('a stale lock is taken over: a gone pid, or our own pid after a restart', () => {
  const d = dir();
  takeLock(d, who({ pid: 100 }));
  const logs: string[] = [];
  const b = takeLock(d, who({ pid: 200, alive: () => false }), (m) => logs.push(m));
  assert.equal(b.mine(), true);
  assert.match(logs[0]!, /pid 100 is gone/);
  // A restarted container: the new process is pid 200 again and the lock still names pid 200.
  const c = takeLock(d, who({ pid: 200, alive: () => true }));
  assert.equal(c.mine(), true);
  assert.equal(b.mine(), false);
});

test('a torn lock is taken over only once it is old', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  writeFileSync(file, '');
  assert.throws(() => takeLock(d, who({ now: () => Date.now() })), LockHeld);
  const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
  utimesSync(file, old, old);
  assert.equal(takeLock(d, who({ now: () => Date.now() })).mine(), true);
});

test('release removes only our own lock', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const a = takeLock(d, who({ pid: 100 }));
  const body = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([body.pid, body.host], [100, 'box']);
  a.release();
  assert.equal(existsSync(file), false);
  const b = takeLock(d, who({ pid: 300 }));
  a.release();
  assert.equal(existsSync(file), true);
  assert.equal(b.mine(), true);
});

test('processAlive rejects non-positive and non-integer pids', () => {
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(-1), false);
  assert.equal(processAlive(-process.pid), false);
  assert.equal(processAlive(Number.NaN), false);
  assert.equal(processAlive(1.5), false);
});

test('a lock file with a non-positive pid is treated as corrupt rather than live', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  writeFileSync(file, JSON.stringify({ pid: 0, host: 'box', nonce: 'n', at: Date.now() }));
  const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
  utimesSync(file, old, old);
  const held = takeLock(d, who({ pid: 100, host: 'box', now: () => Date.now(), alive: processAlive }));
  assert.equal(held.mine(), true);
  held.release();
});

test('a takeover that stalls past a successor refuses and leaves the successor lock untouched', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  // A stale lock from another container that stopped beating.
  writeFileSync(file, JSON.stringify({ pid: 100, host: 'container-a', nonce: 'stale', at: T0 - LOCK_STALE_MS - 1000 }));
  // This loop judges it stale, then stalls (the log hook): a successor takes over meanwhile.
  const successor = JSON.stringify({ pid: 200, host: 'container-b', nonce: 'successor', at: T0 });
  const stall = () => { unlinkSync(file); writeFileSync(file, successor); };
  assert.throws(
    () => takeLock(d, who({ pid: 300, host: 'container-c' }), stall),
    (e: unknown) => e instanceof LockHeld && /pid 200/.test((e as Error).message),
  );
  assert.equal(readFileSync(file, 'utf8'), successor, 'the successor lock was restored byte-identical');
  assert.deepEqual(readdirSync(d), [LOCK_FILE], 'no claim file is left behind');
});

test('losing the create race after claiming a stale lock throws LockHeld naming the winner, not raw EEXIST', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  writeFileSync(file, JSON.stringify({ pid: 100, host: 'container-a', nonce: 'stale', at: T0 - LOCK_STALE_MS - 1000 }));
  // body() stamps each create attempt via now(): on the retry, a winner creates its lock first.
  let stamps = 0;
  const now = () => {
    stamps++;
    if (stamps > 1 && !existsSync(file)) {
      writeFileSync(file, JSON.stringify({ pid: 200, host: 'container-b', nonce: 'winner', at: T0 }));
    }
    return T0;
  };
  assert.throws(
    () => takeLock(d, who({ pid: 300, host: 'container-c', now })),
    (e: unknown) => e instanceof LockHeld && /another biller loop/.test((e as Error).message) && /pid 200/.test((e as Error).message),
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).nonce, 'winner', 'the winner lock is untouched');
});

test('a beat that stalls past a takeover does not overwrite the successor lock', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  // body() stamps the beat via now(): during that stamp, a successor has already taken over.
  let armed = false;
  const successor = JSON.stringify({ pid: 200, host: 'container-b', nonce: 'successor', at: T0 });
  const now = () => {
    if (armed) { armed = false; writeFileSync(file, successor); }
    return T0;
  };
  const first = takeLock(d, who({ pid: 100, host: 'container-a', now }));
  assert.equal(first.beat(), true, 'positive control: an undisturbed beat still lands');
  armed = true;
  assert.equal(first.beat(), false, 'the beat learns the lock is no longer ours');
  assert.equal(readFileSync(file, 'utf8'), successor, 'the successor lock was not overwritten');
  assert.deepEqual(readdirSync(d), [LOCK_FILE], 'the beat tmp file is cleaned up');
});
