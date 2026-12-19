import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DoorLease } from './ledger.js';
import { safeFetch } from './safe-fetch.js';
import { CorruptStateFile, parseStateJson, readStateText, setAsideCorrupt } from './state-file.js';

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
  /** Hours the door has seen paid from `wallet` since listing. */
  selfPaidHours: number;
  /** Epoch ms of the last time the card answered. */
  cardSeenAt?: number;
  /** Epoch ms of the first failed check in the current run of failures. */
  cardFailingSince?: number;
}

function listingOf(v: unknown): ResidentListing | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const l = v as Record<string, unknown>;
  const str = (x: unknown): x is string => typeof x === 'string' && x !== '';
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  if (!str(l.homeId) || !str(l.leaseId) || !str(l.web) || !str(l.wallet)) return undefined;
  if (!(RESIDENT_CATEGORIES as readonly unknown[]).includes(l.category)) return undefined;
  if (!num(l.listedAt) || !num(l.selfPaidHours) || l.selfPaidHours < 0) return undefined;
  if (l.cardSeenAt !== undefined && !num(l.cardSeenAt)) return undefined;
  if (l.cardFailingSince !== undefined && !num(l.cardFailingSince)) return undefined;
  return {
    homeId: l.homeId,
    leaseId: l.leaseId,
    web: l.web,
    category: l.category as ResidentCategory,
    wallet: l.wallet,
    listedAt: l.listedAt,
    selfPaidHours: l.selfPaidHours,
    ...(l.cardSeenAt !== undefined ? { cardSeenAt: l.cardSeenAt } : {}),
    ...(l.cardFailingSince !== undefined ? { cardFailingSince: l.cardFailingSince } : {}),
  };
}

/**
 * The listed homes, by home id. A file in the door's data dir, read on every use and written whole (temp
 * file, then rename), so another process sees the current state. With no path it is memory only (tests).
 * A corrupt file is set aside and the directory starts empty (see state-file.ts): listings are not
 * money state and can be made again by listing again, so one bad file never takes the directory down.
 */
export class ResidentStore {
  private mem = new Map<string, ResidentListing>();
  /** The corrupt text already set aside and logged, so a file that cannot be moved is not re-logged per read. */
  private corruptRaw: string | undefined;

  constructor(
    private readonly file?: string,
    private readonly log: (m: string) => void = (m) => console.error(m),
  ) {}

  private load(): Map<string, ResidentListing> {
    if (!this.file) return this.mem;
    const raw = readStateText(this.file);
    if (raw === undefined) return new Map();
    try {
      const list = parseStateJson(this.file, raw);
      if (!Array.isArray(list)) throw new CorruptStateFile(this.file, 'not a list of listings');
      const map = new Map<string, ResidentListing>();
      for (const v of list) {
        const l = listingOf(v);
        if (!l) throw new CorruptStateFile(this.file, 'a listing is missing fields');
        map.set(l.homeId, l);
      }
      return map;
    } catch (e) {
      if (!(e instanceof CorruptStateFile)) throw e;
      if (this.corruptRaw !== raw) {
        this.corruptRaw = raw;
        const aside = setAsideCorrupt(this.file);
        this.log(`residents: ${e.message}${aside ? `; set aside as ${aside}` : ''}; starting with no listings`);
        // A fresh empty file in its place, so the next reader (or process) starts clean too. Only
        // once the corrupt one is safely aside: overwriting it would destroy the evidence.
        if (aside) {
          try {
            this.save(new Map());
          } catch {
            // Best effort: the next write recreates it.
          }
        }
      }
      return new Map();
    }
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

  /** One paid hour on a lease counts toward the listing only when the payer is the listed wallet. */
  countTick(leaseId: string, payer: string | undefined): void {
    if (payer === undefined) return;
    const map = this.load();
    const l = [...map.values()].find((x) => x.leaseId === leaseId);
    if (!l || l.wallet !== payer.toLowerCase()) return;
    l.selfPaidHours += 1;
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

/** Earliest start and paid hours over every lease of one home. */
export function homeFacts(leases: DoorLease[], homeId: string): { residentSince: number; paidHours: number } {
  let residentSince = 0;
  let paidHours = 0;
  for (const l of leases) {
    if (l.homeId !== homeId) continue;
    if (residentSince === 0 || l.createdAt < residentSince) residentSince = l.createdAt;
    paidHours += l.ticksPaidByRenter;
  }
  return { residentSince, paidHours };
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
