import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

/**
 * Leases keyed by id. `charter-host run` is the only process that writes the
 * file, and a put is synchronous, so no two writes overlap. A write replaces
 * the file whole (temp file, then rename) so another reader
 * (`charter-home-watch.sh`) never sees half a file. Leases are never pruned
 * (a paid one's intervals say how long its home's disk is kept), and a refused
 * open is stored too, job and all, so the file only grows: reads keep the last
 * parse and go back to disk only when the file's identity, size or times have
 * changed, which a hand edit or another instance's put does. Re-reading and
 * re-parsing the whole file on every get made the one-second window tick
 * quadratic in the leases ever opened. With no path the store is memory only
 * (tests).
 */
export class LeaseStore {
  private mem = new Map<string, Lease>();
  /** The last parse of the file, and the stat it was parsed from. */
  private kept: { stamp: string; leases: Map<string, Lease> } | undefined;

  constructor(private readonly file?: string) {}

  private load(): Map<string, Lease> {
    if (!this.file) return this.mem;
    let stamp: string;
    try {
      const st = statSync(this.file);
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.kept = undefined;
        return new Map();
      }
      throw e;
    }
    if (this.kept?.stamp === stamp) return this.kept.leases;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.kept = undefined;
        return new Map();
      }
      throw e;
    }
    const list = JSON.parse(raw) as Lease[];
    const leases = new Map(list.map((l) => [l.id, l]));
    // Keyed by the stat taken before the read: a file changed under the read
    // has another stamp next time and is read again.
    this.kept = { stamp, leases };
    return leases;
  }

  get(id: string): Lease | undefined {
    return this.load().get(id);
  }

  all(): Lease[] {
    return [...this.load().values()];
  }

  put(l: Lease): void {
    const map = this.load();
    map.set(l.id, l);
    if (!this.file) return;
    // The map above may be the kept parse, now ahead of the file: drop it, so
    // a write that fails is not read back as if it had landed. The next read
    // parses the file the rename left, once.
    this.kept = undefined;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
    renameSync(tmp, this.file);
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
