// One biller loop per data dir. Two loops on one state.json would each book the same pulls to credit and
// refund pooled money, so the loop takes loop.lock (created with `wx`) before its first cycle and holds it
// until it exits. The operator's commands (stop, status, resolve-refund) never take it.
//
// The lock names the process (pid) and the machine or container it runs in (hostname). Inside one container
// a live pid means a loop is running; a pid that is gone, or our own pid (the container restarted and this is
// pid 1 again), is stale. A pid from another container (a `docker compose run` beside the service) cannot be
// checked, so the holder rewrites `at` every 30 s and a lock from elsewhere is stale only when `at` is older
// than 5 minutes.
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

/** The refusal every live-holder path throws, naming the holder on file. */
function held(file: string, b: Body | undefined): LockHeld {
  return new LockHeld(
    `another biller loop holds ${file} (pid ${b?.pid ?? '?'} on ${b?.host ?? '?'}); two loops would book the same pulls twice, so this one does not run. `
    + `Use the commands (stop, status, resolve-refund), which take no lock. If no loop is running, remove ${file}.`,
  );
}

/**
 * Takes the data dir's loop lock, taking over a stale one. Throws LockHeld when a live loop holds it.
 * `log` hears about a takeover.
 *
 * One rule for every mutation of the lock file: never act on a judgement made about a file that may
 * since have been replaced. A stale lock is claimed by renaming it aside and verifying the claimed
 * file is the very one judged stale (same inode, same bytes); a successor's fresh lock claimed by
 * mistake is linked back untouched and the takeover refuses. Losing the create race after a claim
 * likewise refuses with LockHeld naming the winner, never a raw EEXIST.
 */
export function takeLock(dir: string, w: LockWho = defaultWho(), log: (msg: string) => void = () => {}): HeldLock {
  const file = join(dir, LOCK_FILE);
  const nonce = randomBytes(8).toString('hex');
  const body = (): string => JSON.stringify({ pid: w.pid, host: w.host, nonce, at: w.now() } satisfies Body);
  for (let i = 0; ; i++) {
    try {
      writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (i >= 3) throw held(file, read(file));
    }
    let raw: string | undefined;
    let ino: number | undefined;
    try {
      raw = readFileSync(file, 'utf8');
      ino = statSync(file).ino;
    } catch {
      continue; // gone meanwhile: the wx create decides
    }
    const b = read(file);
    const why = staleWhy(file, b, w);
    if (why === undefined) throw held(file, b);
    log(`taking over a stale loop lock (${why})`);
    // Claim the stale file by rename, then verify it is the file judged stale above. A loop that
    // stalled between judging and claiming may find a successor's fresh lock at the path instead:
    // that lock is restored exactly as claimed, never deleted or overwritten.
    const claim = `${file}.${nonce}.stale`;
    try {
      renameSync(file, claim);
    } catch {
      continue; // someone else removed it: the wx create decides
    }
    let claimedRaw: string | undefined;
    let claimedIno: number | undefined;
    try {
      claimedRaw = readFileSync(claim, 'utf8');
      claimedIno = statSync(claim).ino;
    } catch {
      // unreadable claim: treated as not the file judged stale, restored below
    }
    if (claimedRaw === raw && claimedIno === ino) {
      try { unlinkSync(claim); } catch { /* already gone */ }
      continue;
    }
    // Not the stale file: put the successor's lock back without clobbering anything created since.
    try {
      linkSync(claim, file);
    } catch {
      // A third loop created a lock in the gap; it holds the dir now.
      try { unlinkSync(claim); } catch { /* already gone */ }
      throw held(file, read(file));
    }
    try { unlinkSync(claim); } catch { /* already gone */ }
    throw held(file, read(file));
  }
  const mine = (): boolean => read(file)?.nonce === nonce;
  return {
    mine,
    beat: () => {
      if (!mine()) return false;
      const tmp = `${file}.${nonce}.tmp`;
      writeFileSync(tmp, body(), { mode: 0o600 });
      // Re-verify after writing the tmp: a loop that stalled long enough to be judged stale and
      // taken over must not rename its tmp over the successor's lock.
      if (!mine()) {
        try { unlinkSync(tmp); } catch { /* already gone */ }
        return false;
      }
      renameSync(tmp, file);
      return true;
    },
    release: () => {
      if (mine()) { try { unlinkSync(file); } catch { /* gone meanwhile */ } }
    },
  };
}
