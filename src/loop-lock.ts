// One loop per data dir, for every loop that books money from a state.json: the allowance biller (two
// loops would each book the same pulls to credit and refund pooled money) and the grant fund (two loops
// would each book grants from their own copy, and the later save would overwrite the first loop's bookings,
// so a grant already paid could be paid again). The loop takes loop.lock (created with `wx`) before it
// loads state and holds it until it exits. The operator's commands never take it.
//
// Ownership is never acted on by path alone. Taking over a stale lock, and releasing, first rename the
// file to a name only this process uses and check the body that was actually moved: a loop paused between
// judging a lock stale and removing it must not delete the fresh lock a successor took meanwhile, and a
// paused ex-holder must not delete its successor's lock on release. A moved body that is not the one judged
// is put back (by hard link, so a newer lock is never overwritten) and the takeover is refused. `beat`
// re-checks ownership after writing its replacement and before renaming it over the lock, so a holder that
// stalled past the stale age does not overwrite the loop that took over.
//
// The lock names the process (pid) and the machine or container it runs in (hostname). Inside one container
// a live pid means a loop is running; a pid that is gone, or our own pid (the container restarted and this is
// pid 1 again), is stale. A pid from another container (a `docker compose run` beside the service) cannot be
// checked, so the holder rewrites `at` every 30 s and a lock from elsewhere is stale only when `at` is older
// than 5 minutes.
//
// Residual window, acknowledged: ownership is still ultimately acted on by path. A successor can
// complete its takeover between beat()'s last ownership check and its rename, and claimAside's
// rename leaves a moment with no lock file where a third loop can create its own. Both need a
// paused holder plus another loop starting inside that small window, and the per-cycle mine()
// check bounds the damage; the airtight primitive would be an OS-held lock (flock on an open fd),
// which is out of scope here.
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

export interface LockOpts {
  /** Which loop this is, for the refusal: 'biller' (the default) or 'fund'. */
  name?: string;
  /** The operator commands that take no lock, named in the refusal. */
  commands?: string;
  /** What two loops would do, named in the refusal. */
  harm?: string;
}

/**
 * Takes the data dir's loop lock, taking over a stale one. Throws LockHeld when a live loop holds it.
 * `log` hears about a takeover.
 */
export function takeLock(dir: string, w: LockWho = defaultWho(), log: (msg: string) => void = () => {}, opts: LockOpts = {}): HeldLock {
  const name = opts.name ?? 'biller';
  const commands = opts.commands ?? 'stop, status, resolve-refund';
  const harm = opts.harm ?? 'book the same pulls twice';
  const file = join(dir, LOCK_FILE);
  const nonce = randomBytes(8).toString('hex');
  const body = (): string => JSON.stringify({ pid: w.pid, host: w.host, nonce, at: w.now() } satisfies Body);
  const held = (b: Body | undefined): LockHeld => new LockHeld(
    `another ${name} loop holds ${file} (pid ${b?.pid ?? '?'} on ${b?.host ?? '?'}); two loops would ${harm}, so this one does not run. `
    + `Use the commands (${commands}), which take no lock. If no loop is running, remove ${file}.`,
  );
  // Moves the lock file aside and checks the body actually moved is the one judged. Returns false when
  // what moved was not that body (a successor's fresh lock): it is put back and the caller refuses.
  const claimAside = (judgedNonce: string | undefined): boolean => {
    const aside = `${file}.${nonce}.aside`;
    try {
      renameSync(file, aside);
    } catch {
      return true; // gone meanwhile: the wx create below decides
    }
    const moved = read(aside);
    if ((moved?.nonce ?? undefined) === judgedNonce) {
      try { unlinkSync(aside); } catch { /* already gone */ }
      return true;
    }
    try {
      linkSync(aside, file); // put it back without overwriting a newer lock
    } catch {
      // a newer lock is already in place, so the moved copy is superseded
    }
    try { unlinkSync(aside); } catch { /* already gone */ }
    return false;
  };
  let taken = false;
  for (let i = 0; i < 3 && !taken; i++) {
    try {
      writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
      taken = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const b = read(file);
    const why = staleWhy(file, b, w);
    if (why === undefined) throw held(b);
    log(`taking over a stale loop lock (${why})`);
    if (!claimAside(b?.nonce)) throw held(read(file));
  }
  if (!taken) throw held(read(file));
  const mine = (): boolean => read(file)?.nonce === nonce;
  return {
    mine,
    beat: () => {
      if (!mine()) return false;
      const tmp = `${file}.${nonce}.tmp`;
      writeFileSync(tmp, body(), { mode: 0o600 });
      // Stalled past the stale age while writing: a successor may hold the lock now, and renaming over
      // it would silently take it back. Re-check before the rename, and clean up when it is not ours.
      if (!mine()) {
        try { unlinkSync(tmp); } catch { /* already gone */ }
        return false;
      }
      renameSync(tmp, file);
      return true;
    },
    release: () => {
      // Move aside and check, like a takeover: a paused ex-holder must not delete its successor's lock.
      if (mine()) claimAside(nonce);
    },
  };
}
