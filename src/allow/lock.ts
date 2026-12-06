// One biller loop per data dir. Two loops on one state.json would each book the same pulls to credit and
// refund pooled money, so the loop takes loop.lock (created with `wx`) before its first cycle and holds it
// until it exits. The operator's commands (stop, status, resolve-refund) never take it.
//
// The lock names the process (pid) and the machine or container it runs in (hostname). Inside one container
// a live pid means a loop is running; a pid that is gone, or our own pid (the container restarted and this is
// pid 1 again), is stale. A pid from another container (a `docker compose run` beside the service) cannot be
// checked, so the holder rewrites `at` every 30 s and a lock from elsewhere is stale only when `at` is older
// than 5 minutes.
//
// No step here acts on the lock by path after reading it: taking over a stale lock moves the file aside
// and verifies it is still the stale body that was read before removing it, and beating writes the new
// body to a temp file and renames it over the path after verifying the lock is still ours, so a crash
// mid-beat leaves either the old or the new body at the path, never a torn one, and a successor's fresh
// lock is never deleted or overwritten. A moved-aside file whose body changed hands is put back with a
// hard link, which fails instead of overwriting when a fresh lock already holds the path. Temp and
// aside files a crash leaves behind are inert (never the lock path) and are removed by the next takeLock
// once older than LOCK_STALE_MS.
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, linkSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const LOCK_FILE = 'loop.lock';
export const LOCK_BEAT_MS = 30_000;
export const LOCK_STALE_MS = 5 * 60_000;

export interface LockWho {
  pid: number;
  host: string;
  now(): number;
  /** Whether a process with this pid is running here. */
  alive(pid: number): boolean;
}

export interface HeldLock {
  /** True while the lock file is still this process's. */
  mine(): boolean;
  /** Rewrites `at`, so a loop in another container sees this one is alive. False when the lock is no longer ours. */
  beat(): boolean;
  /** Removes the lock file if it is still ours. */
  release(): void;
}

/** Another loop holds the data dir. */
export class LockHeld extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'LockHeld';
  }
}

interface Body { pid: number; host: string; nonce: string; at: number }

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function defaultWho(): LockWho {
  return { pid: process.pid, host: hostname(), now: Date.now, alive: processAlive };
}

function read(file: string | number): Body | undefined {
  try {
    const b = JSON.parse(readFileSync(file, 'utf8')) as Body;
    if (typeof b === 'object' && b !== null && Number.isSafeInteger(b.pid) && b.pid > 0 && typeof b.host === 'string' && typeof b.nonce === 'string' && typeof b.at === 'number' && Number.isFinite(b.at)) return b;
  } catch {
    // missing, torn or not JSON
  }
  return undefined;
}

/** True when two lock bodies name the same holder at the same beat. */
function sameBody(a: Body | undefined, b: Body | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Moves the lock file aside under a name only this attempt uses, and returns that path. Undefined when
 * the file is already gone: someone else moved or removed it, so the caller retries instead of acting
 * on a body it read earlier. An aside file left behind by a crash is inert: it is never the lock path.
 */
function moveAside(file: string, nonce: string): string | undefined {
  const aside = `${file}.${nonce}.aside`;
  try {
    renameSync(file, aside);
  } catch {
    return undefined;
  }
  return aside;
}

/**
 * Puts a moved-aside lock body back, without ever overwriting a fresh lock that appeared at the path
 * meanwhile: the hard link fails instead. When the path is already taken, the aside copy is a duplicate
 * of a body no live holder can still claim (mine() reads the path), so it is removed.
 */
function restore(aside: string, file: string): void {
  try {
    linkSync(aside, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      unlinkSync(aside);
      return;
    }
    throw e;
  }
  unlinkSync(aside);
}

/** Why the lock on file is stale (takeable), or undefined when a live loop holds it. */
function staleWhy(file: string, b: Body | undefined, w: LockWho): string | undefined {
  if (!b) {
    // Torn (a crash between create and write) or not ours to read: judged by its age.
    let age = Infinity;
    try {
      age = w.now() - statSync(file).mtimeMs;
    } catch {
      // gone meanwhile
    }
    return age > LOCK_STALE_MS ? 'unreadable and old' : undefined;
  }
  if (b.host === w.host) {
    if (b.pid === w.pid) return 'left by an earlier run with this pid';
    return w.alive(b.pid) ? undefined : `pid ${b.pid} is gone`;
  }
  return w.now() - b.at > LOCK_STALE_MS ? `its holder on ${b.host} has not beaten for over ${LOCK_STALE_MS / 60_000} minutes` : undefined;
}

/**
 * Removes temp and aside files a crashed take/beat/release left behind. Only files older than
 * LOCK_STALE_MS are removed: a takeover or beat takes milliseconds, so a younger file may belong to
 * a live attempt in another process, and deleting it mid-takeover would break that attempt.
 */
function cleanStaleLeftovers(dir: string, w: LockWho): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(`${LOCK_FILE}.`) || (!name.endsWith('.aside') && !name.endsWith('.beat'))) continue;
    const path = join(dir, name);
    try {
      if (w.now() - statSync(path).mtimeMs > LOCK_STALE_MS) unlinkSync(path);
    } catch {
      // Gone meanwhile, or not ours to remove: leave it for the next attempt.
    }
  }
}

/**
 * Takes the data dir's loop lock, taking over a stale one. Throws LockHeld when a live loop holds it.
 * `log` hears about a takeover.
 */
export function takeLock(dir: string, w: LockWho = defaultWho(), log: (msg: string) => void = () => {}): HeldLock {
  const file = join(dir, LOCK_FILE);
  const nonce = randomBytes(8).toString('hex');
  cleanStaleLeftovers(dir, w);
  const body = (): string => JSON.stringify({ pid: w.pid, host: w.host, nonce, at: w.now() } satisfies Body);
  let held = false;
  for (let attempt = 0; attempt < 2 && !held; attempt++) {
    try {
      writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
      held = true;
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const b = read(file);
    const why = staleWhy(file, b, w);
    if (why === undefined) {
      throw new LockHeld(
        `another biller loop holds ${file} (pid ${b?.pid ?? '?'} on ${b?.host ?? '?'}); two loops would book the same pulls twice, so this one does not run. `
        + `Use the commands (stop, status, resolve-refund), which take no lock. If no loop is running, remove ${file}.`,
      );
    }
    log(`taking over a stale loop lock (${why})`);
    // The file may have changed hands between the read above and this removal: move it aside first and
    // check it is still the stale body that was read, so a fresh lock created meanwhile is never deleted.
    // A body that changed is put back and the loop retries from the read.
    const aside = moveAside(file, nonce);
    if (aside === undefined) continue;
    if (!sameBody(read(aside), b)) {
      restore(aside, file);
      continue;
    }
    unlinkSync(aside);
  }
  if (!held) {
    throw new LockHeld(
      `another biller loop took ${file} while this one was taking over a stale lock; two loops would book the same pulls twice, so this one does not run. `
      + `Use the commands (stop, status, resolve-refund), which take no lock. If no loop is running, remove ${file}.`,
    );
  }
  const mine = (): boolean => read(file)?.nonce === nonce;
  return {
    mine,
    beat: () => {
      // Write the new body to a temp file first, then rename it over the lock path: a crash mid-beat
      // leaves either the old or the new body at the path, never a torn one. Verify the lock is still
      // ours (same inode and nonce, read through a held fd) just before the rename, so a successor's
      // fresh lock is never overwritten. The check-to-rename window is only a rename away and a
      // takeover needs the lock to look stale (no beat for 5 minutes), so a successor cannot appear
      // there unless this process was paused for longer than the stale age mid-beat.
      const tmp = `${file}.${nonce}.beat`;
      try {
        writeFileSync(tmp, body(), { mode: 0o600 });
      } catch {
        return false;
      }
      let fd: number;
      try {
        fd = openSync(file, 'r+');
      } catch {
        try { unlinkSync(tmp); } catch { /* crash-left: cleaned by the next takeLock */ }
        return false;
      }
      try {
        const atPath = statSync(file);
        const heldFile = fstatSync(fd);
        if (heldFile.dev !== atPath.dev || heldFile.ino !== atPath.ino) return false;
        if (read(fd)?.nonce !== nonce) return false;
        renameSync(tmp, file);
        return true;
      } catch {
        return false;
      } finally {
        closeSync(fd);
        try { unlinkSync(tmp); } catch { /* already renamed, or crash-left: cleaned by the next takeLock */ }
      }
    },
    release: () => {
      // Do not touch the file at all when it is no longer ours: moving a successor's lock aside
      // briefly removes the path, and a third loop could create a fresh lock there in the meantime,
      // stranding the successor. The move-aside-and-verify below stays as defence in depth for the
      // check-to-move window.
      if (!mine()) return;
      const aside = moveAside(file, nonce);
      if (aside === undefined) return;
      if (read(aside)?.nonce !== nonce) {
        restore(aside, file);
        return;
      }
      unlinkSync(aside);
    },
  };
}
