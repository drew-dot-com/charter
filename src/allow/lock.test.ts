import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCK_BEAT_MS, LOCK_FILE, LOCK_STALE_MS, LockHeld, processAlive, takeLock, type LockWho } from './lock.js';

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

test('two loops judging the same stale lock: the second claim restores the winner instead of deleting it', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  writeFileSync(file, JSON.stringify({ pid: 100, host: 'box', nonce: 'stale', at: T0 }));
  // Both loops read the stale lock and judge it stale; the winner replaces it before this loop acts.
  // The alive() check is where the winner's takeover lands, after the stale body was read.
  let swapped = false;
  assert.throws(
    () => takeLock(d, who({
      pid: 200,
      alive: (p) => {
        if (!swapped) {
          swapped = true;
          writeFileSync(file, JSON.stringify({ pid: 300, host: 'box', nonce: 'winner', at: T0 }));
        }
        return p === 300;
      },
    })),
    (e: unknown) => e instanceof LockHeld && /pid 300/.test((e as Error).message),
  );
  const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; nonce: string };
  assert.deepEqual([onDisk.pid, onDisk.nonce], [300, 'winner'], "the winner's fresh lock was not deleted");
});

test('a beat after a takeover during the write does not overwrite the successor', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const clock = { t: T0 };
  let successor: string | undefined;
  const first = takeLock(d, who({
    pid: 100,
    now: () => {
      // The successor takes over while beat() is between its mine() check and putting the new body back.
      if (successor !== undefined) writeFileSync(file, successor);
      return clock.t;
    },
  }));
  successor = JSON.stringify({ pid: 300, host: 'box', nonce: 'successor', at: T0 });
  clock.t += 1000;
  assert.equal(first.beat(), false);
  const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; nonce: string; at: number };
  assert.deepEqual([onDisk.pid, onDisk.nonce, onDisk.at], [300, 'successor', T0], "the successor's lock stands");
  assert.equal(first.mine(), false);
});

test('a third loop starting mid-beat is refused: the lock path never disappears', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const clock = { t: T0 };
  let armed = false;
  let refused = false;
  const first = takeLock(d, who({
    pid: 100,
    now: () => {
      // The interloper starts while beat() is between its ownership snapshot and putting the new body
      // back — the gap where claiming by rename used to leave loop.lock absent for its wx create.
      if (armed) {
        armed = false;
        assert.equal(existsSync(file), true, 'the lock path is present throughout the beat');
        try {
          takeLock(d, who({ pid: 200, alive: (p) => p === 100 }));
        } catch (e) {
          refused = e instanceof LockHeld;
        }
      }
      return clock.t;
    },
  }));
  armed = true;
  clock.t += LOCK_BEAT_MS;
  assert.equal(first.beat(), true);
  assert.equal(refused, true, 'the interloper was refused while the first loop still holds');
  assert.equal(first.mine(), true);
});

test('beat rewrites at and keeps the lock ours (positive control)', () => {
  const d = dir();
  const file = join(d, LOCK_FILE);
  const clock = { t: T0 };
  const held = takeLock(d, who({ pid: 100, now: () => clock.t }));
  clock.t += LOCK_BEAT_MS;
  assert.equal(held.beat(), true);
  const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; at: number };
  assert.deepEqual([onDisk.pid, onDisk.at], [100, T0 + LOCK_BEAT_MS]);
  assert.equal(held.mine(), true);
  held.release();
  assert.equal(existsSync(file), false);
});

test('the fund loop takes the same lock under its own name and commands', () => {
  const d = dir();
  const first = takeLock(d, who({ pid: 100 }), () => {}, 'fund', 'stop, stop-all, status');
  assert.equal(first.mine(), true);
  assert.throws(
    () => takeLock(d, who({ pid: 200, alive: (p) => p === 100 }), () => {}, 'fund', 'stop, stop-all, status'),
    (e: unknown) => e instanceof LockHeld && /another fund loop/.test((e as Error).message) && /stop, stop-all, status/.test((e as Error).message),
  );
  assert.equal(first.mine(), true, 'the refused fund loop changed nothing');
  first.release();
  assert.equal(takeLock(d, who({ pid: 200 }), () => {}, 'fund', 'stop, stop-all, status').mine(), true, 'released dir can be taken again');
});
