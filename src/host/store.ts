import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function isStaleLock(lockPath: string): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  if (Date.now() - mtimeMs > STALE_LOCK_MS) return true;
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function withFileLock<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (isStaleLock(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch (u) {
          if ((u as NodeJS.ErrnoException).code !== 'ENOENT') throw u;
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockPath}`);
      Atomics.wait(SLEEP_BUF, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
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
