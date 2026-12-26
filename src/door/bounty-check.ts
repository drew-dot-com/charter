import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isAddress } from 'viem';
import { BOUNTY_CLAIMS_FILE, BountyStore, bountyById } from './bounties.js';
import { DoorLedger, LEDGER_FILE, type DoorLease } from './ledger.js';
import { leaseRefOf, RECEIPT_PREFIX, verifyReceipt, type Receipt, type SignedReceipt } from './receipts.js';
import { isRecurring, NETWORK_DAY_HOURS, NETWORK_GOOD_DAYS, NETWORK_SIGN_HOURS, NETWORK_TARGETS, paidHoursBetween } from './recurring.js';
import { safeFetch } from './safe-fetch.js';

export { NETWORK_TARGETS };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A week's file: six lines an hour with its receipts is about 80 KB. */
const MAX_FILE_BYTES = 1_000_000;
const MAX_DAYS = 14;
const LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (\S+) (\d{3}|ERR) (\d{1,7})$/;

export interface NetworkCheck {
  ok: boolean;
  goodDays: number;
  /** One line each, in the checker's own words: nothing from the stranger's file is repeated. */
  problems: string[];
}

/** What is wrong with one day, or the day of the period it covers. */
async function checkDay(entry: unknown, ctx: { periodStart: number; leaseIds: string[]; signer: string }): Promise<{ day: number } | { problem: string }> {
  const { log, receipt: signed } = (typeof entry === 'object' && entry !== null ? entry : {}) as { log?: unknown; receipt?: SignedReceipt };
  if (typeof log !== 'string' || typeof signed !== 'object' || signed === null) return { problem: 'needs a log and a receipt' };
  if (!(await verifyReceipt(signed))) return { problem: 'the receipt does not verify' };
  if (signed.signer.toLowerCase() !== ctx.signer.toLowerCase()) return { problem: 'the receipt is not signed by the door' };
  // From the signed message, as the docs tell renters to read it.
  const r = JSON.parse(signed.message.slice(RECEIPT_PREFIX.length)) as Receipt;
  if (!ctx.leaseIds.some((id) => leaseRefOf(id) === r.leaseRef)) return { problem: 'the receipt is for a lease that is not this home\'s' };
  if (createHash('sha256').update(log).digest('hex') !== r.sha256) return { problem: 'the log does not match the receipt\'s hash' };

  const seen = new Map<number, Set<string>>();
  let day: number | undefined;
  let last = 0;
  const lines = log.split('\n').map((l) => l.trimEnd());
  for (const [i, line] of lines.entries()) {
    if (line === '') continue;
    const m = LINE.exec(line);
    const at = m ? Date.parse(m[1]!) : NaN;
    if (!m || !Number.isFinite(at) || !(NETWORK_TARGETS as readonly string[]).includes(m[2]!)) return { problem: `line ${i + 1} is not "<ISO time> <name> <status> <ms>"` };
    const d = Math.floor((at - ctx.periodStart) / DAY_MS);
    if (day !== undefined && d !== day) return { problem: `line ${i + 1} is from another day` };
    day = d;
    last = Math.max(last, at);
    const hour = Math.floor(at / HOUR_MS);
    seen.set(hour, (seen.get(hour) ?? new Set()).add(m[2]!));
  }
  if (day === undefined) return { problem: 'the log is empty' };
  const end = ctx.periodStart + (day + 1) * DAY_MS;
  if (r.at < last) return { problem: 'the receipt was signed before its last line' };
  if (r.at > end + NETWORK_SIGN_HOURS * HOUR_MS) return { problem: `the receipt was signed later than ${NETWORK_SIGN_HOURS} hours after the day` };
  const hours = [...seen.values()].filter((s) => s.size === NETWORK_TARGETS.length).length;
  if (hours < NETWORK_DAY_HOURS) return { problem: `covers ${hours} of 24 hours, needs ${NETWORK_DAY_HOURS}` };
  return { day };
}

/**
 * Checks a network-week file. The door's receipts fix each day's log soon after that day, from this home's lease,
 * so a week cannot be written up at its end. They do not prove the numbers in it are true.
 */
export async function checkNetworkWeek(doc: unknown, ctx: { periodStart: number; leaseIds: string[]; signer: string; periodDays?: number }): Promise<NetworkCheck> {
  const days = typeof doc === 'object' && doc !== null ? (doc as { days?: unknown }).days : undefined;
  if (!Array.isArray(days)) return { ok: false, goodDays: 0, problems: ['the file is not {"days":[...]}'] };
  const problems: string[] = days.length > MAX_DAYS ? [`only the first ${MAX_DAYS} days were read`] : [];
  const good = new Set<number>();
  for (const [i, entry] of days.slice(0, MAX_DAYS).entries()) {
    const r = await checkDay(entry, ctx);
    if ('problem' in r) problems.push(`day ${i + 1}: ${r.problem}`);
    else if (r.day < 0 || r.day >= (ctx.periodDays ?? 7)) problems.push(`day ${i + 1}: is outside the period`);
    else if (good.has(r.day)) problems.push(`day ${i + 1}: repeats a day`);
    else good.add(r.day);
  }
  if (good.size < NETWORK_GOOD_DAYS) problems.push(`${good.size} good days, needs ${NETWORK_GOOD_DAYS}`);
  return { ok: good.size >= NETWORK_GOOD_DAYS, goodDays: good.size, problems };
}

/** The most of a door answer read for its receipt signer: one address, never megabytes. */
const MAX_DOOR_BYTES = 64 * 1024;

/** `res`'s text up to `cap` bytes, read a chunk at a time instead of buffered whole; `over` past the cap, reader cancelled. */
async function answerText(res: Response, cap: number): Promise<{ text: string; over: boolean; unreadable?: boolean }> {
  const declaredText = res.headers.get('content-length')?.trim() ?? '';
  const declared = /^\d+$/.test(declaredText) ? BigInt(declaredText) : null;
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  const identity = !encoding || encoding.split(',').every((part) => part.trim() === 'identity');
  if (identity && declared !== null && declared > BigInt(cap)) {
    await Promise.race([
      res.body?.cancel().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, 250); }),
    ]);
    return { text: '', over: true };
  }
  if (!res.body) return { text: '', over: false };
  // A BYOB reader bounds each read itself, so one oversized chunk is
  // never pulled whole. A default reader ignores the view and would
  // return the next queued chunk whole, so a body without BYOB is
  // refused unread instead of counted after the pull.
  let reader: {
    read(view?: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  try {
    reader = res.body.getReader({ mode: 'byob' }) as typeof reader;
  } catch {
    await Promise.race([res.body.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
    return { text: '', over: false, unreadable: true };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let empty = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(Math.min(64 * 1024, cap - size + 1)));
      if (done) break;
      if (value.length === 0) {
        // Empty reads resolve in microtasks: yield so timers run, and
        // bound them so an endless-empty body fails instead of spinning.
        if (++empty > 100) {
          await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
          return { text: '', over: false, unreadable: true };
        }
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        continue;
      }
      empty = 0;

      if (size + value.length > cap) {
        const keep = Uint8Array.from(value.subarray(0, cap - size));
        if (keep.length) chunks.push(keep);
        await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
        return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: true };
      }
      size += value.length;
      // Copy: retaining the view would pin its whole read buffer.
      chunks.push(Uint8Array.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  // TextDecoder strips a leading BOM, as res.json() did; Buffer.toString keeps it.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: false };
}

export interface CheckDeps {
  fetchText: (url: string) => Promise<string>;
  /** The address the door signs receipts with. */
  signer: () => Promise<string>;
}

export const liveCheckDeps: CheckDeps = {
  fetchText: async (url) => {
    const r = await safeFetch(url, { maxBytes: MAX_FILE_BYTES, timeoutMs: 30_000 });
    if (r.status !== 200) throw new Error(`answered ${r.status}`);
    return r.text();
  },
  signer: async () => {
    let r: Response;
    try {
      r = await fetch('https://charterhome.dev/v1/door', { signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new Error(timedOut ? 'the door timed out when asked for its receipt signer' : 'the door could not be reached for its receipt signer');
    }
    if (!r.ok) {
      await Promise.race([
        r.body?.cancel().catch(() => undefined),
        new Promise((resolve) => { setTimeout(resolve, 250); }),
      ]);
      throw new Error(`the door answered ${r.status} when asked for its receipt signer`);
    }
    let answer: { text: string; over: boolean; unreadable?: boolean };
    try {
      answer = await answerText(r, MAX_DOOR_BYTES);
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new Error(timedOut ? 'the door timed out when asked for its receipt signer' : 'the door could not be reached for its receipt signer');
    }
    if (answer.unreadable) throw new Error('the door answer could not be read within bounds when asked for its receipt signer');
    if (answer.over) throw new Error('the door answered past the receipt-signer cap');
    let receiptSigner: unknown;
    try {
      receiptSigner = (JSON.parse(answer.text) as { receiptSigner?: unknown }).receiptSigner;
    } catch {
      throw new Error('the door answered with no readable receipt signer');
    }
    if (typeof receiptSigner !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(receiptSigner.trim()) || /^0x0{40}$/i.test(receiptSigner.trim()))
      throw new Error('the door names no receipt signer');
    // A mixed-case signer must carry a valid EIP-55 checksum; an
    // all-lower/all-upper spelling carries none and is accepted as before.
    const spelled = receiptSigner.trim();
    const hex = spelled.slice(2);
    const checksummed = hex !== hex.toLowerCase() && hex !== hex.toUpperCase();
    if (checksummed && !isAddress(spelled, { strict: true })) throw new Error('the door names no receipt signer');
    return receiptSigner.trim().toLowerCase();
  },
};

/** `charter-door bounties check <claimId>`: run before paying. Moves and records nothing. 0 when nothing the door can check is against paying. */
export async function bountyCheckCommand(args: string[], env: NodeJS.ProcessEnv, deps: CheckDeps, out: (m: string) => void): Promise<number> {
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
  if (args.length !== 1) return (out('usage: charter-door bounties check <claimId>'), 2);
  const store = new BountyStore(join(dataDir, BOUNTY_CLAIMS_FILE), Date.now);
  const c = store.get(args[0]!);
  const b = c && bountyById(c.bountyId);
  if (!c || !b) return (out(`no claim ${args[0]}`), 1);
  const fail = (why: string): number => (out(`FAIL: ${why}`), 1);

  const ledger = new DoorLedger(join(dataDir, LEDGER_FILE));
  const leases = ledger.all();
  const lease = leases.find((l) => l.leaseId === c.leaseId);
  const ours: DoorLease[] = lease?.homeId ? leases.filter((l) => l.homeId === lease.homeId && l.payer?.toLowerCase() === c.payoutWallet) : [];
  if (lease) {
    out(`host ${lease.offer.hostId.slice(0, 8)}, rent ${(Number(lease.offer.tickPrice) / 1e6).toFixed(4)} USDC an hour before the door's fee`);
    if (lease.offer.payTo.toLowerCase() === c.payoutWallet) out('WARNING: the claimer is paid by this host, so its rent went back to itself');
  }
  if (isRecurring(b) && lease?.homeId && c.periodStart !== undefined) {
    const end = c.periodStart + b.recurring.periodDays * DAY_MS;
    out(`period ${c.period}, ${new Date(c.periodStart).toISOString()} to ${new Date(end).toISOString()}: ${paidHoursBetween(ours, lease.homeId, c.payoutWallet, c.periodStart, end, (id, from, to) => ledger.ticksSettledIn(id, from, to))} paid hours`);
  }
  const refusal = store.whyNotPayable(c.claimId);
  if (refusal !== undefined) return fail(refusal);
  const pay = `pay ${(Number(c.payMicro ?? b.payMicro) / 1e6).toFixed(2)} USDC to ${c.payoutWallet}`;

  if (b.id === 'network-week' && c.url !== undefined && c.periodStart !== undefined) {
    let r: NetworkCheck;
    try {
      const [text, signer] = await Promise.all([deps.fetchText(c.url), deps.signer()]);
      r = await checkNetworkWeek(JSON.parse(text), { periodStart: c.periodStart, leaseIds: ours.map((l) => l.leaseId), signer });
    } catch (e) {
      return fail(`the file could not be checked: ${e instanceof SyntaxError ? 'not JSON' : e instanceof Error ? e.message : String(e)}`);
    }
    for (const p of r.problems) out(`  ${p}`);
    if (!r.ok) return fail(`${r.goodDays} good days`);
    out(`PASS: ${pay}`);
    return 0;
  }
  out(`READ IT: the limits allow it (${pay}), but a person must check the proof: charter-door bounties show ${c.claimId}\n  ${b.checks}`);
  return 0;
}
