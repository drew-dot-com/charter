import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCK_FILE, LOCK_STALE_MS, LockHeld, processAlive, takeLock, type LockWho } from './loop-lock.js';

const dir = () => mkdtempSync(join(tmpdir(), 'loop-lock-'));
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

test('a takeover that was paused while a successor took the lock refuses and leaves the fresh lock', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  // A stale lock: pid 999 on this host, gone.
  writeFileSync(file, JSON.stringify({ pid: 999, host: 'box', nonce: 'stale', at: T0 }));
  // The log hook stands in for the pause between judging the lock stale and removing it: in that
  // window a successor takes a fresh lock. Removing by path would delete the successor's lock and
  // both loops would run.
  let swapped = false;
  assert.throws(
    () => takeLock(d, who({ pid: 200, alive: () => false }), () => {
      if (!swapped) { swapped = true; writeFileSync(file, JSON.stringify({ pid: 300, host: 'box', nonce: 'fresh', at: T0 })); }
    }),
    (e: unknown) => e instanceof LockHeld && /pid 300/.test((e as Error).message),
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).nonce, 'fresh', "the successor's lock is intact");
});

test('beat does not overwrite a successor that took over while the beat was being written', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  let swap = false;
  // now() is called while beat() builds its replacement body, after its first ownership check:
  // the successor's lock lands in that window.
  const a = takeLock(d, who({
    now: () => {
      if (swap) { swap = false; writeFileSync(file, JSON.stringify({ pid: 200, host: 'box', nonce: 'successor', at: T0 })); }
      return T0;
    },
  }));
  swap = true;
  assert.equal(a.beat(), false);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).nonce, 'successor', "the successor's lock is intact");
  assert.equal(a.mine(), false);
});

test('the fund loop takes the same lock under its own name, and a second fund loop refuses', () => {
  const d = dir();
  const fund = { name: 'fund', commands: 'stop, stop-all, status', harm: 'pay a grant twice' };
  const first = takeLock(d, who({ pid: 100 }), () => {}, fund);
  assert.equal(first.mine(), true);
  assert.throws(
    () => takeLock(d, who({ pid: 200, alive: (p) => p === 100 }), () => {}, fund),
    (e: unknown) => e instanceof LockHeld && /another fund loop/.test((e as Error).message)
      && /pay a grant twice/.test((e as Error).message) && /stop, stop-all, status/.test((e as Error).message),
  );
  assert.equal(first.mine(), true, 'the refused one changed nothing');
  first.release();
  assert.equal(existsSync(join(d, LOCK_FILE)), false);
});
