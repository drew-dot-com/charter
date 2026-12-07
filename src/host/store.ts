import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 5_000;
const CORRUPT_LOCK_MS = 30_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function tryLinkLock(targetPath: string, payload: string): boolean {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmpPath, payload, { mode: 0o600 });
  try {
    linkSync(tmpPath, targetPath);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}

function releaseOwnedLock(targetPath: string, payload: string): void {
  try {
    if (readFileSync(targetPath, 'utf8') !== payload) return;
    unlinkSync(targetPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

function isLockAbandoned(lockPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  const pidPart = raw.split(':', 1)[0] ?? '';
  const pid = Number(pidPart);
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
      if (code === 'EPERM') return false;
      throw e;
    }
  }
  // Unparseable or empty lock file: only treat as abandoned after a grace period.
  try {
    return Date.now() - statSync(lockPath).mtimeMs > CORRUPT_LOCK_MS;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

function tryRecoverStaleLock(lockPath: string, payload: string): boolean {
  const recoverPath = `${lockPath}.recover`;
  const recoverPayload = `${process.pid}:${randomBytes(8).toString('hex')}\n`;
  if (!tryLinkLock(recoverPath, recoverPayload)) {
    if (isLockAbandoned(recoverPath)) {
      try {
        unlinkSync(recoverPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return false;
  }
  try {
    if (!isLockAbandoned(lockPath)) return false;
    try {
      unlinkSync(lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return tryLinkLock(lockPath, payload);
  } finally {
    releaseOwnedLock(recoverPath, recoverPayload);
  }
}

function withFileLock<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lockPath = `${file}.lock`;
  const payload = `${process.pid}:${randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (tryLinkLock(lockPath, payload)) break;
    if (isLockAbandoned(lockPath) && tryRecoverStaleLock(lockPath, payload)) break;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockPath}`);
    Atomics.wait(SLEEP_BUF, 0, 0, LOCK_RETRY_MS);
  }
  try {
    return fn();
  } finally {
    releaseOwnedLock(lockPath, payload);
  }
}

/**
 * Leases keyed by id. With a file path every read goes back to disk, so the
 * `charter-host land` process and the running host see each other's writes; a
 * write replaces the file whole (temp file, then rename) so a reader never
 * sees half a file. With no path the store is memory only (tests).
 */
export class LeaseStore {
  private mem = new Map<string, Lease>();

  constructor(private readonly file?: string) {}

  private load(): Map<string, Lease> {
    if (!this.file) return this.mem;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw e;
    }
    const list = JSON.parse(raw) as Lease[];
    return new Map(list.map((l) => [l.id, l]));
  }

  get(id: string): Lease | undefined {
    return this.load().get(id);
  }

  all(): Lease[] {
    return [...this.load().values()];
  }

  put(l: Lease): void {
    if (!this.file) {
      this.mem.set(l.id, l);
      return;
    }
    const file = this.file;
    withFileLock(file, () => {
      const map = this.load();
      map.set(l.id, l);
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
        renameSync(tmp, file);
      } catch (e) {
        try {
          unlinkSync(tmp);
        } catch {}
        throw e;
      }
    });
  }
}

/**
 * Fixes the price of every live lease that has none (opened before prices were fixed per lease) at `current`,
 * the price this host runs at now. Run at start, before the first tick is gated, so a host that raises its
 * price after this build keeps those leases at the old one. Deploy this build before raising a price.
 */
export function fixTickPrices(store: LeaseStore, current: Micro): void {
  for (const l of store.all()) if (isLive(l) && l.tickPrice === undefined) store.put({ ...l, tickPrice: current.toString() });
}

/** What a tick on lease `id` costs: its fixed price (`leaseTickPrice`), or `current()` for a lease the store does not hold. */
export function leasePrices(store: LeaseStore, current: () => Micro): (id: string) => Micro {
  return (id) => {
    const l = store.get(id);
    return l ? leaseTickPrice(l, current()) : current();
  };
}
