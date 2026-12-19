import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLive, leaseTickPrice } from '../lease.js';
import type { Lease, Micro } from '../types.js';

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isTime = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const isCount = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isName = (x: unknown) => typeof x === 'string' && x !== '';
const opt = (x: unknown, ok: (v: unknown) => boolean) => x === undefined || ok(x);
const isEndpoint = (x: unknown) =>
  isObj(x) && isName(x.host) && typeof x.port === 'number' && Number.isSafeInteger(x.port) && x.port >= 1 && x.port <= 65_535 && isName(x.user);

/**
 * The leases `put()` writes, or a throw. A lease read back with a wrong-typed `state` or
 * `paidIntervals` must not be trusted: `isLive` would read a running lease as dead (its home
 * slot freed, its container closed as unpaid), and a duplicate id would silently drop one
 * lease from the map, so the next `put()` rewrites the file without a paid lease in it.
 */
function parseLeases(raw: string, file: string): Map<string, Lease> {
  const bad = (): never => {
    throw new Error(`${file} is not the leases put() writes`);
  };
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    bad();
  }
  if (!Array.isArray(list)) bad();
  const map = new Map<string, Lease>();
  for (const r of list as unknown[]) {
    if (!isObj(r)) bad();
    const rec = r as Record<string, unknown>;
    if (!isName(rec.id) || !isName(rec.offerId)) bad();
    if (!isObj(rec.job) || !isName(rec.job.image) || !isObj(rec.job.args) || !Object.values(rec.job.args).every((v) => typeof v === 'string')) bad();
    if (!['booting', 'awaiting_first_tick', 'running', 'done', 'closed'].includes(rec.state as string)) bad();
    if (!isTime(rec.createdAt) || !isCount(rec.paidIntervals)) bad();
    if (!opt(rec.bootedAt, isTime) || !opt(rec.startedAt, isTime) || !opt(rec.paidThrough, isTime)) bad();
    if (!opt(rec.tickPrice, (x) => typeof x === 'string' && /^\d+$/.test(x))) bad();
    if (!opt(rec.closedReason, (x) => ['boot_failed', 'missed_tick', 'max_intervals', 'host_restart', 'busy', 'home_in_use'].includes(x as string))) bad();
    if (!opt(rec.outputParts, isCount) || !opt(rec.restarts, isCount) || !opt(rec.homeId, isName)) bad();
    const access = rec.access;
    if (
      access !== undefined &&
      access !== null &&
      !(isObj(access) && isEndpoint(access.ssh) && opt(access.onion, isEndpoint) &&
        opt(access.http, (x) => isObj(x) && isName(x.url) && typeof x.port === 'number' && Number.isSafeInteger(x.port) && x.port >= 1 && x.port <= 65_535))
    ) bad();
    const landing = rec.landing;
    if (landing !== undefined && !(isObj(landing) && isName(landing.chain) && isName(landing.tx) && typeof landing.shared === 'boolean')) bad();
    const lease = rec as unknown as Lease;
    if (map.has(lease.id)) bad();
    map.set(lease.id, lease);
  }
  return map;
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
    return parseLeases(raw, this.file);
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
