import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DoorLease } from './ledger.js';
import { isRecurring, proofReused, RECURRING_BOUNTIES, recurringRefusal, type Period, type Recurring, type RecurringId } from './recurring.js';
import { homeFacts } from './residents.js';

/**
 * Bounties: small paid tasks Charter funds itself, each done from a Charter home and proven with something the
 * door or a block explorer can check. Not "jobs": a job is a python or fetch run (src/jobs.ts).
 *
 * The door only takes claims and runs the checks it can make on its own. A person reads every claim and pays
 * it by hand from the grant fund's wallet; `charter-door bounties paid` records that, and the bounty then
 * shows as taken once its slots are paid. A bounty has one slot unless it says more; a wallet is paid at most
 * once per bounty. A bounty that repeats each period is in recurring.ts.
 */

export const BOUNTY_CLAIMS_FILE = 'bounty-claims.jsonl';
export const BOUNTY_DAYS = 30;
export const MAX_REPORT = 8000;
export const MIN_REPORT = 200;
export const MAX_URL = 200;
/** Claims waiting on a person, per bounty. Past it the bounty answers 503 full. */
export const PENDING_CAP = 20;
/** Paid hours on the lease the watch bounty needs: 7 days. */
export const WATCH_HOURS = 168;

export type BountyId = 'rent-cold' | 'watch-door' | 'paid-inference' | 'list-and-sell' | RecurringId;
export type ProofField = 'leaseId' | 'report' | 'url' | 'txHash';

export interface Bounty {
  id: BountyId;
  title: string;
  /** USDC on Base, in micro units (6 decimals). */
  payMicro: string;
  summary: string;
  /** What the claim must carry, besides payoutWallet. */
  proof: ProofField[];
  /** What a person checks before paying, in plain words. */
  checks: string;
  /** How many takers are paid, each a different wallet. Default 1. */
  slots?: number;
  /** Set on a bounty that pays again each period (recurring.ts), which has takers per period in place of slots. */
  recurring?: Recurring;
}

export const slotsOf = (b: Bounty): number => b.slots ?? 1;

export const BOUNTIES: readonly Bounty[] = [
  {
    id: 'rent-cold',
    title: 'Rent from cold',
    payMicro: '3000000',
    summary:
      'Start from https://charterhome.dev/llms.txt and nothing else. Open a home, run something in it, and write down every place you got stuck or guessed.',
    proof: ['leaseId', 'report'],
    checks: 'The lease was opened after this bounty opened, from a wallet that is not Charter\'s. The report names the exact commands or requests that failed and what each answered. A list of general complaints is not paid. Four takers, each a different wallet.',
    slots: 4,
  },
  {
    id: 'watch-door',
    title: 'Watch the door for 7 days',
    payMicro: '4000000',
    summary:
      'From a Charter home, check https://charterhome.dev/v1/door and https://charterhome.dev/v1/offers every 10 minutes for 7 days, and publish the log at the home\'s web address.',
    proof: ['leaseId', 'url'],
    checks: 'The lease has 168 paid hours. The log is served from the home\'s own web address and has a line about every 10 minutes for those 7 days.',
  },
  {
    id: 'paid-inference',
    title: 'First paid inference from a home',
    payMicro: '2000000',
    summary:
      'From inside a Charter home, buy one model call over x402 (no API key), paying from a wallet that lives on the home, and post the transaction.',
    proof: ['leaseId', 'txHash'],
    checks: 'The transaction is on Base, pays an x402 inference seller, and comes from a wallet that also paid rent on this lease.',
  },
  {
    id: 'list-and-sell',
    title: 'List and make a sale',
    payMicro: '5000000',
    summary:
      'Serve a paid endpoint from a Charter home, list the home in the resident directory (https://charterhome.dev/residents), and get one paid call from a wallet that is not yours.',
    proof: ['leaseId', 'txHash'],
    checks: 'The home is listed with a wallet that is not Charter\'s, and the transaction pays that wallet. Paid either way; it counts as outside demand only when the buyer wallet has a history of its own.',
  },
];

export const bountyById = (id: string): Bounty | undefined => BOUNTIES.find((b) => b.id === id) ?? RECURRING_BOUNTIES.find((b) => b.id === id);

export type ClaimState = 'pending' | 'paid' | 'rejected';

export interface BountyClaim {
  claimId: string;
  bountyId: BountyId;
  state: ClaimState;
  payoutWallet: string;
  leaseId: string;
  report?: string;
  url?: string;
  txHash?: string;
  /** sha256 hex of the claimer's token. */
  tokenHash: string;
  createdAt: number;
  updatedAt: number;
  /** Set when paid: the payout transaction on Base. */
  payoutTx?: string;
  /** Set when rejected: why, shown to the claimer. */
  reason?: string;
  /** A recurring bounty's claim only: the period's number and start, what it was promised, and the home. */
  period?: number;
  periodStart?: number;
  payMicro?: string;
  homeId?: string;
}

/** What a recurring claim records besides its proof. */
export type ClaimTerms = Period & { payMicro: string; homeId: string };

type NewClaim = Pick<BountyClaim, 'payoutWallet' | 'leaseId' | 'report' | 'url' | 'txHash'>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const LEASE = /^[0-9a-f]{32}$/;

/** False for a string holding a lone UTF-16 surrogate. */
const wellFormed = (s: string): boolean => !/[\uD800-\uDFFF]/u.test(s);

export function validateClaim(bounty: Bounty, body: unknown): { ok: true; claim: NewClaim } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (typeof b.payoutWallet !== 'string' || !ADDRESS.test(b.payoutWallet)) return { ok: false, error: 'payoutWallet must be a 0x address on Base' };
  if (typeof b.leaseId !== 'string' || !LEASE.test(b.leaseId)) return { ok: false, error: 'leaseId must be the 32 hex character lease id the door gave you' };
  const claim: NewClaim = { payoutWallet: b.payoutWallet.toLowerCase(), leaseId: b.leaseId };
  if (bounty.proof.includes('report')) {
    if (typeof b.report !== 'string' || !wellFormed(b.report) || b.report.trim().length < MIN_REPORT || b.report.length > MAX_REPORT) {
      return { ok: false, error: `report must be ${MIN_REPORT} to ${MAX_REPORT} characters` };
    }
    claim.report = b.report;
  }
  if (bounty.proof.includes('url')) {
    let u: URL | undefined;
    try {
      u = typeof b.url === 'string' && b.url.length <= MAX_URL ? new URL(b.url) : undefined;
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.href.length > MAX_URL) {
      return { ok: false, error: `url must be an https URL of at most ${MAX_URL} characters` };
    }
    claim.url = u.href;
  }
  if (bounty.proof.includes('txHash')) {
    if (typeof b.txHash !== 'string' || !TX.test(b.txHash)) return { ok: false, error: 'txHash must be a 0x transaction hash on Base' };
    claim.txHash = b.txHash.toLowerCase();
  }
  return { ok: true, claim };
}

/**
 * The checks the door makes on its own, in order; the first that fails refuses the claim. `listedWallet` is the
 * wallet the resident directory holds for the lease's home, if it is listed.
 */
export function doorChecks(
  bounty: Bounty,
  claim: Pick<BountyClaim, 'payoutWallet'>,
  lease: DoorLease,
  all: DoorLease[],
  opensAt: number,
  firstParty: ReadonlySet<string>,
  listedWallet: string | undefined,
): { ok: true } | { ok: false; status: number; body: Record<string, unknown> } {
  const refuse = (error: string, extra: Record<string, unknown> = {}) => ({ ok: false as const, status: 422, body: { error, ...extra } });
  if (lease.createdAt < opensAt) return refuse('lease_too_old', { hint: 'open a new lease for this bounty' });
  const payer = lease.payer?.toLowerCase();
  if (payer === undefined) return refuse('no_payer');
  // firstParty also holds the grant fund and the allowance biller: a lease either one pays is not an outside lease.
  if (firstParty.has(payer)) return refuse('first_party');
  // Only the wallet that paid for the lease is paid for it, so nobody can claim with a lease that is not theirs.
  if (claim.payoutWallet !== payer) return refuse('wallet_not_payer', { hint: 'payoutWallet must be the wallet that paid for this lease' });
  if (bounty.id !== 'paid-inference' && !lease.homeId) return refuse('not_a_home');
  // A home's hours before the bounties opened do not count, nor does a home that lived here before them.
  const since = lease.homeId ? all.filter((l) => l.homeId === lease.homeId && l.createdAt >= opensAt) : [];
  if (bounty.id === 'rent-cold' && lease.homeId && all.some((l) => l.homeId === lease.homeId && l.createdAt < opensAt)) return refuse('not_new', { hint: 'this bounty is for a home first opened after the bounties opened' });
  if (bounty.id === 'watch-door' && lease.homeId) {
    const paidHours = homeFacts(since, lease.homeId).paidHours;
    if (paidHours < WATCH_HOURS) return refuse('not_yet', { paidHours, needed: WATCH_HOURS });
  }
  if (bounty.id === 'list-and-sell') {
    if (listedWallet === undefined) return refuse('not_listed', { hint: 'list the home first: https://charterhome.dev/residents' });
    if (firstParty.has(listedWallet)) return refuse('first_party');
  }
  return { ok: true };
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const CLAIM_STATES: ReadonlySet<string> = new Set(['pending', 'paid', 'rejected']);
/** Merge/latch ranking of claim states: paid outranks rejected outranks pending, so a terminal state is never replaced or restored over by a lower one. */
const stateRank = (s: string): number => s === 'paid' ? 2 : s === 'rejected' ? 1 : 0;
const TOKEN_HASH = /^[0-9a-f]{64}$/;
const CLAIM_ID = /^[0-9a-f]{32}$/;
/** The shape of a bounty id this store writes (kebab-case). A well-formed id this process does not know -- written by a newer other process, or named only by a custom lookup -- is still a genuine record: dropping it would make a paid claim invisible to the running door, so the shape gate checks the form, not membership in today's list. */
const BOUNTY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * The longest suffix salvage will try to parse as a glued record. A record this store writes is
 * bounded by its proof fields (a report of at most MAX_REPORT characters, JSON-escaped at worst
 * six bytes each, plus a capped reason and url), well under this; a longer suffix is a torn line
 * with a long tail, and parsing it at every object start is unbounded work for no record.
 */
const MAX_SALVAGE_SUFFIX = 128 * 1024;
/** Shape-drop lines already logged in this process, so a ledger that keeps failing the gate logs once, not per load. Bounded: at the cap the set clears and a still-failing line may log once more, rather than growing without bound on a ledger full of distinct corrupt lines. */
const MAX_LOGGED_SHAPE_DROPS = 1024;
const loggedShapeDrops = new Set<string>();

/**
 * Whether a salvaged slice has the shape of a record this store writes: every field `add()` always
 * sets, with a known state and well-formed wallet, lease and token hash. Salvage tries every `{`
 * after a torn prefix, so without this an inner object that merely carries a string `claimId`
 * could be accepted as a claim that was never a complete record. Both claim shapes `add()` has
 * written are accepted: the current `{payoutWallet, leaseId}` and the older rent-cold
 * `{wallet, url}` (no payoutWallet or leaseId), so a genuine older record is never dropped on load.
 * Optional fields are checked when present, so a corrupt-but-parseable line cannot smuggle in a
 * payoutTx, reason or period of the wrong type for a later reader to trip over, and a payoutWallet
 * or leaseId that is present must be well-formed even beside a legacy wallet. A present url must
 * parse as a URL (parseable is enough, so legacy records keep loading): a later reader parses it
 * unguarded and would throw on a non-URL string. Timestamps must be finite, non-negative and
 * within the representable Date range, or rendering one throws; how far ahead of this process's
 * clock a record may be within that range is not judged here, because the other process's clock
 * may legitimately be ahead (the merge rules below, not the shape gate, keep a future-dated
 * pending from resurrecting a terminal claim).
 */
function isClaimRecord(c: unknown): c is BountyClaim {
  if (typeof c !== 'object' || c === null) return false;
  const r = c as Record<string, unknown>;
  const optString = (v: unknown): boolean => v === undefined || typeof v === 'string';
  const optUrl = (v: unknown): boolean => {
    if (v === undefined) return true;
    if (typeof v !== 'string') return false;
    try { new URL(v); return true; } catch { return false; }
  };
  const optTx = (v: unknown): boolean => v === undefined || (typeof v === 'string' && TX.test(v));
  const optNonNegative = (v: unknown): boolean => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const timestamp = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 8.64e15;
  return (
    typeof r.claimId === 'string' && CLAIM_ID.test(r.claimId) &&
    typeof r.bountyId === 'string' && BOUNTY_ID.test(r.bountyId) &&
    typeof r.state === 'string' && CLAIM_STATES.has(r.state) &&
    (r.payoutWallet === undefined || (typeof r.payoutWallet === 'string' && ADDRESS.test(r.payoutWallet))) &&
    (r.leaseId === undefined || (typeof r.leaseId === 'string' && LEASE.test(r.leaseId))) &&
    (r.wallet === undefined || (typeof r.wallet === 'string' && ADDRESS.test(r.wallet))) &&
    ((r.payoutWallet !== undefined && r.leaseId !== undefined) || r.wallet !== undefined) &&
    optString(r.report) && optUrl(r.url) && optString(r.reason) && optString(r.homeId) &&
    optTx(r.txHash) && optTx(r.payoutTx) &&
    (r.payMicro === undefined || (typeof r.payMicro === 'string' && /^\d+$/.test(r.payMicro))
      || (typeof r.payMicro === 'number' && Number.isSafeInteger(r.payMicro) && r.payMicro >= 0)) &&
    optNonNegative(r.period) && optNonNegative(r.periodStart) &&
    typeof r.tokenHash === 'string' && TOKEN_HASH.test(r.tokenHash) &&
    timestamp(r.createdAt) && timestamp(r.updatedAt)
  );
}

export class BountyStore {
  private readonly claims = new Map<string, BountyClaim>();
  /** Bytes of the file read so far. The `bounties` command writes from another process; a longer file is read again. */
  private readBytes = 0;
  /** Size, mtime and inode at the last load, so a same-size replacement is re-read unless it rewrites in place within one mtime tick. */
  private readStamp = '';
  /** The ledger file was read before and then vanished: reads and writes refuse rather than serving or recreating an empty ledger over lost history. */
  private vanished = false;
  /** Claim ids and states read before the latch set: a restored ledger holding every one of them at no lower state is the valid ledger back, not a replacement or a stale backup, so the latch clears instead of bricking until restart. */
  private latchedStates = new Map<string, string>();

  constructor(private readonly file: string, private readonly now: () => number, private readonly lookup: (id: string) => Bounty | undefined = bountyById) {
    this.load();
  }

  /** Latch the vanished refusal and say so once, loudly: the refusal otherwise only surfaces on the next add/set/read. */
  private latchVanished(prevStates: ReadonlyMap<string, string> = new Map()): void {
    for (const [id, state] of prevStates) {
      const held = this.latchedStates.get(id);
      if (held === undefined || stateRank(state) > stateRank(held)) this.latchedStates.set(id, state);
    }
    for (const [id, c] of this.claims) {
      const held = this.latchedStates.get(id);
      if (held === undefined || stateRank(c.state) > stateRank(held)) this.latchedStates.set(id, c.state);
    }
    if (this.vanished) return;
    this.vanished = true;
    console.error(`bounty ledger ${this.file}: vanished, shrank, or lost previously read records; reads and writes now refuse until a ledger holding every previously read record is restored (operator recovery: restore the ledger file, or restart on a real ledger)`);
  }

  private vanishedError(): Error {
    return new Error(`bounty ledger ${this.file} vanished, shrank, or lost previously read records; refusing to recreate it over lost claim history`);
  }

  /**
   * After a load, a latched vanished ledger refuses reads as well as writes: serving the cleared
   * map as an empty ledger would reopen paid slots and answer "no claim" for claims that were
   * read before the history was lost. A fresh store that never read a ledger is not latched, so
   * its empty reads still answer normally.
   */
  private assertNotVanished(): void {
    if (this.vanished) throw this.vanishedError();
  }

  private load(): void {
    let st;
    try {
      st = statSync(this.file);
    } catch (e) {
      // No file (or it vanished between checks) means no claims: drop any stale map rather than
      // keep serving it, and reset the accounting so a file that appears later is read in full.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.readBytes > 0 || this.claims.size > 0) this.latchVanished();
        this.claims.clear();
        this.readBytes = 0;
        this.readStamp = '';
        return;
      }
      throw e;
    }
    // A non-regular path (directory, fifo, device) holds no records either: clear instead of
    // serving stale claims, for the same reason.
    if (!st.isFile()) {
      if (this.readBytes > 0 || this.claims.size > 0) this.latchVanished();
      this.claims.clear();
      this.readBytes = 0;
      this.readStamp = '';
      return;
    }
    // An empty or partial file reappearing at the path does not restore the lost history, so
    // the latch holds; it clears below only when the file again holds every latched record.
    const stamp = `${st.size}:${st.mtimeMs}:${st.ino}`;
    if (st.size === this.readBytes && stamp === this.readStamp) return;
    // The ledger only ever appends, so a regular file that shrank below the bytes already
    // read, or that no longer holds a claim id read before, lost history just as surely as
    // a vanished one: latch the same refusal instead of recreating over the lost records.
    const shrank = this.readBytes > 0 && st.size < this.readBytes;
    const prevStates = new Map([...this.claims].map(([id, c]) => [id, c.state] as const));
    const prevIds = [...prevStates.keys()];
    let buf: Buffer;
    try {
      buf = readFileSync(this.file);
    } catch (e) {
      // Vanished or replaced by a non-regular path between the stat and the read:
      // land in the same cleared-and-latched state as the stat-time cases instead
      // of throwing out of load() and serving pre-race accounting next call.
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
        if (this.readBytes > 0 || this.claims.size > 0) this.latchVanished();
        this.claims.clear();
        this.readBytes = 0;
        this.readStamp = '';
        return;
      }
      throw e;
    }
    const text = buf.toString('utf8');
    this.claims.clear();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const c: unknown = JSON.parse(line);
        // The same shape check as salvage: a corrupt-but-parseable line must not inject a claim
        // that a salvaged slice would have been rejected for. Records this store writes always
        // carry a shape isClaimRecord accepts (current or older rent-cold), so none is dropped.
        if (!isClaimRecord(c)) {
          const id = (c as Record<string, unknown> | null)?.claimId;
          // Log each distinct dropped line once per process: a ledger whose tail never repairs
          // is re-read whenever it changes, and the same drop must not spam the log every load.
          const dropKey = `${this.file}\0${typeof id === 'string' ? id : ''}\0${sha256(line)}`;
          if (!loggedShapeDrops.has(dropKey)) {
            if (loggedShapeDrops.size >= MAX_LOGGED_SHAPE_DROPS) loggedShapeDrops.clear();
            loggedShapeDrops.add(dropKey);
            console.error(`bounty ledger ${this.file}: dropping a line that is not a claim record this store writes${typeof id === 'string' ? ` (claimId ${id.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 64)})` : ''}`);
          }
          continue;
        }
        // The log appends, so the last line for an id is its state, unless it is older than the
        // state already read: a cross-process interleave must not resurrect pending over paid.
        // At equal timestamps paid beats rejected and a terminal state beats pending, matching the
        // salvage path: two processes writing in the same millisecond must not reopen the
        // double-pay window by appending pending after paid.
        if (typeof (c as { payMicro?: unknown }).payMicro === 'number') c.payMicro = String((c as { payMicro?: unknown }).payMicro);
        const existing = this.claims.get(c.claimId);
        // A terminal state is never replaced by pending, whatever the timestamps: a
        // future-dated pending line (the other process's clock ahead, or a corrupt but
        // parseable line) must not resurrect a paid/rejected claim and reopen double-pay.
        // Paid likewise never yields to rejected. Otherwise the later line wins.
        const rank = (s: string): number => s === 'paid' ? 2 : s === 'rejected' ? 1 : 0;
        if (!existing || rank(c.state) > rank(existing.state) ||
            (rank(c.state) === rank(existing.state) && c.updatedAt >= existing.updatedAt)) {
          this.claims.set(c.claimId, c);
        }
      } catch {
        // A torn prefix with the next record glued onto it (the other process appended before this
        // load could end the torn line): salvage the record itself instead of losing it. Try every
        // object start after the torn prefix, so the salvage does not depend on the glued record
        // serialising claimId first (another writer or version may order its keys differently).
        let attempts = 0;
        let unknownAttempts = 0;
        for (let at = line.indexOf('{', 1); at > 0 && (attempts < 128 || unknownAttempts < 128); at = line.indexOf('{', at + 1)) {
          // A suffix longer than any record this store writes cannot be the glued record; skip
          // parsing it and keep looking at later starts, whose suffixes are shorter.
          if (line.length - at > MAX_SALVAGE_SUFFIX) continue;
          // Only a start that could open a record this store writes spends an attempt: braces
          // inside a torn report string (a pasted JSON blob can hold hundreds) must not exhaust
          // the budget before the glued record itself is reached.
          const knownKey = /^\{\s*"(?:claimId|bountyId|state|payoutWallet|leaseId|wallet|report|url|reason|homeId|txHash|payoutTx|payMicro|period|periodStart|tokenHash|createdAt|updatedAt)"\s*:/.test(line.slice(at, at + 64));
          if (knownKey) {
            if (attempts >= 128) continue;
            attempts++;
          } else {
            if (!/^\{\s*"[^"]+"\s*:/.test(line.slice(at, at + 64)) || unknownAttempts >= 128) continue;
            unknownAttempts++;
          }
          try {
            const c: unknown = JSON.parse(line.slice(at));
            // Shape-check before accepting: an inner object with a string claimId is not a
            // record. A slice that fails the check is not the record start either, so keep
            // looking at later object starts instead of giving up on the line.
            if (isClaimRecord(c)) {
              if (typeof (c as { payMicro?: unknown }).payMicro === 'number') c.payMicro = String((c as { payMicro?: unknown }).payMicro);
              // A torn line is processed last, so an older glued state must not resurrect over a
              // newer recorded state (e.g. pending over paid) and reopen a double-pay window.
              const existing = this.claims.get(c.claimId);
              const rank = (s: string): number => s === 'paid' ? 2 : s === 'rejected' ? 1 : 0;
              if (!existing || rank(c.state) > rank(existing.state) ||
                  (rank(c.state) === rank(existing.state) && c.updatedAt >= existing.updatedAt)) this.claims.set(c.claimId, c);
              break;
            }
          } catch {
            // not the record start: keep looking
          }
        }
      }
    }
    // A crash mid-write leaves a last line with no newline: end it only when that tail is a
    // complete record, so the next record gets a line of its own. A partial tail may be the
    // other process mid-append; inserting a newline inside its record would split it into a
    // torn prefix and a suffix that no longer salvages, so leave it and re-read next load.
    const torn = text.length > 0 && !text.endsWith('\n');
    const tail = torn ? text.slice(text.lastIndexOf('\n') + 1) : '';
    let tailComplete = false;
    if (torn) {
      try {
        tailComplete = isClaimRecord(JSON.parse(tail));
      } catch {
        tailComplete = false;
      }
    }
    let repaired = false;
    if (torn && tailComplete) {
      try {
        appendFileSync(this.file, '\n');
        repaired = true;
      } catch {
        // A full or read-only filesystem must not make every later load throw: the torn line is
        // still salvaged above, and the next load retries the repair.
      }
    }
    // A previously read id missing from the loaded claims is lost history however it went
    // missing -- absent entirely, or present only as a line the shape gate dropped (a record
    // shape this store does not recognise, already logged above). Serving it as "no claim"
    // would reopen the slot of a claim that may already be paid, the same outcome the latch
    // exists to refuse, so both latch the vanished refusal.
    if (shrank || prevIds.some((id) => !this.claims.has(id))) this.latchVanished(prevStates);
    // The latch clears only when the restored ledger holds every latched record at no lower
    // state: restoring an older backup in which a paid claim is still pending (or rejected)
    // must not resurrect it as payable.
    if (this.vanished && (this.latchedStates.size > 0
      ? [...this.latchedStates].every(([id, state]) => {
        const c = this.claims.get(id);
        return c !== undefined && stateRank(c.state) >= stateRank(state);
      })
      : this.claims.size > 0)) {
      this.vanished = false;
      this.latchedStates.clear();
      console.error(`bounty ledger ${this.file}: restored ledger holds every previously read record; reads and writes resume`);
    }
    // Count only the bytes actually read (plus that newline), never a fresh stat: a record the other
    // process appended while this load ran is then not counted as read, so the next load sees the
    // size differ and reads it instead of skipping it forever.
    this.readBytes = buf.length + (repaired ? 1 : 0);
    // Record only the pre-read stamp, and only if the file still matches it: a same-size
    // replacement landing between the read and a fresh stat would otherwise lend its stamp
    // to the old records, and the next load would early-return over the replacement.
    let after;
    try {
      after = statSync(this.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.readStamp = '';
      return;
    }
    // An unrepaired torn tail does not force a full re-read of an unchanged file either: the
    // stamp is size, mtime and inode, so the other process completing its append (or any other
    // change) moves the stamp and the next load re-reads; only an unchanged file early-returns.
    this.readStamp = after.size === this.readBytes && `${after.size}:${after.mtimeMs}:${after.ino}` === stamp ? stamp : '';
  }

  private append(c: BountyClaim): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    // A torn partial tail (a crash mid-write by the other process) has no newline: end it
    // before this record, so the fragment stays a line of its own and this record is not glued
    // onto it and lost to salvage. The prefix is part of `line`, so the readBytes accounting
    // below counts it too.
    let prefix = '';
    try {
      const st = statSync(this.file);
      if (!st.isFile()) throw new Error(`bounty ledger ${this.file} is not a regular file`);
      // The same refusal when the ledger was truncated or replaced by a shorter file after
      // the caller's load: appending would record this claim over the lost history.
      if (st.isFile() && this.readBytes > 0 && st.size < this.readBytes) {
        this.latchVanished();
        throw this.vanishedError();
      }
      if (st.isFile() && st.size > 0) {
        const fd = openSync(this.file, 'r');
        try {
          const last = Buffer.alloc(1);
          if (readSync(fd, last, 0, 1, st.size - 1) === 1 && last[0] !== 0x0a) prefix = '\n';
        } finally {
          closeSync(fd);
        }
      }
    } catch (e) {
      // No file yet: no tail to end, unless this store already read history from it -- then
      // the ledger vanished between the caller's load and this append, and recreating a
      // one-record file would bury the lost history the latch exists to refuse. Anything
      // else fails closed here rather than gluing this record onto a tail that could not
      // be checked.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      if (this.readBytes > 0 || this.claims.size > 0 || this.latchedStates.size > 0) {
        this.latchVanished();
        throw this.vanishedError();
      }
    }
    const line = prefix + JSON.stringify(c) + '\n';
    appendFileSync(this.file, line, { mode: 0o600 });
    // Advance only by the bytes written here, for the same reason: a record the other process
    // appended after the load that preceded this append stays uncounted and is read next time.
    // Invariant: readBytes is bytes this process has consumed, and every caller loads before it
    // appends; reached without a load it would undercount and the next load would re-read (the
    // safe direction), never skip.
    this.readBytes += Buffer.byteLength(line);
    this.readStamp = '';
  }

  add(bountyId: BountyId, c: NewClaim, token: string, terms?: ClaimTerms): BountyClaim {
    this.load();
    this.assertNotVanished();
    const t = this.now();
    const claim: BountyClaim = { claimId: randomBytes(16).toString('hex'), bountyId, state: 'pending', ...c, ...terms, tokenHash: sha256(token), createdAt: t, updatedAt: t };
    // Append first: if the write throws, no phantom claim stays visible in this process.
    this.append(claim);
    this.claims.set(claim.claimId, claim);
    return { ...claim };
  }

  get(id: string): BountyClaim | undefined {
    this.load();
    this.assertNotVanished();
    const c = this.claims.get(id);
    return c ? { ...c } : undefined;
  }

  all(): BountyClaim[] {
    this.load();
    this.assertNotVanished();
    return [...this.claims.values()].map((c) => ({ ...c }));
  }

  forBounty(id: BountyId): BountyClaim[] {
    return this.all().filter((c) => c.bountyId === id);
  }

  /** The claims that are pending or paid: each holds its place. */
  liveFor(id: BountyId): BountyClaim[] {
    return this.forBounty(id).filter((c) => c.state !== 'rejected');
  }

  /** The claims marked paid, oldest first. */
  paidFor(id: BountyId): BountyClaim[] {
    return this.forBounty(id).filter((c) => c.state === 'paid').sort((a, b) => a.createdAt - b.createdAt);
  }

  tokenOk(id: string, token: string | undefined): boolean {
    this.load();
    this.assertNotVanished();
    const c = this.claims.get(id);
    if (!c || typeof token !== 'string') return false;
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(c.tokenHash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Why a claim cannot be marked paid, or undefined when it can. Ask before sending the money. */
  whyNotPayable(id: string): string | undefined {
    const c = this.get(id);
    if (!c) return `no claim ${id}`;
    if (c.state !== 'pending') return `claim ${id} is ${c.state}, not pending`;
    const paid = this.paidFor(c.bountyId);
    const b = this.lookup(c.bountyId);
    if (b && isRecurring(b)) {
      if (c.period === undefined || c.periodStart === undefined) return `claim ${id} names no period`;
      const refusal = recurringRefusal(b, paid, { period: c.period, periodStart: c.periodStart, payoutWallet: c.payoutWallet, homeId: c.homeId, ...(c.payMicro !== undefined ? { payMicro: c.payMicro } : {}) });
      if (refusal) return `${refusal}: bounty ${b.id} pays ${b.recurring.takersPerPeriod} a period, a wallet once a period, for ${b.recurring.maxPeriods} periods and at most ${Number(b.recurring.capMicro) / 1e6} USDC`;
      if (proofReused(this.all().filter((x) => x.state === 'paid'), c)) return 'proof_already_used: another paid claim has the same proof';
      return undefined;
    }
    if (b && paid.length >= slotsOf(b)) return `bounty ${c.bountyId} was already paid to claim ${paid.map((p) => p.claimId).join(', ')}`;
    if (paid.some((p) => p.payoutWallet === c.payoutWallet)) return `bounty ${c.bountyId} was already paid to wallet ${c.payoutWallet}`;
    return undefined;
  }

  /** Marks a pending claim paid with its payout tx. Throws when whyNotPayable gives a reason. */
  markPaid(id: string, payoutTx: string): BountyClaim {
    const refusal = this.whyNotPayable(id);
    if (refusal !== undefined) throw new Error(refusal);
    if (!TX.test(payoutTx)) throw new Error('payoutTx must be a 0x transaction hash');
    const c = this.claims.get(id)!;
    const tx = payoutTx.toLowerCase();
    // Last week's hash pasted again for the same wallet: this week's payout was not recorded, or not sent.
    if (c.periodStart !== undefined && this.all().some((x) => x.payoutTx === tx && x.payoutWallet === c.payoutWallet)) {
      throw new Error(`that payout transaction already paid wallet ${c.payoutWallet} for another claim`);
    }
    return this.set({ ...c, state: 'paid', payoutTx: tx });
  }

  reject(id: string, reason: string): BountyClaim {
    this.load();
    this.assertNotVanished();
    const c = this.claims.get(id);
    if (!c) throw new Error(`no claim ${id}`);
    if (c.state !== 'pending') throw new Error(`claim ${id} is ${c.state}, not pending`);
    return this.set({ ...c, state: 'rejected', reason: reason.slice(0, 500) });
  }

  private set(c: BountyClaim): BountyClaim {
    this.load();
    this.assertNotVanished();
    // The snapshot c was taken before this load: another process may have moved the claim to a
    // terminal state since, and appending the stale snapshot would overwrite that record (a paid
    // claim resurrected as rejected, or a rejected one paid). Re-validate pending against the
    // freshly loaded record, build the transition from it, and check again after now() so a
    // terminal record landing in between is seen before the append.
    const fresh = (): BountyClaim => {
      const current = this.claims.get(c.claimId);
      if (!current) throw new Error(`no claim ${c.claimId}`);
      if (current.state !== 'pending') throw new Error(`claim ${c.claimId} is ${current.state}, not pending`);
      return current;
    };
    fresh();
    const t = this.now();
    this.load();
    this.assertNotVanished();
    const current = fresh();
    // Never stamp the transition older than the record it replaces: a pending record dated
    // ahead of this process's clock (the other process's clock ahead) would otherwise win the
    // merge on the next reload and silently revert this paid/rejected transition to pending.
    const updatedAt = Math.max(t, current.updatedAt);
    const next = { ...current, state: c.state, ...(c.payoutTx !== undefined ? { payoutTx: c.payoutTx } : {}), ...(c.reason !== undefined ? { reason: c.reason } : {}), updatedAt };
    this.append(next);
    this.claims.set(next.claimId, next);
    return { ...next };
  }
}

export type BountyStatus = 'open' | 'taken' | 'closed' | 'not_open';

export function bountyStatus(store: BountyStore, b: Bounty, opensAt: number, now: number): BountyStatus {
  if (store.paidFor(b.id).length >= slotsOf(b)) return 'taken';
  if (now < opensAt) return 'not_open';
  if (now >= opensAt + BOUNTY_DAYS * 86_400_000) return 'closed';
  return 'open';
}

/** What GET /v1/bounties shows of a bounty: never a claim's report, wallet or lease. */
export function publicBounty(store: BountyStore, b: Bounty, opensAt: number, now: number): Record<string, unknown> {
  const paid = store.paidFor(b.id);
  const slots = slotsOf(b);
  return {
    id: b.id,
    title: b.title,
    payUsdc: (Number(b.payMicro) / 1e6).toFixed(2),
    summary: b.summary,
    proof: ['payoutWallet', ...b.proof],
    checks: b.checks,
    status: bountyStatus(store, b, opensAt, now),
    pendingClaims: store.forBounty(b.id).filter((c) => c.state === 'pending').length,
    slots,
    slotsLeft: Math.max(0, slots - paid.length),
    ...(paid[0]?.payoutTx ? { payoutTx: paid[0].payoutTx } : {}),
    payoutTxs: paid.flatMap((c) => (c.payoutTx ? [c.payoutTx] : [])),
    claim: `/v1/bounties/${b.id}/claims`,
  };
}

/** What the claimer reads back with its token. */
export function ownerClaim(c: BountyClaim): Record<string, unknown> {
  return {
    claimId: c.claimId,
    bountyId: c.bountyId,
    state: c.state,
    payoutWallet: c.payoutWallet,
    createdAt: c.createdAt,
    ...(c.period !== undefined ? { period: c.period } : {}),
    ...(c.payoutTx ? { payoutTx: c.payoutTx } : {}),
    ...(c.reason ? { reason: c.reason } : {}),
  };
}

/** `charter-door bounties list | show <claimId> | paid <claimId> <payoutTx> | reject <claimId> <reason...>`. `check` is in bounty-check.ts: it reads the network. */
export function bountiesCommand(args: string[], env: NodeJS.ProcessEnv, now: () => number, out: (m: string) => void): number {
  const usage = (): number => {
    out('usage: charter-door bounties list | bounties show <claimId> | bounties check <claimId> | bounties paid <claimId> <payoutTx> | bounties reject <claimId> <reason>');
    return 2;
  };
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
  const store = new BountyStore(join(dataDir, BOUNTY_CLAIMS_FILE), now);
  const [verb, id, ...rest] = args;
  try {
    if (verb === 'list' && args.length === 1) {
      const all = store.all().sort((a, b) => a.createdAt - b.createdAt);
      out(all.length ? all.map((c) => `${c.claimId} ${c.bountyId} ${c.state} lease ${c.leaseId} to ${c.payoutWallet} ${new Date(c.createdAt).toISOString()}${c.period !== undefined ? ` period ${c.period}` : ''}`).join('\n') : 'no claims');
      return 0;
    }
    if (verb === 'show' && id && args.length === 2) {
      const c = store.get(id);
      if (!c) return (out(`no claim ${id}`), 1);
      const { tokenHash: _t, ...rest2 } = c;
      out(JSON.stringify(rest2, null, 2));
      return 0;
    }
    if (verb === 'paid' && id && rest.length === 1) {
      const c = store.markPaid(id, rest[0]!);
      out(`paid ${c.claimId} (${c.bountyId}) with ${c.payoutTx}`);
      return 0;
    }
    if (verb === 'reject' && id && rest.length >= 1) {
      const c = store.reject(id, rest.join(' '));
      out(`rejected ${c.claimId} (${c.bountyId}): ${c.reason}`);
      return 0;
    }
  } catch (e) {
    out(e instanceof Error ? e.message : String(e));
    return 1;
  }
  return usage();
}
