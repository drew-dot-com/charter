import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

/**
 * Leases keyed by id. With a file path every read goes back to disk, so the
 * `charter-host land` process and the running host see each other's writes; a
 * write replaces the file whole (temp file, then rename) so a reader never
 * sees half a file. With no path the store is memory only (tests).
 */
export class LeaseStore {
  private mem = new Map<string, Lease>();
  /** Set once a corrupt file was quarantined: the store never silently starts empty. */
  private corrupt?: string;

  constructor(private readonly file?: string) {}

  private load(): Map<string, Lease> {
    if (!this.file) return this.mem;
    if (this.corrupt) throw new Error(this.corrupt);
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        // A quarantined file with no live file means an earlier boot already refused:
        // never silently start empty across a restart either.
        const stranded = this.strandedQuarantine();
        if (stranded) {
          throw new Error(`lease file ${this.file} is missing but a quarantined copy exists at ${stranded} - restore a good copy there, or delete it, before starting the host`);
        }
        return new Map();
      }
      throw e;
    }
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch (e) {
      throw this.quarantine(`is not JSON (${(e as Error).message})`);
    }
    if (!Array.isArray(list) || !list.every((l) => typeof l === 'object' && l !== null && typeof (l as { id?: unknown }).id === 'string')) {
      throw this.quarantine('does not hold a list of leases with string ids');
    }
    return new Map((list as Lease[]).map((l) => [l.id, l]));
  }

  /**
   * Moves the corrupt file aside and reports it, so the host refuses to start with no lease
   * record instead of crashing on a bare parse error, and never silently forgets live leases.
   * Starting empty would be worse than refusing: a running home's box would keep serving
   * unpaid, and a new lease on its keys could mount the same disk twice.
   */
  private quarantine(detail: string): Error {
    const file = this.file!;
    const aside = `${file}.corrupt-${Date.now()}`;
    let moved = false;
    try {
      renameSync(file, aside);
      moved = true;
    } catch {
      // the file stays where it is; the error below still names it
    }
    this.corrupt = moved
      ? `lease file ${file} is corrupt (${detail}); moved aside to ${aside} - restore a good copy there, or delete it, before starting the host`
      : `lease file ${file} is corrupt (${detail}); it could not be moved aside - restore a good copy or delete it before starting the host`;
    return new Error(this.corrupt);
  }

  /**
   * Finds a quarantined leases file left behind with no live file. A fresh process
   * has no in-memory record of the earlier quarantine, so this is what makes the
   * refusal durable across a restart: with a stranded copy present, boot refuses
   * instead of starting with an empty lease store.
   */
  private strandedQuarantine(): string | undefined {
    const file = this.file!;
    const prefix = `${basename(file)}.corrupt-`;
    let names: string[];
    try {
      names = readdirSync(dirname(file));
    } catch {
      return undefined;
    }
    const hit = names.filter((n) => n.startsWith(prefix)).sort().at(0);
    return hit ? join(dirname(file), hit) : undefined;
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
