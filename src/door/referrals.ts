import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { isAddress } from 'viem';
import { errorReason } from './redact.js';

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
  hours: number;
  /** why payouts are held */
  held?: string;
  /** epoch ms owed last rose from 0 */
  owedSince?: number;
  /** the payout markPaid last counted; a second call for it changes nothing */
  lastPayoutId?: string;
}

interface StoredRecord {
  earned: string;
  paid: string;
  hours: number;
  held?: string;
  owedSince?: number;
  lastPayoutId?: string;
}

/** Per-address earned and paid totals, and which referrer each home is bound to. bigints are decimal strings on disk. */
export class ReferralStore {
  private readonly referrers = new Map<string, ReferrerRecord>();
  private readonly homes = new Map<string, string>();

  /**
   * Loads the store, or starts empty when the file is missing. A corrupt file is quarantined aside
   * only when `opts.quarantineCorrupt` is set — the door owns the store and may move it; a read-only
   * caller (the operator's `referrals list`) must never move the door-owned file, so it reports the
   * corruption and leaves the file in place for the operator to inspect.
   */
  constructor(private readonly file: string, opts: { quarantineCorrupt?: boolean } = {}) {
    const raw = readIfThere(file);
    if (raw === undefined) return;
    try {
      const j = JSON.parse(raw) as { referrers?: Record<string, StoredRecord>; homes?: Record<string, string> };
      if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('top level is not an object');
      if (j.referrers !== undefined && (typeof j.referrers !== 'object' || j.referrers === null || Array.isArray(j.referrers))) {
        throw new Error('referrers is not an object');
      }
      for (const [a, r] of Object.entries(j.referrers ?? {})) {
        // The writer only ever writes decimal strings for earned/paid and safe integers for hours: anything
        // else is a hand-edit or disk corruption, not a record to trust with money owed.
        if (r === null || typeof r !== 'object' || Array.isArray(r)) throw new Error(`referrer ${a} is not an object`);
        if (typeof r.earned !== 'string' || !/^\d+$/.test(r.earned) || typeof r.paid !== 'string' || !/^\d+$/.test(r.paid)) {
          throw new Error(`referrer ${a} has a non-decimal earned/paid`);
        }
        if (!Number.isSafeInteger(r.hours) || r.hours < 0) throw new Error(`referrer ${a} has a bad hours`);
        if (r.held !== undefined && typeof r.held !== 'string') throw new Error(`referrer ${a} has a non-string held`);
        if (r.owedSince !== undefined && (!Number.isSafeInteger(r.owedSince) || r.owedSince < 0)) {
          throw new Error(`referrer ${a} has a bad owedSince`);
        }
        if (r.lastPayoutId !== undefined && typeof r.lastPayoutId !== 'string') {
          throw new Error(`referrer ${a} has a non-string lastPayoutId`);
        }
        const rec: ReferrerRecord = { earned: BigInt(r.earned), paid: BigInt(r.paid), hours: r.hours };
        if (r.held !== undefined) rec.held = r.held;
        if (r.owedSince !== undefined) rec.owedSince = r.owedSince;
        if (r.lastPayoutId !== undefined) rec.lastPayoutId = r.lastPayoutId;
        this.referrers.set(a, rec);
      }
      if (j.homes !== undefined) {
        if (typeof j.homes !== 'object' || j.homes === null || Array.isArray(j.homes)) throw new Error('homes is not an object');
        for (const [h, a] of Object.entries(j.homes)) {
          if (typeof a !== 'string') throw new Error(`home ${h} is not bound to an address string`);
          this.homes.set(h, a);
        }
      }
    } catch (e) {
      // A corrupt referral file must not keep the door from serving renters — same family as a corrupt
      // capital.json (#275, fixed by #295), web-blocks.json (#317) and door-ledger.json (#328, #330).
      // Start empty and say so loudly: what the file held is forgotten until the operator restores the
      // quarantined copy. When quarantine is opted in (the door at startup), the corrupt file is moved
      // aside to <file>.corrupt-<ms> for the operator to inspect; the next write rewrites it whole.
      // A read-only caller leaves the file exactly where it is. (A half-loaded store is cleared, not kept.)
      if (opts.quarantineCorrupt) {
        quarantine(this.file);
        console.error(`charter-door: corrupt referral file ${this.file} ignored (${errorReason(e)}); starting with an empty referral store`);
      } else {
        console.error(`charter-door: corrupt referral file ${this.file} ignored (${errorReason(e)}); starting with an empty referral store (file left in place)`);
      }
      this.referrers.clear();
      this.homes.clear();
    }
  }

  accrue(address: string, micro: bigint, at: number): void {
    const a = address.toLowerCase();
    const r = this.referrers.get(a) ?? { earned: 0n, paid: 0n, hours: 0 };
    if (r.earned === r.paid) delete r.owedSince;
    r.hours += 1;
    r.earned += micro;
    if (r.earned > r.paid && r.owedSince === undefined) r.owedSince = at;
    this.referrers.set(a, r);
    this.save();
  }

  get(address: string): ReferrerRecord | undefined {
    const r = this.referrers.get(address.toLowerCase());
    return r && { ...r };
  }

  all(): Array<{ address: string } & ReferrerRecord> {
    return [...this.referrers].map(([address, r]) => ({ address, ...r }));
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
    const r = this.referrers.get(a) ?? { earned: 0n, paid: 0n, hours: 0 };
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
    const referrers: Record<string, StoredRecord> = {};
    for (const [a, r] of this.referrers) {
      const s: StoredRecord = { earned: r.earned.toString(), paid: r.paid.toString(), hours: r.hours };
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

function readIfThere(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Best effort: move a corrupt file aside so its only copy survives for the operator to inspect. */
function quarantine(file: string): void {
  try {
    renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    // The door must still boot if the rename fails; the next write rewrites the file whole.
  }
}
