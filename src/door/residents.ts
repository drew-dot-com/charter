import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DoorLease } from './ledger.js';
import { safeFetch } from './safe-fetch.js';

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

/** The identity of one listing, as checked: a relisting under the same lease with a
 *  new web, wallet or category (or a new listedAt) is a different listing from the
 *  one checked. A same-wallet relist keeps listedAt and may keep web, wallet and
 *  category too, so the identity also carries a generation token: `put` stamps a
 *  fresh random one when the identity fields change or no entry is stored (a
 *  listing removed and identically relisted is still a different listing), and
 *  keeps the stored token on an identical re-put, so a check already in flight
 *  still stamps (or takes down) the listing it examined instead of silently
 *  no-oping on a routine refresh. The remaining fields are counters and card
 *  state, which a check itself stamps, so they cannot be part of the identity. */
export type ListingIdentity = Pick<ResidentListing, 'web' | 'wallet' | 'category' | 'listedAt' | 'generation'>;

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
  /** Stamped by `put` with a fresh random token whenever the listing identity
   *  (lease, web, wallet, category, listedAt) changes or no entry is stored, so
   *  a listing removed and identically relisted is still a different listing (a
   *  counter derived from the stored entry would restamp the same value then),
   *  across processes too. An identical re-put keeps the stored token, so an
   *  in-flight check's verdict still lands on the listing it examined. Absent
   *  (or a legacy counter) on entries persisted before tokens existed; identity
   *  comparison is exact, so a legacy snapshot still matches only itself. */
  generation?: string | number;
}

/**
 * The listed homes, by home id. A file in the door's data dir, read on every use and written whole (temp
 * file, then rename), so another process sees the current state. With no path it is memory only (tests).
 */
/**
 * The web spelled canonically for identity comparison — the one definition
 * both `put`'s same-card carry-over and `sameListing`'s verdict binding use,
 * so the two can never disagree on what the same web is. Scheme and host are
 * case-folded (URL parsing does both) and trailing slashes dropped, so a
 * relist that only respells the same origin (`HTTPS://H….EXAMPLE.TEST/`) is
 * the same card, not a new listing with a fresh failure clock — and a check
 * snapshot taken before that respelled relist still matches it, so the
 * verdict the kept generation token exists to preserve actually lands. The
 * path keeps its case (paths are case-sensitive), and userinfo and query are
 * kept, not dropped: `…/card?a` and `…/card?b` can serve different cards, so
 * they are different webs, with no clock/generation carry-over between them.
 * The fragment is dropped: it is never sent to the server, so `…/card#a` and
 * `…/card#b` are the same served card and a fragment-only relist must not
 * reset the failure clock. An unparseable stored value falls back to the
 * same rules as far as they apply without parsing — fragment and trailing
 * slashes dropped, case preserved, so a case-different path stays different.
 */
function canonicalWeb(web: unknown): string {
  if (typeof web !== 'string') return String(web);
  try {
    const u = new URL(web);
    const userinfo = u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
    return `${u.protocol}//${userinfo}${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return web.split('#')[0]!.replace(/\/+$/, '');
  }
}

function sameListing(l: ResidentListing | undefined, leaseId: string, identity?: ListingIdentity): l is ResidentListing {
  if (!l || l.leaseId !== leaseId) return false;
  if (!identity) return true;
  // String() so a legacy/corrupt entry with a non-string wallet compares
  // (and, by its own leaseId, can still be taken down) instead of throwing.
  return canonicalWeb(l.web) === canonicalWeb(identity.web) && String(l.wallet).toLowerCase() === String(identity.wallet).toLowerCase() && l.category === identity.category && l.listedAt === identity.listedAt && l.generation === identity.generation;
}

export class ResidentStore {
  private mem = new Map<string, ResidentListing>();
  private dirReady = false;
  private lastAsideSweep = 0;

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

  /** Serialises load-modify-save across processes sharing the file: an exclusive
   *  lockfile (open 'wx') held for the whole mutator, so a concurrent writer's
   *  update cannot be lost between this load and save. The holder writes a
   *  random owner token into the lockfile. Release renames the lockfile
   *  aside atomically (never a read-compare-unlink on the live path, which
   *  could delete a successor's lock swapped in between the read and the
   *  unlink), verifies the token on the renamed file, deletes it only if
   *  it is still this holder's, and links a successor's lock back into
   *  place. Breaking a lock older than the stale bound
   *  first renames it aside (one atomic move, so only one breaker wins) and
   *  verifies token and mtime on the renamed file before deleting it; if it
   *  turns out to be a successor's fresh lock taken between the stat and the
   *  rename, it is linked back into place instead of deleted (the link can
   *  still lose to a third lock created in that instant — a residual window
   *  no unlink-based scheme closes). The lock is
   *  best-effort serialisation for the normal case (a holder's load-modify-save
   *  of this small file takes milliseconds): waiting is synchronous, so it is
   *  bounded to a short deadline on every path, including stat/read errors,
   *  and past that deadline the mutator degrades to running unlocked — the
   *  behaviour before this lock existed — instead of stalling the door's event
   *  loop for seconds or failing a request path (the DELETE route's idempotent
   *  answer, a paid countTick) on contention. Every degrade and stale-break
   *  is logged (console.warn) so it is observable to the operator instead of
   *  silently reintroducing the lost-update race, and names the mutator, so a
   *  degraded lease-bound operation (removeIfLease, the card stamps) is
   *  distinguishable in the log from a degraded put/countTick. Memory-only
   *  stores skip it. */
  private withLock<T>(op: string, fn: () => T): T {
    if (!this.file) return fn();
    const lock = `${this.file}.lock`;
    const token = randomUUID();
    let deadline = Date.now() + 500;
    let futureSeen: { token: string; mtimeMs: number; since: number } | undefined;
    let acquired = false;
    try {
      if (!this.dirReady) {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
    } catch (e) {
      // A lock that cannot even be set up (permissions, read-only dir)
      // must not turn an otherwise idempotent mutator into a 500:
      // degrade to unlocked, observably, like the deadline path.
      console.warn(`residents: ${op}: lock setup failed (${(e as NodeJS.ErrnoException).code ?? e}), running unlocked`);
      return fn();
    }
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        try {
          writeFileSync(fd, token);
          acquired = true;
        } catch (e) {
          // The lock file is provably ours — openSync 'wx' just created
          // it and no successor can own that inode yet — so unlink it
          // here instead of leaving an empty/partial orphan that stalls
          // every later mutator to the deadline until the stale bound.
          try { unlinkSync(lock); } catch { /* stale bound is the backstop */ }
          console.warn(`residents: ${op}: lock token write failed (${(e as NodeJS.ErrnoException).code ?? e}), running unlocked`);
        } finally {
          closeSync(fd);
        }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          console.warn(`residents: ${op}: lock open failed (${(e as NodeJS.ErrnoException).code ?? e}), running unlocked`);
          break;
        }
        let brokeStale = false;
        try {
          const seen = statSync(lock);
          // An mtime far in the future (clock skew between processes
          // sharing the dir) is NOT by itself proof of a dead holder:
          // the skewed process may be mid-mutator right now, and
          // breaking its lock immediately would let both write. A
          // normal holder finishes in milliseconds, so a future-mtime
          // lock is only broken after the same token+mtime has been
          // observed unchanged for the whole wait deadline — by then
          // this waiter would degrade to running unlocked anyway, so
          // breaking and acquiring properly is no worse, and it stops
          // an orphaned skewed lock stalling every later mutator.
          const age = Date.now() - seen.mtimeMs;
          let futureOrphan = false;
          if (age < -10_000) {
            const tok = readFileSync(lock, 'utf8');
            if (futureSeen && futureSeen.token === tok && futureSeen.mtimeMs === seen.mtimeMs) {
              futureOrphan = Date.now() - futureSeen.since >= 450;
            } else {
              futureSeen = { token: tok, mtimeMs: seen.mtimeMs, since: Date.now() };
            }
          }
          if (age > 10_000 || futureOrphan) {
            const staleToken = readFileSync(lock, 'utf8');
            // Move the lock aside atomically, then verify what was actually
            // moved: if the stale holder released and a successor took the
            // lock since the stat above, the renamed file carries the
            // successor's token/mtime and is linked back, not deleted.
            // The aside carries its rename time in its name and is stamped
            // with it below: rename preserves the stale lock's mtime, so an
            // mtime-aged sweep would see a just-created aside as already
            // older than the stale bound and could unlink it while this
            // breaker is still verifying (in the successor case deleting
            // the successor's lock outright). Age asides by rename time.
            const aside = `${lock}.stale-${Date.now()}-${token}`;
            renameSync(lock, aside);
            // Capture the moved file's mtime for the identity check before
            // stamping the aside with its own creation time, so a sweeper
            // ageing by mtime also leaves a live breaker's aside alone.
            const asideMtimeMs = statSync(aside).mtimeMs;
            try { const now = new Date(); utimesSync(aside, now, now); } catch { /* the rename-time name still protects it */ }
            if (asideMtimeMs === seen.mtimeMs && readFileSync(aside, 'utf8') === staleToken) {
              unlinkSync(aside);
              brokeStale = true;
              console.warn('residents: broke a stale lockfile');
            } else {
              try { linkSync(aside, lock); } catch { /* a third lock won the instant */ }
              unlinkSync(aside);
            }
          }
        } catch { /* fall through to the deadline check below */ }
        if (brokeStale) { deadline = Math.max(deadline, Date.now() + 500); continue; }
        // Contended past the short deadline: degrade to unlocked (the pre-lock
        // behaviour) rather than stall or fail the caller — but say so, so a
        // contended or orphaned lock cannot silently reintroduce the
        // lost-update race this lock exists to prevent.
        if (Date.now() >= deadline) {
          console.warn(`residents: ${op}: lock contended past deadline, running unlocked`);
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    if (acquired) {
      // Sweep stale-break asides a breaker could not unlink (crash between
      // rename and unlink, unlink failure): only ones renamed aside longer
      // ago than the stale bound, so an aside a live breaker is still
      // verifying is never touched. Age is the rename time stamped in the
      // aside's name, never its mtime — rename preserves the stale lock's
      // mtime, which is older than the bound by definition, so an
      // mtime-aged sweep could delete a live breaker's aside (and, in the
      // successor case, the successor's lock with it). Asides named before
      // the stamp existed fall back to mtime. Best-effort like the rest.
      try {
        // Throttled: a directory scan on every mutator is wasteful;
        // asides only become sweepable after the stale bound anyway.
        if (Date.now() - this.lastAsideSweep < 10_000) throw new Error('sweep throttled');
        this.lastAsideSweep = Date.now();
        const prefix = `${basename(lock)}.stale-`;
        for (const name of readdirSync(dirname(lock))) {
          if (!name.startsWith(prefix)) continue;
          const aside = join(dirname(lock), name);
          const stamp = /^(\d+)-/.exec(name.slice(prefix.length));
          try {
            const renamedAt = stamp ? Number(stamp[1]) : statSync(aside).mtimeMs;
            if (Date.now() - renamedAt > 10_000) unlinkSync(aside);
          } catch { /* raced away */ }
        }
      } catch { /* sweep is housekeeping, never a mutator failure */ }
    }
    try {
      return fn();
    } finally {
      if (acquired) {
        try {
          // Move the lock aside atomically, then verify what was actually
          // moved: a read-compare-unlink on the live path races a successor
          // that broke this lock as stale and took its own between the read
          // and the unlink, and would delete the successor's lock. The
          // aside is named like a stale-break aside (rename-time stamp) so
          // the sweep above cleans it up if this process dies mid-release.
          const aside = `${lock}.stale-${Date.now()}-${token}`;
          renameSync(lock, aside);
          if (readFileSync(aside, 'utf8') === token) {
            unlinkSync(aside);
          } else {
            // A successor's lock: link it back instead of deleting it
            // (the link can still lose to a third lock created in that
            // instant — the same residual window as the stale-break).
            try { linkSync(aside, lock); } catch { /* a third lock won the instant */ }
            unlinkSync(aside);
          }
        } catch { /* already broken as stale and gone, or release raced away */ }
      }
    }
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

  put(l: ResidentListing, opts?: { cardVerified?: boolean }): void {
    // A new listing's wallet must be a string; fail loudly instead of
    // persisting a coerced corrupt value. The listing route validates the
    // wallet as a string address before calling put, so this cannot turn a
    // request into a 500. (A legacy persisted entry's wallet is still
    // compared defensively in sameListing/put's sameCard check.)
    if (typeof l.wallet !== 'string') throw new TypeError('resident listing wallet must be a string');
    this.withLock('put', () => {
      const map = this.load();
      const prev = map.get(l.homeId);
      // Card state carries over only within the same lease and category:
      // a relist under a different lease (or category) is a new listing and
      // must not inherit the previous listing's failure clock.
      const sameCard = prev !== undefined && prev.leaseId === l.leaseId && prev.category === l.category && canonicalWeb(prev.web) === canonicalWeb(l.web) && String(prev.wallet).toLowerCase() === l.wallet.toLowerCase();
      // Restamp the generation only when the listing identity actually
      // changes (or there is no stored entry): an identical re-put is the
      // same listing, and restamping would make an in-flight check's
      // identity snapshot silently stop matching, so its verdict — stamp
      // or takedown — would no-op on a routine refresh. Counters and card
      // fields (selfPaidHours, cardSeenAt, cardFailingSince) are not part
      // of the identity: the listing route constructs the entry itself —
      // selfPaidHours carried from the stored entry or 0, cardSeenAt the
      // route's own clock, cardFailingSince never supplied — so a caller
      // cannot rewrite them through the route, and a check stamps them
      // itself, so binding a verdict to them would break the stamp. The
      // one explicit exception is opts.cardVerified: the listing route
      // has just fetched and validated the card, so that successful
      // revalidation ends any previous failure window instead of the
      // fresh listing inheriting the old cardFailingSince and being
      // taken down by one transient failure at the old deadline.
      // Writes without a fresh verdict keep carrying the failure start.
      const sameIdentity = sameCard && prev?.listedAt === l.listedAt;
      map.set(l.homeId, {
        ...l,
        wallet: l.wallet.toLowerCase(),
        generation: sameIdentity ? prev?.generation : randomUUID(),
        ...(sameCard && opts?.cardVerified !== true && l.cardFailingSince === undefined && prev.cardFailingSince !== undefined ? { cardFailingSince: prev.cardFailingSince } : {}),
        ...(sameCard && l.cardSeenAt === undefined && prev.cardSeenAt !== undefined ? { cardSeenAt: prev.cardSeenAt } : {}),
      });
      this.save(map);
    });
  }

  /** Operator override (the CLI path in this file): removes whatever listing the
   *  home has, whichever lease made it. The lease-bound invariant applies to the
   *  DELETE route and checkResidents via removeIfLease, not to this deliberate
   *  operator removal. */
  remove(homeId: string): boolean {
    return this.withLock('remove', () => {
      const map = this.load();
      if (!map.delete(homeId)) return false;
      this.save(map);
      return true;
    });
  }

  /** Remove a home's listing only when `leaseId` is the lease that made it, in one synchronous
   *  load-compare-delete under the store lockfile. Cross-process atomicity is
   *  best-effort, not absolute: the lockfile serialises the normal case, but
   *  past its short deadline a mutator degrades to running unlocked (see
   *  withLock), so a contended or orphaned lock can still race. That
   *  degrade is deliberate for the DELETE route too, not an oversight:
   *  failing closed (503) there was considered and rejected because the
   *  same degrade covers lock-setup failure (permissions, read-only dir),
   *  where a 503 would make unlisting permanently impossible instead of
   *  merely racy, and the race needs a relist inside the load-save window
   *  of a lock already contended past 500 ms. Within that
   *  bound, a relisting under a newer
   *  lease cannot be taken down by the older lease, and no concurrent writer's
   *  update (this home's or an unrelated home's) is lost between load and save.
   *  A persisted entry whose leaseId matches no live lease (legacy/corrupt) is never served
   *  (the GET leaseLive filter); checkResidents' liveness takedown calls this with the
   *  entry's own leaseId, which matches, so such an entry is removed on the next pass. A
   *  DELETE from any other lease still cannot remove it. With `identity` (the listing
   *  a check actually examined) a relisting under the same lease is left alone too. */
  removeIfLease(homeId: string, leaseId: string, identity?: ListingIdentity): boolean {
    return this.withLock('removeIfLease', () => {
      const map = this.load();
      if (!sameListing(map.get(homeId), leaseId, identity)) return false;
      map.delete(homeId);
      this.save(map);
      return true;
    });
  }

  /** One paid hour on a lease counts toward the listing only when the payer is the listed wallet. */
  countTick(leaseId: string, payer: string | undefined): void {
    if (payer === undefined) return;
    this.withLock('countTick', () => {
      const map = this.load();
      const matches = [...map.values()].filter((x) => x.leaseId === leaseId);
      // Duplicate listings for one lease (corrupt/legacy file): crediting the
      // first match would pay an arbitrary home, so credit none, observably.
      if (matches.length > 1) {
        console.warn(`residents: countTick: ${matches.length} listings share lease ${leaseId}, crediting none`);
        return;
      }
      const l = matches[0];
      if (!l || typeof l.wallet !== 'string' || l.wallet.toLowerCase() !== payer.toLowerCase()) return;
      l.selfPaidHours += 1;
      this.save(map);
    });
  }

  /** Stamp a good card only on the listing `leaseId` made (and, with `identity`,
   *  only the exact listing checked), in one synchronous load-compare-write, so a
   *  relisting — under a newer lease, or the same lease with a new web/wallet —
   *  between the card fetch and the stamp never inherits the old verdict. */
  cardOkIfLease(homeId: string, leaseId: string, at: number, identity?: ListingIdentity): boolean {
    return this.withLock('cardOkIfLease', () => {
      const map = this.load();
      const l = map.get(homeId);
      if (!sameListing(l, leaseId, identity)) return false;
      l.cardSeenAt = at;
      delete l.cardFailingSince;
      this.save(map);
      return true;
    });
  }

  /** Stamp a failed card only on the listing `leaseId` made (and, with `identity`,
   *  only the exact listing checked), in one synchronous load-compare-write. Returns
   *  the run-of-failures start for that listing, or undefined when the entry is gone,
   *  now belongs to another lease, or was relisted under the same lease. */
  cardFailedIfLease(homeId: string, leaseId: string, at: number, identity?: ListingIdentity): number | undefined {
    return this.withLock('cardFailedIfLease', () => {
      const map = this.load();
      const l = map.get(homeId);
      if (!sameListing(l, leaseId, identity)) return undefined;
      // A stored start in the past is kept as-is, however old: it is when
      // this listing's card was first observed failing, and the grace is
      // measured from it. Resetting a start older than one grace window
      // to `at` would restart the clock instead of taking the listing
      // down — a card first seen failing, then seen failing again after
      // door downtime longer than the grace window, would survive
      // another full window, and sparse checks could keep it listed
      // forever. A start modestly ahead of `at` (clock skew) is likewise
      // kept, delaying takedown instead of masking skew. Only a start
      // implausibly far ahead — beyond the grace window itself, which
      // would disable takedown for that whole span — or not a finite
      // number at all (corrupt persisted entry) is clamped back to the
      // verdict time: the failure run restarts at `at` and the listing
      // is taken down one grace window later if the card keeps failing.
      const stored = l.cardFailingSince;
      if (stored === undefined || !Number.isFinite(stored) || stored > at + CARD_GRACE_MS) {
        l.cardFailingSince = at;
        this.save(map);
      }
      return l.cardFailingSince;
    });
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
      // Every takedown here is bound to the snapshot listing like the DELETE route is
      // lease-bound: the pass works from a snapshot and awaits card fetches, so by the
      // time it acts the home may have been relisted — under a newer lease, or the same
      // lease with a new web/wallet — and the old listing's verdict must not remove
      // (or stamp card state onto) the new listing.
      if (!lease || lease.stopped || (!d.skipLiveness && !leaseLive(lease, now)) || d.webOff(l.homeId) || homeWebOrigin(l.web, l.homeId) !== l.web) {
        if (d.store.removeIfLease(l.homeId, l.leaseId, l)) d.log?.(`resident ${l.homeId} unlisted: its lease or web name ended`);
        continue;
      }
      let ok = false;
      try {
        ok = parseCard(await d.fetchCard(l.web + CARD_PATH))?.payTo === l.wallet;
      } catch {
        ok = false;
      }
      // Stamp with the time the verdict landed, not the pre-fetch time: a slow
      // fetch must not back-date cardSeenAt/cardFailingSince or delay takedown.
      const at = d.now();
      const leaseAtVerdict = d.lease(l.leaseId);
      if (!leaseAtVerdict || leaseAtVerdict.stopped || (!d.skipLiveness && !leaseLive(leaseAtVerdict, at)) || d.webOff(l.homeId) || homeWebOrigin(l.web, l.homeId) !== l.web) {
        if (d.store.removeIfLease(l.homeId, l.leaseId, l)) d.log?.(`resident ${l.homeId} unlisted: its lease or web name ended`);
        continue;
      }
      if (ok) {
        d.store.cardOkIfLease(l.homeId, l.leaseId, at, l);
        continue;
      }
      const since = d.store.cardFailedIfLease(l.homeId, l.leaseId, at, l);
      if (since !== undefined && at - since >= CARD_GRACE_MS) {
        if (d.store.removeIfLease(l.homeId, l.leaseId, l)) d.log?.(`resident ${l.homeId} unlisted: its card failed for 24 hours`);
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
