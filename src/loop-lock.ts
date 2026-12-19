// One money-booking loop per data dir. Two loops on one state.json would each book the same money twice
// (the biller: pulls to credit and pooled refunds; the fund: grants), so a loop takes loop.lock (created
// with `wx`) before it loads state and holds it until it exits. The operator's commands never take it.
//
// The lock names the process (pid) and the machine or container it runs in (hostname). Inside one container
// a live pid means a loop is running; a pid that is gone, or our own pid (the container restarted and this is
// pid 1 again), is stale. A pid from another container (a `docker compose run` beside the service) cannot be
// checked, so the holder rewrites `at` every 30 s and a lock from elsewhere is stale only when `at` is older
// than 5 minutes.
//
// Ownership is never acted on by path alone: checking the file and then unlinking or renaming over that path
// lets a paused ex-holder delete or overwrite a successor's fresh lock, and two loops judging the same stale
// lock can both "take over" it. While a holder is live the lock path is never renamed away either: that gap
// would let any third loop's exclusive create succeed, with no staleness judgement at all. So beat() and
// release() first hard-link the current file to a name only this process uses — the path stays present the
// whole time — verify the linked body is ours, and check the path still links that same inode immediately
// before the atomic rename (beat) or unlink (release). Only stale takeover claims by renaming, because the
// holder there is already judged gone and the exclusive create arbitrates between claimants; a claimed lock
// that turns out to be someone else's goes back with link(), which refuses to clobber a lock created in the
// gap, and the displaced holder sees mine() turn false and stops, which is the safe direction.
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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

function read(file: string): Body | undefined {
  try {
    const b = JSON.parse(readFileSync(file, 'utf8')) as Body;
    if (typeof b === 'object' && b !== null && Number.isSafeInteger(b.pid) && b.pid > 0 && typeof b.host === 'string' && typeof b.nonce === 'string' && typeof b.at === 'number' && Number.isFinite(b.at)) return b;
  } catch {
    // missing, torn or not JSON
  }
  return undefined;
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

const sameBody = (a: Body | undefined, b: Body | undefined): boolean =>
  a === undefined || b === undefined ? a === b : a.pid === b.pid && a.host === b.host && a.nonce === b.nonce && a.at === b.at;

const drop = (file: string): void => {
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
};

/**
 * Atomically takes whatever lock file is at `file` aside, returning where it went, or undefined when there
 * was none. The caller verifies the claimed body before deciding its fate.
 */
function claim(file: string, nonce: string): string | undefined {
  const aside = `${file}.${nonce}.claim`;
  try {
    renameSync(file, aside);
    return aside;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * Hard-links whatever lock file is at `file` to a name only this process uses, returning where it went, or
 * undefined when there was none. Unlike claim(), the lock path itself never disappears, so no third loop can
 * slip an exclusive create into a gap while the holder is live; the link is a snapshot to verify against.
 */
function linkAside(file: string, nonce: string): string | undefined {
  const aside = `${file}.${nonce}.claim`;
  drop(aside); // our nonce name: a leftover snapshot from an earlier beat must not block this one
  try {
    linkSync(file, aside);
    return aside;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Whether two paths currently link the same inode (the same lock file, not a successor's). */
function sameInode(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/** Puts a claimed lock back without clobbering one created in the gap; that holder stopping is the safe side. */
function restore(aside: string, file: string): void {
  try {
    linkSync(aside, file);
  } catch {
    // a newer lock is already there: the displaced holder sees mine() false and stops
  }
  drop(aside);
}

/**
 * Takes the data dir's loop lock, taking over a stale one. Throws LockHeld when a live loop holds it.
 * `log` hears about a takeover. `name` and `commands` name the loop in the refusal (the biller by default;
 * the fund passes its own), so the operator is told which loop holds the dir and what still works.
 */
export function takeLock(
  dir: string,
  w: LockWho = defaultWho(),
  log: (msg: string) => void = () => {},
  name = 'biller',
  commands = 'stop, status, resolve-refund',
): HeldLock {
  const file = join(dir, LOCK_FILE);
  const nonce = randomBytes(8).toString('hex');
  const body = (): string => JSON.stringify({ pid: w.pid, host: w.host, nonce, at: w.now() } satisfies Body);
  const held = (b: Body | undefined): LockHeld => new LockHeld(
    `another ${name} loop holds ${file} (pid ${b?.pid ?? '?'} on ${b?.host ?? '?'}); two loops would book the same money twice, so this one does not run. `
    + `Use the commands (${commands}), which take no lock. If no loop is running, remove ${file}.`,
  );
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const b = read(file);
    const why = staleWhy(file, b, w);
    if (why === undefined || attempt >= 3) throw held(b);
    // Claim before removing: the file judged stale may have been replaced by a successor's fresh lock
    // since it was read, and unlinking by path would delete that one and let both loops run.
    const aside = claim(file, nonce);
    if (aside === undefined) continue; // someone else removed it: the wx create above decides
    const claimed = read(aside);
    // An unreadable lock is judged by age, and the claim keeps its mtime, so re-judging the claimed file
    // is the same test; a readable one must be the very body judged stale.
    if (!sameBody(claimed, b) || staleWhy(aside, claimed, w) === undefined) {
      restore(aside, file);
      continue; // re-read and judge whoever holds it now
    }
    log(`taking over a stale loop lock (${why})`);
    drop(aside);
  }
  const mine = (): boolean => read(file)?.nonce === nonce;
  return {
    mine,
    beat: () => {
      if (!mine()) return false;
      // Snapshot by hard link, never by renaming the path away: loop.lock stays present for the whole
      // beat, so a third loop starting mid-beat still meets the exclusive-create refusal instead of an
      // absent path it can take without any staleness judgement.
      const aside = linkAside(file, nonce);
      if (aside === undefined || read(aside)?.nonce !== nonce) {
        if (aside !== undefined) drop(aside);
        return false;
      }
      const tmp = `${file}.${nonce}.tmp`;
      writeFileSync(tmp, body(), { mode: 0o600 });
      // A takeover during the write above replaced the path: it no longer links the verified inode, and
      // renaming over it would clobber the successor and let both loops run.
      if (read(file)?.nonce !== nonce || !sameInode(file, aside)) {
        drop(tmp);
        drop(aside);
        return false;
      }
      renameSync(tmp, file);
      drop(aside);
      return true;
    },
    release: () => {
      // Same link-then-verify shape: a successor's lock is never claimed aside, so no gap opens for a
      // third loop either; only the verified inode is unlinked.
      const aside = linkAside(file, nonce);
      if (aside === undefined) return;
      if (read(aside)?.nonce === nonce && read(file)?.nonce === nonce && sameInode(file, aside)) drop(file);
      drop(aside);
    },
  };
}
