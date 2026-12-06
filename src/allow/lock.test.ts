import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCK_FILE, LOCK_STALE_MS, LockHeld, processAlive, takeLock, type HeldLock, type LockWho } from './lock.js';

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

test('two loops racing a stale lock: only one takes over, the loser is refused', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  // A stale lock left by a gone pid.
  takeLock(d, who({ pid: 100 }));
  let winner: HeldLock | undefined;
  // B judges the lock stale and starts taking over. Mid-takeover — after B read the stale body but
  // before B removes it — A takes over instead. B must then refuse (and leave A's fresh lock alone),
  // not delete A's lock and take over itself.
  assert.throws(
    () =>
      takeLock(d, who({ pid: 200, alive: (p) => p === 300 }), () => {
        if (winner === undefined) {
          winner = takeLock(d, who({ pid: 300, alive: (p) => p !== 100 }));
        }
      }),
    (e: unknown) => e instanceof LockHeld,
  );
  assert.equal(winner!.mine(), true, 'the winner keeps the lock');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 300);
});

test('beat does not overwrite a successor lock that replaced this one', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const a = takeLock(d, who({ pid: 100 }));
  // A successor took over: this lock went stale and was replaced by another loop.
  const successor = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...successor, pid: 200, nonce: 'successor-nonce', at: T0 }));
  assert.equal(a.beat(), false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).nonce, 'successor-nonce');
  assert.equal(a.mine(), false);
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

test('release does nothing when the lock is no longer ours', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const a = takeLock(d, who({ pid: 100 }));
  // A successor took over: the lock at the path is no longer ours.
  writeFileSync(file, JSON.stringify({ pid: 200, host: 'box', nonce: 'successor-nonce', at: T0 }));
  a.release();
  assert.equal(existsSync(file), true, 'the successor lock must stay');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).nonce, 'successor-nonce');
  assert.deepEqual(readdirSync(d), [LOCK_FILE], 'release must not leave an aside file behind');
});

test('takeLock cleans up crash-left .aside and .beat files, and leaves fresh ones alone', () => {
  const d = dir();
  const staleAside = join(d, `${LOCK_FILE}.deadbeef.aside`);
  const staleBeat = join(d, `${LOCK_FILE}.deadbeef.beat`);
  const freshAside = join(d, `${LOCK_FILE}.livebeef.aside`);
  writeFileSync(staleAside, '{}');
  writeFileSync(staleBeat, '{}');
  writeFileSync(freshAside, '{}');
  const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
  utimesSync(staleAside, old, old);
  utimesSync(staleBeat, old, old);
  const held = takeLock(d, who({ now: () => Date.now() }));
  assert.equal(existsSync(staleAside), false, 'a stale aside file is crash litter');
  assert.equal(existsSync(staleBeat), false, 'a stale beat temp file is crash litter');
  assert.equal(existsSync(freshAside), true, 'a fresh aside may belong to a live attempt in another process');
  assert.equal(held.mine(), true);
  held.release();
});

test('beat writes a complete new body and leaves no temp file behind', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const clock = { t: T0 };
  const a = takeLock(d, who({ now: () => clock.t }));
  clock.t += 60_000;
  assert.equal(a.beat(), true);
  const body = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(body.at, clock.t);
  assert.equal(a.mine(), true);
  assert.deepEqual(readdirSync(d), [LOCK_FILE], 'no .beat temp file left behind');
  a.release();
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
