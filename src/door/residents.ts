import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DoorLease } from './ledger.js';
import { safeFetch } from './safe-fetch.js';
import { MAX_INTERVAL_SECONDS } from '../offer.js';

export const RESIDENTS_FILE = 'residents.json';
export const RESIDENT_CATEGORIES = ['inference', 'data', 'search', 'compute', 'agent', 'other'] as const;
export type ResidentCategory = (typeof RESIDENT_CATEGORIES)[number];

/** Where a resident serves its card, on its own web name. */
export const CARD_PATH = '/.well-known/charter-card.json';
/** The door reads at most this much of a card. */
export const CARD_MAX_BYTES = 16_384;
/** A listing whose card has failed for this long is taken down. */
export const CARD_GRACE_MS = 24 * 3_600_000;
/** Paid hours a home needs before it can be listed. */
export const MIN_PAID_HOURS = 24;

/** Slack on top of two intervals before a lease counts as no longer live. */
const LIVE_SLACK_MS = 10 * 60_000;

export interface ResidentListing {
  homeId: string;
  leaseId: string;
  /** The home's web address, built by the door. */
  web: string;
  category: ResidentCategory;
  /** Lower case. */
  wallet: string;
  /** Epoch ms. */
  listedAt: number;
  /** Whole hours the door has seen paid from `wallet` since listing: `selfPaidSeconds` floored. */
  selfPaidHours: number;
  /**
   * Seconds the door has seen paid from `wallet` since listing, the exact count `selfPaidHours` floors, so
   * sub-hour ticks still add up. Absent on a listing written before it: its stored hours are the base.
   */
  selfPaidSeconds?: number;
  /** Epoch ms of the last time the card answered. */
  cardSeenAt?: number;
  /** Epoch ms of the first failed check in the current run of failures. */
  cardFailingSince?: number;
}

/**
 * Paid seconds `ticks` ticks of `intervalSeconds` buy. A tick is an hour only at a 3600 second interval, so
 * every paid-hours count in this file goes through here instead of counting ticks as hours. The guard mirrors
 * the offer parser (`isIntervalSeconds` in offer.ts): integer ticks and an integer interval within
 * MAX_INTERVAL_SECONDS, so a poisoned stored snapshot (huge or fractional interval, fractional ticks) that
 * bypassed that parse buys nothing, never NaN or inflated hours.
 */
function paidTickSeconds(ticks: number, intervalSeconds: number): number {
  if (!Number.isSafeInteger(ticks) || ticks <= 0) return 0;
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0 || intervalSeconds > MAX_INTERVAL_SECONDS) return 0;
  return ticks * intervalSeconds;
}

/** Whole paid hours in `seconds`: partial hours add up first, then floor. */
function wholePaidHours(seconds: number): number {
  return Math.floor(seconds / 3600);
}

/**
 * The listed homes, by home id. A file in the door's data dir, read on every use and written whole (temp
 * file, then rename), so another process sees the current state. With no path it is memory only (tests).
 */
export class ResidentStore {
  private mem = new Map<string, ResidentListing>();

  constructor(private readonly file?: string) {}

  private load(): Map<string, ResidentListing> {
    if (!this.file) return this.mem;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw e;
    }
    return new Map((JSON.parse(raw) as ResidentListing[]).map((l) => [l.homeId, l]));
  }

  private save(map: Map<string, ResidentListing>): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  all(): ResidentListing[] {
    return [...this.load().values()];
  }

  get(homeId: string): ResidentListing | undefined {
    return this.load().get(homeId);
  }

  byLease(leaseId: string): ResidentListing | undefined {
    return this.all().find((l) => l.leaseId === leaseId);
  }

  put(l: ResidentListing): void {
    const map = this.load();
    map.set(l.homeId, { ...l, wallet: l.wallet.toLowerCase() });
    this.save(map);
  }

  remove(homeId: string): boolean {
    const map = this.load();
    if (!map.delete(homeId)) return false;
    this.save(map);
    return true;
  }

  /**
   * One paid tick on a lease counts toward the listing only when the payer is the listed wallet. The tick
   * buys `intervalSeconds`, not an hour: the seconds accumulate and `selfPaidHours` is their floor. The
   * default is the hourly lease every caller without an interval at hand has always counted.
   */
  countTick(leaseId: string, payer: string | undefined, intervalSeconds = 3600): void {
    if (payer === undefined) return;
    const seconds = paidTickSeconds(1, intervalSeconds);
    if (seconds === 0) return;
    const map = this.load();
    const l = [...map.values()].find((x) => x.leaseId === leaseId);
    if (!l || l.wallet !== payer.toLowerCase()) return;
    // Take the larger of the two stored counters: a partial write or downgrade can leave them
    // disagreeing (hours 5, seconds 0), and picking seconds alone would silently lose paid hours.
    const storedSeconds =
      l.selfPaidSeconds !== undefined && Number.isFinite(l.selfPaidSeconds) && l.selfPaidSeconds >= 0 ? l.selfPaidSeconds : 0;
    const storedHoursSeconds = Number.isFinite(l.selfPaidHours) && l.selfPaidHours > 0 ? l.selfPaidHours * 3600 : 0;
    const base = Math.max(storedSeconds, storedHoursSeconds);
    l.selfPaidSeconds = base + seconds;
    l.selfPaidHours = wholePaidHours(l.selfPaidSeconds);
    this.save(map);
  }

  cardOk(homeId: string, at: number): void {
    const map = this.load();
    const l = map.get(homeId);
    if (!l) return;
    l.cardSeenAt = at;
    delete l.cardFailingSince;
    this.save(map);
  }

  cardFailed(homeId: string, at: number): void {
    const map = this.load();
    const l = map.get(homeId);
    if (!l || l.cardFailingSince !== undefined) return;
    l.cardFailingSince = at;
    this.save(map);
  }
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function text(v: unknown, max: number, min = 0): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}

/**
 * The card's `payTo`, in lower case, when the whole card is inside the limits; otherwise undefined. The
 * door keeps nothing else of the card. Fields it does not know are ignored.
 */
export function parseCard(raw: string): { payTo: string } | undefined {
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return undefined;
  const card = c as Record<string, unknown>;
  if (!text(card.name, 40, 1) || !text(card.about, 280)) return undefined;
  if (typeof card.payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(card.payTo)) return undefined;
  const services = card.services;
  if (!Array.isArray(services) || services.length < 1 || services.length > 8) return undefined;
  for (const s of services as unknown[]) {
    if (typeof s !== 'object' || s === null) return undefined;
    const { name, method, path, priceMicro } = s as Record<string, unknown>;
    if (!text(name, 60)) return undefined;
    if (typeof method !== 'string' || !METHODS.has(method)) return undefined;
    // On the home: one leading slash, so "//host/x" and "https://..." are out.
    if (!text(path, 200) || !path.startsWith('/') || path.startsWith('//')) return undefined;
    if (typeof priceMicro !== 'number' || !Number.isSafeInteger(priceMicro) || priceMicro < 0) return undefined;
  }
  return { payTo: card.payTo.toLowerCase() };
}

/** Earliest start and paid hours over every lease of one home: each lease's ticks at its own interval. */
export function homeFacts(leases: DoorLease[], homeId: string): { residentSince: number; paidHours: number } {
  let residentSince = 0;
  let paidSeconds = 0;
  for (const l of leases) {
    if (l.homeId !== homeId) continue;
    if (residentSince === 0 || l.createdAt < residentSince) residentSince = l.createdAt;
    paidSeconds += paidTickSeconds(l.ticksPaidByRenter, l.offer ? l.offer.intervalSeconds : Number.NaN);
  }
  return { residentSince, paidHours: wholePaidHours(paidSeconds) };
}

/**
 * Not stopped, and either ticked within two of its own intervals plus ten minutes, or still inside the time
 * its accepted ticks paid for (from its start, one interval per tick) plus one interval and ten minutes. The
 * second rule keeps a lease that paid several intervals ahead listed until that paid time runs out.
 */
export function leaseLive(l: DoorLease, now: number): boolean {
  if (l.stopped) return false;
  const interval = l.offer.intervalSeconds * 1000;
  if (l.lastTickAt !== undefined && now - l.lastTickAt <= 2 * interval + LIVE_SLACK_MS) return true;
  return l.ticksPaidToHost > 0 && now <= l.createdAt + l.ticksPaidToHost * interval + interval + LIVE_SLACK_MS;
}

/**
 * The web origin of home `homeId`, as the host runner builds it (`https://h<homeId>.<webDomain>`), or
 * undefined. Only a bare https origin on that home's own name passes: no user, no port, no path (one
 * trailing slash is fine), no query, no hash, and nothing that URL parsing would rewrite.
 */
export function homeWebOrigin(url: string, homeId: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return undefined;
  if (u.pathname !== '/' || u.search !== '' || u.hash !== '') return undefined;
  const prefix = `h${homeId}.`;
  if (homeId === '' || !u.hostname.startsWith(prefix) || u.hostname.length <= prefix.length) return undefined;
  // "https://h<id>.x/text/.." parses to a bare origin too: the input itself must be the origin.
  if (url !== u.origin && url !== u.origin + '/') return undefined;
  return u.origin;
}

/**
 * One pass over every listing. A listing goes when its lease is gone, no longer live, its home lost its
 * web name, or its stored web address is not the home's own origin. With `skipLiveness` (the first pass
 * after a start, when a door that was down saw no ticks) the time since the last tick is not checked; a
 * stopped lease still goes. Otherwise its card is fetched: a card that parses with `payTo` equal to the listed wallet counts
 * as seen; anything else starts (or continues) a run of failures, and the listing goes once that run is
 * CARD_GRACE_MS old. A first-ever failed check never removes: the 24 hours start at that failure. One
 * listing's error never stops the pass.
 */
export async function checkResidents(d: {
  store: ResidentStore;
  lease: (leaseId: string) => DoorLease | undefined;
  webOff: (homeId: string) => boolean;
  fetchCard: (url: string) => Promise<string>;
  now: () => number;
  log?: (m: string) => void;
  skipLiveness?: boolean;
}): Promise<void> {
  for (const l of d.store.all()) {
    try {
      const now = d.now();
      const lease = d.lease(l.leaseId);
      if (!lease || lease.stopped || (!d.skipLiveness && !leaseLive(lease, now)) || d.webOff(l.homeId) || homeWebOrigin(l.web, l.homeId) !== l.web) {
        d.store.remove(l.homeId);
        d.log?.(`resident ${l.homeId} unlisted: its lease or web name ended`);
        continue;
      }
      let ok = false;
      try {
        ok = parseCard(await d.fetchCard(l.web + CARD_PATH))?.payTo === l.wallet;
      } catch {
        ok = false;
      }
      if (ok) {
        d.store.cardOk(l.homeId, now);
        continue;
      }
      d.store.cardFailed(l.homeId, now);
      const since = d.store.get(l.homeId)?.cardFailingSince;
      if (since !== undefined && now - since >= CARD_GRACE_MS) {
        d.store.remove(l.homeId);
        d.log?.(`resident ${l.homeId} unlisted: its card failed for 24 hours`);
      }
    } catch (e) {
      d.log?.(`resident ${l.homeId} check failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Reads a resident's card for the door: https only, exactly CARD_PATH, no query or hash, a url that URL
 * parsing leaves as it is, through safeFetch (no redirect, no private address, CARD_MAX_BYTES), and a 2xx
 * answer.
 */
export function doorFetchCard(): (url: string) => Promise<string> {
  return async (url) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error('card url is not a url');
    }
    if (u.protocol !== 'https:' || u.pathname !== CARD_PATH || u.search !== '' || u.hash !== '') throw new Error('card url refused');
    if (url.includes('/..') || url.includes('/./') || url.includes('\\') || url.endsWith('?') || url.endsWith('#') || u.href !== url) {
      throw new Error('card url refused');
    }
    const res = await safeFetch(url, { maxBytes: CARD_MAX_BYTES });
    if (res.status < 200 || res.status > 299) {
      try {
        await res.body?.cancel();
      } catch {
        // The body is dropped either way.
      }
      throw new Error(`card answered ${res.status}`);
    }
    return await res.text();
  };
}

/** `charter-door residents list` and `residents remove <homeId>`: what the operator sees and can take down. */
export function residentsCommand(args: string[], env: NodeJS.ProcessEnv, out: (m: string) => void): number {
  const usage = (): number => {
    out('usage: charter-door residents list | residents remove <homeId (16 hex)>');
    return 2;
  };
  const [verb, homeId] = args;
  const isList = verb === 'list' && args.length === 1;
  const isRemove = verb === 'remove' && args.length === 2 && homeId !== undefined && /^[0-9a-f]{16}$/.test(homeId);
  if (!isList && !isRemove) return usage();
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
  const store = new ResidentStore(join(dataDir, RESIDENTS_FILE));
  if (isList) {
    const all = store.all();
    out(all.length ? all.map((l) => `${l.homeId} ${l.web} ${l.category} ${l.wallet} ${new Date(l.listedAt).toISOString()}`).join('\n') : 'no home is listed');
    return 0;
  }
  out(store.remove(homeId!) ? `removed ${homeId}` : `${homeId} was not listed`);
  return 0;
}
