import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { isAddress } from 'viem';

/**
 * Reads the `referral` a renter named. undefined: none named (null counts as none). 'bad_referral': malformed, a mixed-case address
 * failing its checksum, the zero address, or one of `refuse` (lower case). Else the address in lower case.
 */
export function parseReferral(v: unknown, refuse: ReadonlyArray<string | undefined>): string | undefined | 'bad_referral' {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !isAddress(v)) return 'bad_referral';
  const a = v.toLowerCase();
  if (a === '0x' + '0'.repeat(40)) return 'bad_referral';
  if (refuse.includes(a)) return 'bad_referral';
  return a;
}

/** floor(paid * bps / 10000); on a host that is not listed, at most `fee`. */
export function shareOf(a: { paid: bigint; fee: bigint; bps: number; hostListed: boolean }): bigint {
  const share = (a.paid * BigInt(a.bps)) / 10_000n;
  return a.hostListed || share <= a.fee ? share : a.fee;
}

/** The referral store's file, in the data dir beside the ledger. */
export const REFERRALS_FILE = 'referrals.json';

export interface ReferrerRecord {
  earned: bigint;
  paid: bigint;
  /** paid seconds, accumulated as a whole number; the stored truth */
  seconds: number;
  /** seconds / 3600, derived on read; never accumulated, so it cannot drift */
  hours: number;
  /** why payouts are held */
  held?: string;
  /** epoch ms owed last rose from 0 */
  owedSince?: number;
  /** the payout markPaid last counted; a second call for it changes nothing */
  lastPayoutId?: string;
}

/** What the store keeps per referrer: ReferrerRecord without the derived hours. */
interface InternalRecord {
  earned: bigint;
  paid: bigint;
  seconds: number;
  held?: string;
  owedSince?: number;
  lastPayoutId?: string;
}

interface StoredRecord {
  earned: string;
  paid: string;
  /** authoritative since it exists; absent in files written before it */
  seconds?: number;
  /** legacy float total, and still written (derived) so an older build can read the file */
  hours?: number;
  held?: string;
  owedSince?: number;
  lastPayoutId?: string;
}

/** Corrupt-total guard: ~31,700 aggregate lease-years, far past any real paid time. */
const MAX_PAID_SECONDS = 1e12;

/** Per-address earned and paid totals, and which referrer each home is bound to. bigints are decimal strings on disk. */
export class ReferralStore {
  private readonly referrers = new Map<string, InternalRecord>();
  private readonly homes = new Map<string, string>();

  /** `readOnly`: for a reader beside the door, the file's one writer. What it changes here stays in memory. */
  constructor(private readonly file: string, private readonly o: { readOnly?: boolean } = {}) {
    const raw = readIfThere(file);
    if (raw === undefined) return;
    const j = JSON.parse(raw) as { referrers?: Record<string, StoredRecord>; homes?: Record<string, string> };
    for (const [a, r] of Object.entries(j.referrers ?? {})) {
      // A file written before `seconds` existed carries only float `hours`; rounding it to
      // whole seconds migrates the paid time and repairs any drift the float total had
      // picked up (59.999999999997875 h after 3,600 one-minute ticks becomes 216,000 s).
      // When both are present take the larger: an older build downgraded onto this file
      // accrues by incrementing `hours` without touching `seconds`, and preferring the
      // stale `seconds` would silently drop every tick it accrued. Trade-off: that is
      // indistinguishable from an operator correcting `seconds` downward while leaving
      // the stale derived `hours` beside it, so a downward correction must lower (or
      // remove) `hours` too, or the larger stale total wins. A present but corrupt
      // value fails loudly instead of migrating to NaN/negative paid time that would
      // serialize back as `null` and re-migrate: `seconds` must be a whole number
      // within MAX_PAID_SECONDS (the invariant accrue enforces on write; no silent
      // rounding of a fractional stored total), `hours` a finite non-negative number
      // whose implied seconds fit the same bound.
      const stored = (v: number | undefined, field: string): number | undefined => {
        if (v === undefined) return undefined;
        const bad = typeof v !== 'number' || !Number.isFinite(v) || v < 0
          || (field === 'seconds' ? !Number.isInteger(v) || v > MAX_PAID_SECONDS : v * 3600 > MAX_PAID_SECONDS);
        if (bad) throw new Error(`referrals file: ${a} has invalid ${field}: ${JSON.stringify(v)}`);
        return v;
      };
      const fromSeconds = stored(r.seconds, 'seconds');
      const fromHours = stored(r.hours, 'hours');
      const seconds = Math.max(fromSeconds ?? 0, fromHours === undefined ? 0 : Math.round(fromHours * 3600));
      const rec: InternalRecord = { earned: BigInt(r.earned), paid: BigInt(r.paid), seconds };
      if (r.held !== undefined) rec.held = r.held;
      if (r.owedSince !== undefined) rec.owedSince = r.owedSince;
      if (r.lastPayoutId !== undefined) rec.lastPayoutId = r.lastPayoutId;
      this.referrers.set(a, rec);
    }
    for (const [h, a] of Object.entries(j.homes ?? {})) this.homes.set(h, a);
  }

  /**
   * Accrues the earner's share of one settled tick. Paid time counts the interval, not
   * the tick: a tick on an `intervalSeconds` lease adds that many whole seconds, so a
   * 30-minute lease accrues half an hour per tick. No interval is an hourly tick.
   * Seconds accumulate as integers and hours are derived on read, so fractional-hour
   * intervals never pick up float drift (3,600 one-minute ticks read as exactly 60 h).
   */
  accrue(address: string, micro: bigint, at: number, intervalSeconds = 3600): void {
    // Refuse a fractional/negative/NaN interval from an offer snapshot before mutating
    // anything: it would break the whole-seconds invariant (NaN serializes as `null`).
    // Zero is allowed: it accrues the money with no paid time, the caller's fallback
    // when a settled tick's snapshot interval is unusable, so the earned share (real
    // money) is never lost over the display figure.
    if (!Number.isInteger(intervalSeconds) || intervalSeconds < 0) throw new RangeError(`accrue: intervalSeconds must be a non-negative integer, got ${intervalSeconds}`);
    const a = address.toLowerCase();
    const r = this.referrers.get(a) ?? { earned: 0n, paid: 0n, seconds: 0 };
    if (r.earned === r.paid) delete r.owedSince;
    r.seconds += intervalSeconds;
    r.earned += micro;
    if (r.earned > r.paid && r.owedSince === undefined) r.owedSince = at;
    this.referrers.set(a, r);
    this.save();
  }

  get(address: string): ReferrerRecord | undefined {
    const r = this.referrers.get(address.toLowerCase());
    return r && view(r);
  }

  all(): Array<{ address: string } & ReferrerRecord> {
    return [...this.referrers].map(([address, r]) => ({ address, ...view(r) }));
  }

  owed(address: string): bigint {
    const r = this.referrers.get(address.toLowerCase());
    return r ? r.earned - r.paid : 0n;
  }

  totalOwed(): bigint {
    let t = 0n;
    for (const r of this.referrers.values()) t += r.earned - r.paid;
    return t;
  }

  /**
   * Adds a payout to the paid total once: a call whose payoutId is the last one counted changes nothing.
   * One id is enough because an address with an open payout is held, so its payouts never overlap.
   */
  markPaid(address: string, micro: bigint, payoutId: string): void {
    const r = this.referrers.get(address.toLowerCase());
    if (!r || r.lastPayoutId === payoutId) return;
    r.paid += micro;
    r.lastPayoutId = payoutId;
    if (r.earned - r.paid <= 0n) delete r.owedSince;
    this.save();
  }

  /** An address never seen gets a record with nothing earned, so an open payout to it is still held. */
  hold(address: string, reason: string): void {
    const a = address.toLowerCase();
    const r = this.referrers.get(a) ?? { earned: 0n, paid: 0n, seconds: 0 };
    r.held = reason;
    this.referrers.set(a, r);
    this.save();
  }

  release(address: string): void {
    const r = this.referrers.get(address.toLowerCase());
    if (!r) return;
    delete r.held;
    this.save();
  }

  homeReferrer(homeId: string): string | undefined {
    return this.homes.get(homeId);
  }

  /** False, and nothing changes, when the home is already bound. */
  bindHome(homeId: string, address: string): boolean {
    if (this.homes.has(homeId)) return false;
    this.homes.set(homeId, address.toLowerCase());
    this.save();
    return true;
  }

  /** Operator only: sets or replaces. */
  setHome(homeId: string, address: string | undefined): void {
    if (address === undefined) this.homes.delete(homeId);
    else this.homes.set(homeId, address.toLowerCase());
    this.save();
  }

  private save(): void {
    if (this.o.readOnly) return;
    const referrers: Record<string, StoredRecord> = {};
    for (const [a, r] of this.referrers) {
      // `seconds` is authoritative; `hours` rides along derived so an older build reading
      // this file still sees the paid time (and a later load takes the larger of the two,
      // so ticks an older build accrued into `hours` alone are not lost).
      const s: StoredRecord = { earned: r.earned.toString(), paid: r.paid.toString(), seconds: r.seconds, hours: r.seconds / 3600 };
      if (r.held !== undefined) s.held = r.held;
      if (r.owedSince !== undefined) s.owedSince = r.owedSince;
      if (r.lastPayoutId !== undefined) s.lastPayoutId = r.lastPayoutId;
      referrers[a] = s;
    }
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    // fsync before the rename: a payout counts on markPaid being on disk before its log line closes the intent.
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify({ referrers, homes: Object.fromEntries(this.homes) }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}

/** The read view of a stored record: hours derived from the whole paid seconds. `seconds` is internal storage, not part of the published referral response (only `hours` is). */
function view(r: InternalRecord): ReferrerRecord {
  const rec: ReferrerRecord = { earned: r.earned, paid: r.paid, seconds: r.seconds, hours: r.seconds / 3600 };
  if (r.held !== undefined) rec.held = r.held;
  if (r.owedSince !== undefined) rec.owedSince = r.owedSince;
  if (r.lastPayoutId !== undefined) rec.lastPayoutId = r.lastPayoutId;
  return rec;
}

function readIfThere(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}
