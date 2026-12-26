import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import type { ChannelConfig, ClientEvmSigner } from '@x402/evm';
import { BatchSettlementEvmScheme, computeChannelId, readChannelBalanceAndTotalClaimed } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { wrapFetchWithPayment, x402Client, type PaymentRequirements } from '@x402/fetch';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { signDoorRequest } from '../door-auth.js';
import { DeadlinePassedError, MIN_SEND_MS, SendTimeoutError } from '../errors.js';
import { HostError, type HostApi, type OpenResult, type OutputPart, type TickResult } from '../tenant/host-api.js';
import type { JobSpec, Lease, Micro, Offer } from '../types.js';
import { BASE_USDC } from '../x402/seller.js';
import type { DoorChannel } from './channel-chain.js';
import type { HostQueue } from './host-queue.js';
import type { CoreShadow, DepositCore, RangesCore, RiskCore } from './core-shadow.js';
import type { RiskQuestion } from './risk-rule.js';
import { depositAnswerText, depositFields, type DepositAnswer, type DepositQuestion } from './deposit-rule.js';
import { rangeAnswerText, type RangeQuestion } from './tick-range-rule.js';
import { TickRanges, type RangeCheck, type TickId, type TickVoucher } from './tick-ranges.js';
import { tickVoucher, type TickAnswer } from './tick-voucher.js';

/** The only network the door pays hosts on. */
export const DOOR_NETWORK = 'eip155:8453' as const;
/** The longest channel `withdrawDelay` the door accepts from a host: its deposit is never locked past a day. */
export const MAX_WITHDRAW_DELAY_SECONDS = 86_400;
/**
 * The longest `maxTimeoutSeconds` the door accepts from a host (the door's own seller's MAX_TIMEOUT_SECONDS). It
 * sets a deposit's validBefore, so a host cannot hold a deposit pending, and its lapse, for hours.
 */
export const DOOR_MAX_TIMEOUT_SECONDS = 300;
/** A host call's default time limit. */
export const HOST_TIMEOUT_MS = 30_000;
/** A tick that carries a deposit: the facilitator puts the deposit on chain before the host answers. */
export const DEPOSIT_TICK_TIMEOUT_MS = 60_000;
/** The most output parts the door reads of one lease (171 parts of 48 KiB: 8 MiB, the host's own output bound). */
export const MAX_OUTPUT_PARTS = 171;
/** A pending deposit is checked against the chain at most this often per host. */
export const PENDING_CHECK_MS = 15_000;

const HOST_ID = /^[0-9a-f]{64}$/;

/** Kind 3's question for one host, and the door's own answer to it (src/door/deposit-rule.ts). */
export interface DepositRuling {
  question: DepositQuestion;
  answer: DepositAnswer;
  /** Kind 11's question about the two totals in `question` (src/door/risk-rule.ts). */
  risk?: RiskQuestion;
}

/**
 * How much the door may deposit into this host's channel now, in micro-USDC, or `'over_cap'`: none. `ruling`, when there
 * is one (capitalAllocator), gives the question behind that number, for charter-core's kind 3; undefined for a host that
 * gets nothing without a question (unknown or dropped).
 */
export type DepositFor = ((hostId: string) => bigint | 'over_cap') & { ruling?: (hostId: string) => DepositRuling | undefined };

/** The door's capital cap leaves nothing, or less than the channel needs, to deposit into this host's channel. Nothing was signed. */
export class CapitalCapError extends Error {
  constructor(readonly hostId: string) {
    super(`no capital for host ${hostId}`);
    this.name = 'CapitalCapError';
  }
}

/** A host's 402 asked for something other than the one payment the door makes it. Nothing was signed. */
export class UnexpectedPaymentError extends Error {
  constructor() {
    super('unexpected_payment');
    this.name = 'UnexpectedPaymentError';
  }
}

/**
 * The host answered a voucher of this call by asking for payment again, and the door would not pay twice: the host
 * may still claim the voucher it was sent, so the tick is booked at its whole price and is the host's failure.
 */
export class VoucherKeptError extends UnexpectedPaymentError {
  constructor() {
    super();
    this.name = 'VoucherKeptError';
  }
}

/**
 * A tick that carried a deposit got no answer in time. It may have been paid, like any SendTimeoutError, but the
 * wait was the deposit landing on chain: the door does not count it against the host.
 */
export class DepositTimeoutError extends SendTimeoutError {
  constructor() {
    super();
    this.name = 'DepositTimeoutError';
  }
}

/**
 * A deposit the door signed for this host is not yet in its channel record (no settle confirmed it). Signing
 * another would deposit twice; nothing was sent. Cleared when the record shows it, or by `clearPendingDeposit`.
 */
export class DepositPendingError extends Error {
  constructor(readonly hostId: string) {
    super(`a deposit for host ${hostId} is unconfirmed`);
    this.name = 'DepositPendingError';
  }
}

/** This tick was already signed for and its price is used up, by a voucher the host was charged for or claimed. Nothing more was signed. */
export class TickAlreadyPaidError extends Error {
  constructor() {
    super('already_paid');
    this.name = 'TickAlreadyPaidError';
  }
}

/**
 * The door could not check a voucher, so it signed none: `charter-core` in charge gave no answer, or another number, or
 * a record could not be read or written. The door's own fault: nothing was paid, and the tick may be tried again.
 */
export class NotCheckedError extends Error {
  constructor() {
    super('voucher not checked');
    this.name = 'NotCheckedError';
  }
}

/**
 * A check of the door's gave no yes after a voucher of this call had gone out: the host has that voucher and may claim it, so
 * the tick is booked in full and the host answers for it, as for any payment it was sent and did not honour.
 */
class SentUncheckedError extends UnexpectedPaymentError {}

/** What `paidFetch` tells its caller while a call runs, and which tick the call is for. */
export interface TickCall {
  /** Which tick a call pays. Unset: every call is a tick of its own. */
  tick?: () => TickId;
  /** `charter-core` in charge is being waited for on this tick (true), or no longer (false); `yes`: it allowed what was asked. */
  onChecking?: (tick: TickId, checking: boolean, yes?: boolean) => void;
  /** A voucher for this tick is leaving the door: from here on no wait of the door's own makes the call cost nothing. */
  onSent?: (tick: TickId) => void;
}

export interface DoorPayer {
  address: `0x${string}`;
  /** Signs door requests (`signDoorRequest`) and, as the channel's payer, deposits and vouchers. */
  account: LocalAccount;
  /**
   * fetch that pays one host's 402 for one tick at most `tickPrice`, from that host's channel, and nothing else.
   * `onDeposit` is called when a payment it signs carries a deposit; `onVoucher` is called with the channel id and
   * cumulative `maxClaimableAmount` whenever a voucher is signed, before the paid request is sent; `onUnanswered`
   * is called when a signed payment was sent and no answer came back. A caller that books spend from `onVoucher`
   * must treat a signed voucher as possibly delivered: a transport failure after signing is indistinguishable
   * from the host pocketing the voucher and then dropping the connection.
   */
  paidFetch(
    offer: Offer,
    tickPrice: Micro,
    onDeposit?: () => void,
    onVoucher?: (channelId: string, maxClaimable: bigint) => void,
    onUnanswered?: () => void,
    call?: TickCall,
  ): typeof fetch;
  /** What the door's channel records say this host has charged so far, summed over its channels. */
  charged(hostId: string): Promise<bigint>;
  /** `charged`, read synchronously: for the capital allocator, which answers at once. */
  chargedNow(hostId: string): bigint;
  /** Forget an unconfirmed deposit for this host (after the door resyncs its channel from chain). */
  clearPendingDeposit(hostId: string): void;
  /**
   * With a chain reader: brings every channel record of every host up to the chain (balance, claimed, and a
   * charged amount at least what was claimed) and clears the pending deposits the chain shows. The door runs
   * it at boot, so a deposit or a settle whose answer was lost before a restart is not paid twice.
   */
  resyncAll(): Promise<void>;
  /** The door's channels to this host whose config it kept (every channel a payment of this door opened). */
  channels(hostId: string): Promise<DoorChannel[]>;
  /** The channel the host's pinned config names: set by the door's first deposit to it, undefined before. */
  pinnedChannel(hostId: string): Promise<string | undefined>;
  /** Channels of this host the door asked to withdraw: `paidFetch` refuses them (CapitalCapError) until cleared. */
  withdrawing(hostId: string): Promise<string[]>;
  /** The reaper asked to withdraw this channel. Kept on disk. */
  markWithdrawing(hostId: string, channelId: string): Promise<void>;
  /** The withdrawal is finalized and the record resynced: the channel may be paid through again. */
  clearWithdrawing(hostId: string, channelId: string): Promise<void>;
  /** Brings one channel record up to the chain, as resyncAll does. Nothing without a chain reader. */
  resync(hostId: string, channelId: string): Promise<void>;
  /**
   * Per channel, the signed-but-unacknowledged excess already booked as spent (`counted-unacked.json` in the
   * host's dir), read synchronously so a restarted door does not book a pocketed voucher a second time when a
   * later recovery settles it. A host dir from before that file existed derives it from `unanswered.json`:
   * the unanswered voucher less what the channel record shows charged is what its tick already booked.
   */
  countedUnacked(hostId: string): Map<string, bigint>;
  /** Writes one channel's booked unacknowledged excess down, as `countedUnacked` reads it back. Synchronous, like `noteUnanswered`. */
  noteCountedUnacked(hostId: string, channelId: string, excess: bigint): void;
}

/** Reads a channel's `[balance, totalClaimed]` on chain (x402BatchSettlement `channels(channelId)`). */
export type ReadContract = NonNullable<ClientEvmSigner['readContract']>;

interface PendingDeposit {
  channelId: string;
  /** The record's balance when the deposit was signed, plus the deposit: what a record that reflects it shows. */
  balanceAfter: bigint;
  /** The deposit's amount. */
  amount: bigint;
  /** The deposit authorization's validBefore (epoch seconds): past it, a deposit not on chain never lands. */
  validBefore?: number;
  /** Epoch ms the chain was last read for it. */
  checkedAt?: number;
}

const sameAddress = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * One tick, as the door pays it: batch-settlement on Base in USDC to the offer's payTo, for at most the
 * snapshotted price (and above zero: a host's price cut reaches open leases, a rise never does), with a
 * maxTimeoutSeconds of at most DOOR_MAX_TIMEOUT_SECONDS.
 */
function isTheTick(r: PaymentRequirements, payTo: string, tickPrice: Micro): boolean {
  const extra = (r.extra ?? {}) as Record<string, unknown>;
  const delay = extra.withdrawDelay;
  const method = extra.assetTransferMethod;
  const amount = typeof r.amount === 'string' && /^\d+$/.test(r.amount) ? BigInt(r.amount) : 0n;
  return (
    r.scheme === 'batch-settlement' &&
    r.network === DOOR_NETWORK &&
    sameAddress(r.asset, BASE_USDC) &&
    sameAddress(r.payTo, payTo) &&
    amount > 0n && amount <= tickPrice &&
    // Absent, the client uses the library's floor; present, a host may not lock the door's deposit past a day.
    (delay === undefined || (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 && delay <= MAX_WITHDRAW_DELAY_SECONDS)) &&
    // The door deposits by EIP-3009 only, as it is paid: no Permit2 approvals.
    (method === undefined || method === 'eip3009') &&
    Number.isSafeInteger(r.maxTimeoutSeconds) && r.maxTimeoutSeconds > 0 && r.maxTimeoutSeconds <= DOOR_MAX_TIMEOUT_SECONDS
  );
}

/** The door's x402 payment policy for one host's tick: keeps only the requirements `isTheTick` allows. */
export function paysOnly(offer: { payTo: string }, tickPrice: Micro): (version: number, reqs: PaymentRequirements[]) => PaymentRequirements[] {
  return (_version, reqs) => reqs.filter((r) => isTheTick(r, offer.payTo, tickPrice));
}

/** Whether a request already carries an x402 payment (the client's paid resend). */
function carriesPayment(input: RequestInfo | URL, init?: RequestInit): boolean {
  const h = input instanceof Request ? input.headers : new Headers(init?.headers);
  return h.has('payment-signature') || h.has('x-payment');
}

/**
 * What a 402 offers, or undefined when it has no readable PAYMENT-REQUIRED header: that one is left to the
 * client, which refuses it without signing.
 */
function acceptsOf(res: Response): PaymentRequirements[] | undefined {
  const h = res.headers.get('payment-required');
  if (!h) return undefined;
  let accepts: unknown;
  try {
    accepts = (decodePaymentRequiredHeader(h) as { accepts?: unknown }).accepts;
  } catch {
    return undefined;
  }
  return Array.isArray(accepts) ? accepts.filter((r): r is PaymentRequirements => typeof r === 'object' && r !== null) : [];
}

/** The host ids the door holds channel records for (one dir each under `channelDir`). */
async function hostDirs(channelDir: string): Promise<string[]> {
  try {
    return (await readdir(channelDir)).filter((d) => HOST_ID.test(d));
  } catch {
    return [];
  }
}

/** Where the door keeps one host's channel records. */
function hostChannelDir(channelDir: string, hostId: string): string {
  if (!HOST_ID.test(hostId)) throw new Error('hostId must be 64 lowercase hex');
  return join(channelDir, hostId);
}

/** The channel ids the door holds records for under this host's dir (FileClientChannelStorage keeps `client/<channelId>.json`). */
async function channelKeys(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'client'))).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}

/** All channel ids known for this host: client records plus saved configs (covers a lost first deposit before a restart). */
async function resyncKeys(dir: string): Promise<string[]> {
  const keys = new Set(await channelKeys(dir));
  try {
    for (const f of await readdir(configDir(dir))) {
      if (/^0x[0-9a-f]{64}\.json$/.test(f)) keys.add(f.slice(0, -'.json'.length));
    }
  } catch {
    // No config dir yet.
  }
  return [...keys];
}

const amountOf = (v: string | undefined): bigint => (v !== undefined && /^\d+$/.test(v) ? BigInt(v) : 0n);

/** The salt of the door's channel to a host: its hostId, so two hosts sharing a payTo never share a channel. */
export const channelSalt = (hostId: string): `0x${string}` => `0x${hostId}`;

/** Where the door keeps each channel's config (`config/<channelId>.json` in the host's dir): what a withdrawal names on chain. */
const configDir = (dir: string): string => join(dir, 'config');

/**
 * The channel config the door pinned for a host at its first deposit (`pin.json` in the host's dir). A 402 naming
 * another config is refused while the door has capital at risk with that host, so a host cannot make the door
 * open a new channel, and lock a new deposit, on every tick.
 */
interface Pin {
  channelId: string;
  receiver: string;
  receiverAuthorizer: string;
  withdrawDelay: number;
}

const pinFile = (dir: string): string => join(dir, 'pin.json');

function readPin(dir: string): Pin | undefined {
  try {
    return JSON.parse(readFileSync(pinFile(dir), 'utf8')) as Pin;
  } catch {
    return undefined;
  }
}

/** The channels the reaper asked to withdraw (`withdrawing.json` in the host's dir): never paid through until it clears them. */
const withdrawingFile = (dir: string): string => join(dir, 'withdrawing.json');

function readWithdrawing(dir: string): string[] {
  try {
    const ids = JSON.parse(readFileSync(withdrawingFile(dir), 'utf8')) as unknown;
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function writeWithdrawing(dir: string, ids: string[]): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(`${withdrawingFile(dir)}.tmp`, JSON.stringify(ids), { mode: 0o600 });
  await rename(`${withdrawingFile(dir)}.tmp`, withdrawingFile(dir));
}

async function writePin(dir: string, pin: Pin): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(`${pinFile(dir)}.tmp`, JSON.stringify(pin), { mode: 0o600 });
  await rename(`${pinFile(dir)}.tmp`, pinFile(dir));
}

/**
 * Per channel, the highest voucher the door sent and the host never acknowledged in its channel record
 * (`unanswered.json` in the host's dir): no answer at all, or an answer that pocketed it. Its tick was booked
 * as spent then, so the host may say later that it charged it (see `paidFetch`).
 */
const unansweredFile = (dir: string): string => join(dir, 'unanswered.json');

/** Which tick each part of a channel's signed total was signed for (`TickRanges`). */
const rangesFile = (dir: string): string => join(dir, 'ticks.json');

function readUnanswered(dir: string): Record<string, string> {
  try {
    const v = JSON.parse(readFileSync(unansweredFile(dir), 'utf8')) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Synchronous, so the host's next tick reads it whatever else is in flight. */
function noteUnanswered(dir: string, channelId: string, max: bigint): void {
  const all = readUnanswered(dir);
  if (amountOf(all[channelId]) >= max) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${unansweredFile(dir)}.tmp`, JSON.stringify({ ...all, [channelId]: max.toString() }), { mode: 0o600 });
  renameSync(`${unansweredFile(dir)}.tmp`, unansweredFile(dir));
}

const countedUnackedFile = (dir: string): string => join(dir, 'counted-unacked.json');

/** The booked unacknowledged excess per channel, or undefined when none was ever written (a pre-existing host dir). */
function readCountedUnacked(dir: string): Map<string, bigint> | undefined {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(countedUnackedFile(dir), 'utf8')) as unknown;
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  return new Map(Object.entries(v as Record<string, string>).map(([ch, excess]) => [ch.toLowerCase(), amountOf(excess)]));
}

function noteCountedUnacked(dir: string, channelId: string, excess: bigint): void {
  const all = readCountedUnacked(dir) ?? new Map<string, bigint>();
  if (all.get(channelId) === excess) return;
  all.set(channelId, excess);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(Object.fromEntries([...all].map(([ch, e]) => [ch, e.toString()])));
  writeFileSync(`${countedUnackedFile(dir)}.tmp`, body, { mode: 0o600 });
  renameSync(`${countedUnackedFile(dir)}.tmp`, countedUnackedFile(dir));
}

/** Keeps a channel's config the first time a payment carries it. */
async function keepConfig(dir: string, channelId: string, config: unknown): Promise<void> {
  if (!/^0x[0-9a-f]{64}$/.test(channelId) || typeof config !== 'object' || config === null) return;
  const file = join(configDir(dir), `${channelId}.json`);
  try {
    await readFile(file);
    return;
  } catch {
    // Not kept yet.
  }
  await mkdir(configDir(dir), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(config), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

/**
 * The door as an x402 payer of hosts: one Base key, one batch-settlement channel per host, its records on
 * disk under `channelDir/<hostId>` so a restarted door continues each channel's cumulative amount.
 */
export function doorPayer(o: {
  key: `0x${string}`;
  channelDir: string;
  depositFor: DepositFor;
  /** The door's capital at risk with this host (what the caps count): while above 0, the host's pinned channel config holds. */
  atRisk: (hostId: string) => bigint;
  fetch?: typeof fetch;
  /** Called once for each deposit the door signs, with its amount in micro-USDC. */
  onDeposit?: (hostId: string, channelId: string, amount: bigint) => void;
  /**
   * Called once for a signed deposit that can never land: its authorization lapsed and neither the record nor the
   * chain shows it. No money moved, so the door releases it from its capital. A deposit that landed never fires this.
   */
  onDepositLapsed?: (hostId: string, channelId: string, amount: bigint) => void;
  /**
   * Base reads (viem `readContract` on BASE_RPC_URL). With it the batch client rebuilds a lost record and
   * resyncs one a host reports behind from chain and the door's own voucher signature, and a pending deposit
   * is cleared once the chain shows it (or once its authorization has lapsed without it). Without: records
   * only move by the hosts' answers.
   */
  readContract?: ReadContract;
  /** Epoch ms. */
  now?: () => number;
  /** CHARTER_CORE. `inCharge` false: is told each decision on a voucher, and never changes one. True: a voucher is signed only when it gives the same number. */
  core?: Pick<CoreShadow, 'ask' | 'signed'> & Partial<Pick<CoreShadow, 'inCharge' | 'decide' | 'held'>>;
  /**
   * CHARTER_CORE_RANGES. Unset or `inCharge` false: the door's book decides as it did before kind 2 existed, and in shadow
   * charter-core is told each decision, and each one where kind 2 would refuse what the book allows. True: the book decides
   * by kind 2 (`rangeVerdict`), and a voucher is written down as its tick's, and signed, only on its yes to the door's `take`.
   */
  ranges?: RangesCore;
  /**
   * CHARTER_CORE_DEPOSIT. Unset: a deposit is sized by `depositFor` alone, as before kind 3 existed. `inCharge` false: the
   * same, and charter-core is told each deposit decision. True: a deposit is signed only on its yes to the door's own `give`.
   */
  deposits?: DepositCore;
  /**
   * CHARTER_CORE_CAPITAL. Unset: the totals a deposit is weighed by are the door's own sums. `inCharge` false: the same, and
   * charter-core is told them. True: a deposit is signed only on its yes to both totals, before kind 3 is asked about them.
   */
  risks?: RiskCore;
}): DoorPayer {
  const account = privateKeyToAccount(o.key);
  const now = o.now ?? Date.now;
  /** Kind 3 or 11 in charge: a deposit takes its turn, and is signed only on charter-core's yes. */
  const depositsCharged = o.deposits?.inCharge === true || o.risks?.inCharge === true;
  const signer: ClientEvmSigner = {
    address: account.address,
    signTypedData: (m) => account.signTypedData(m as unknown as Parameters<typeof account.signTypedData>[0]),
    ...(o.readContract ? { readContract: o.readContract } : {}),
  };
  const base = o.fetch ?? fetch;
  const storageOf = (hostId: string) => new FileClientChannelStorage({ directory: hostChannelDir(o.channelDir, hostId) });
  const pending = new Map<string, PendingDeposit>();
  /**
   * Kind 3 in charge (CHARTER_CORE_DEPOSIT=on): deposits are sized, checked and booked one at a time, door-wide, so no two
   * see the same capital while charter-core is waited for. The tail of the line of deposits holding or awaiting a turn.
   */
  let depositTurn: Promise<void> = Promise.resolve();

  /**
   * One record brought up to the chain (made from it when there is none yet, as after a first deposit whose
   * answer was lost): its balance and claimed amount as the contract has them, its charged amount at least the
   * claimed one. A resync may move charged by several ticks at once: every voucher behind it is one the door signed.
   */
  const resyncChannel = async (hostId: string, channelId: string): Promise<void> => {
    const storage = storageOf(hostId);
    const rec = (await storage.get(channelId)) ?? {};
    const [balance, claimed] = await readChannelBalanceAndTotalClaimed(signer, channelId as `0x${string}`);
    const charged = amountOf(rec.chargedCumulativeAmount);
    await storage.set(channelId, {
      ...rec,
      balance: balance.toString(),
      totalClaimed: claimed.toString(),
      chargedCumulativeAmount: (claimed > charged ? claimed : charged).toString(),
    });
  };

  /**
   * Whether a deposit signed for this host is still unconfirmed. A record that shows it clears it; with a chain
   * reader, so does the chain (read at most every PENDING_CHECK_MS), or the lapse of its authorization.
   */
  const depositPending = async (hostId: string): Promise<boolean> => {
    const p = pending.get(hostId);
    if (!p) return false;
    const shows = async () => amountOf((await storageOf(hostId).get(p.channelId))?.balance) >= p.balanceAfter;
    if (await shows()) {
      pending.delete(hostId);
      return false;
    }
    if (!o.readContract || (p.checkedAt !== undefined && now() - p.checkedAt < PENDING_CHECK_MS)) return true;
    p.checkedAt = now();
    try {
      await resyncChannel(hostId, p.channelId);
    } catch {
      return true;
    }
    if (await shows()) {
      pending.delete(hostId);
      return false;
    }
    // Read after the chain: a deposit past its validBefore that the chain does not show can never land.
    if (p.validBefore !== undefined && now() / 1000 > p.validBefore) {
      pending.delete(hostId);
      o.onDepositLapsed?.(hostId, p.channelId, p.amount);
      return false;
    }
    return true;
  };

  return {
    address: account.address,
    account,
    clearPendingDeposit: (hostId) => void pending.delete(hostId),
    async resyncAll() {
      if (!o.readContract) return;
      // One channel's chain read failing (an RPC flake) must not leave every later host unresynced:
      // each channel is retried on its own, and the first failure is reported only once all are done.
      let firstError: unknown;
      for (const hostId of await hostDirs(o.channelDir)) {
        for (const key of await resyncKeys(hostChannelDir(o.channelDir, hostId))) {
          try {
            await resyncChannel(hostId, key);
          } catch (e) {
            firstError ??= e;
          }
        }
        const p = pending.get(hostId);
        if (p && amountOf((await storageOf(hostId).get(p.channelId))?.balance) >= p.balanceAfter) pending.delete(hostId);
      }
      if (firstError !== undefined) throw firstError;
    },
    async channels(hostId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      let files: string[];
      try {
        files = (await readdir(configDir(dir))).filter((f) => /^0x[0-9a-f]{64}\.json$/.test(f));
      } catch {
        return [];
      }
      const storage = storageOf(hostId);
      const out: DoorChannel[] = [];
      for (const f of files.sort()) {
        const channelId = f.slice(0, -'.json'.length) as `0x${string}`;
        const config = JSON.parse(await readFile(join(configDir(dir), f), 'utf8')) as ChannelConfig;
        const rec = await storage.get(channelId);
        out.push({ channelId, config, balance: amountOf(rec?.balance), charged: amountOf(rec?.chargedCumulativeAmount) });
      }
      return out;
    },
    pinnedChannel: async (hostId) => readPin(hostChannelDir(o.channelDir, hostId))?.channelId,
    withdrawing: async (hostId) => readWithdrawing(hostChannelDir(o.channelDir, hostId)),
    async markWithdrawing(hostId, channelId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      const ids = readWithdrawing(dir);
      if (!ids.includes(channelId.toLowerCase())) await writeWithdrawing(dir, [...ids, channelId.toLowerCase()]);
    },
    async clearWithdrawing(hostId, channelId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      const ids = readWithdrawing(dir);
      if (ids.includes(channelId.toLowerCase())) await writeWithdrawing(dir, ids.filter((x) => x !== channelId.toLowerCase()));
    },
    async resync(hostId, channelId) {
      if (o.readContract) await resyncChannel(hostId, channelId);
    },
    chargedNow(hostId) {
      const dir = join(hostChannelDir(o.channelDir, hostId), 'client');
      let files: string[];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        return 0n;
      }
      let sum = 0n;
      for (const f of files) {
        try {
          sum += amountOf((JSON.parse(readFileSync(join(dir, f), 'utf8')) as { chargedCumulativeAmount?: string }).chargedCumulativeAmount);
        } catch {
          // A record mid-write or unreadable counts nothing: the async reads see it next time.
        }
      }
      return sum;
    },
    async charged(hostId) {
      const storage = storageOf(hostId);
      let sum = 0n;
      for (const key of await channelKeys(hostChannelDir(o.channelDir, hostId))) sum += amountOf((await storage.get(key))?.chargedCumulativeAmount);
      return sum;
    },
    countedUnacked(hostId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      // A dir written before the baseline was kept has no entry for a channel whose pocketed voucher was
      // booked then. What an unanswered voucher exceeds the channel record by is what the tick that
      // signed it already booked, so a recovery after a restart books only its own tick, not the
      // pocketed amount again. A kept entry, even 0, wins over the derivation for its channel.
      const out = new Map<string, bigint>();
      for (const [ch, max] of Object.entries(readUnanswered(dir))) {
        let charged = 0n;
        try {
          charged = amountOf((JSON.parse(readFileSync(join(dir, 'client', `${ch.toLowerCase()}.json`), 'utf8')) as { chargedCumulativeAmount?: string }).chargedCumulativeAmount);
        } catch {
          // No record to read: the whole unanswered amount stands as already booked.
        }
        const excess = amountOf(max) - charged;
        if (excess > 0n) out.set(ch.toLowerCase(), excess);
      }
      for (const [ch, excess] of readCountedUnacked(dir) ?? []) out.set(ch, excess);
      return out;
    },
    noteCountedUnacked(hostId, channelId, excess) {
      noteCountedUnacked(hostChannelDir(o.channelDir, hostId), channelId.toLowerCase(), excess);
    },
    paidFetch(offer, tickPrice, onDepositSigned, onVoucherSigned, onUnanswered, call = {}) {
      const dir = hostChannelDir(o.channelDir, offer.hostId);
      const ranges = new TickRanges(rangesFile(dir), { strict: o.ranges?.inCharge === true });
      const inCharge = o.core?.inCharge === true;
      const storage = storageOf(offer.hostId);
      const keep = paysOnly(offer, tickPrice);
      // The scheme builds the channel config a requirement names; its salt is the hostId.
      const configs = new BatchSettlementEvmScheme(signer, { salt: channelSalt(offer.hostId) });
      /** The channel a requirement names, or undefined when it names none the door can build. */
      const channelOf = (r: PaymentRequirements): string | undefined => {
        try {
          return computeChannelId(configs.buildChannelConfig(r), DOOR_NETWORK).toLowerCase();
        } catch {
          return undefined;
        }
      };
      /** The host's pinned channel, or any channel once nothing of the door's is at risk with it. */
      const onPinned = (r: PaymentRequirements): boolean => {
        const id = channelOf(r);
        if (id === undefined) return false;
        const pin = readPin(dir);
        return pin === undefined || pin.channelId === id || o.atRisk(offer.hostId) === 0n;
      };
      /** A channel the door is withdrawing: nothing more goes into it until the reaper clears it. */
      const withdrawn = (r: PaymentRequirements): boolean => {
        const id = channelOf(r);
        return id !== undefined && readWithdrawing(dir).includes(id);
      };
      /** The tick the door would pay, on a channel it may use: else refused, by capital when only the withdrawal stops it. */
      const allowed = (r: PaymentRequirements): boolean => isTheTick(r, offer.payTo, tickPrice) && onPinned(r);
      const pays = (r: PaymentRequirements): boolean => allowed(r) && !withdrawn(r);
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        // A deposit already signed and not yet in the record: the chain may hold it. Nothing more is sent.
        if (await depositPending(offer.hostId)) throw new DepositPendingError(offer.hostId);
        // With no channel record a first payment is a deposit: refused here, before anything is sent.
        if ((await channelKeys(dir)).length === 0 && o.depositFor(offer.hostId) === 'over_cap') throw new CapitalCapError(offer.hostId);
        // The x402 fetch wraps every error in a plain one, so the reason is noted here and rethrown typed.
        const refused = { capped: false, unexpected: false, pending: false, spent: false, notChecked: false };
        const tick = call.tick?.() ?? { lease: randomUUID(), index: 0 };
        const gone = (): boolean => (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted === true;
        /** What the channel had charged when this call first signed; undefined before. */
        let chargedAtStart: bigint | undefined;
        /** The vouchers sent and not answered yet, by channel. */
        const unanswered = new Map<string, bigint>();
        /** Every voucher this call sent, by channel, answered or not: the host holds them, whatever it answered. */
        const sent = new Map<string, bigint>();
        /** What the rule last said, for `core` to compare with the voucher that is then signed. */
        let ruled: TickAnswer | undefined;
        /** The question `ruled` answers, and its channel. */
        let asked: { id: string; amount: bigint; unanswered: bigint } | undefined;
        /** charter-core in charge: the one voucher it allowed, until that is signed. */
        let approved: { id: string; voucher: bigint } | undefined;
        /** Every non-deposit voucher signed by this call, by channel, answered or not: a call may sign on two. */
        const signedVouchers = new Map<string, bigint>();
        /**
         * A signed voucher the channel record still does not show at the end of the call was pocketed (or its
         * answer was lost) and booked as spent by the caller: remember it like an unanswered one, so a later
         * tick's mismatch recovery may build on it instead of being refused as an overcharge. Every channel
         * this call signed on is remembered, not only the last.
         */
        const noteBooked = async (): Promise<void> => {
          for (const [channelId, max] of signedVouchers) {
            const recorded = amountOf((await storage.get(channelId))?.chargedCumulativeAmount);
            if (max > recorded) noteUnanswered(dir, channelId, max);
          }
        };
        /**
         * The x402 client signs a second voucher when the host answers the first with a "mismatch" 402, on top of
         * whatever the host says it charged: a host that names the voucher just sent is paid twice for one tick
         * (done to the door on 2026-12-15). So a later signature of one call may build only on what was charged
         * before the call, or on a voucher that went unacknowledged and was booked as spent (`tickVoucher`).
         */
        const mayPay = async (r: PaymentRequirements): Promise<boolean> => {
          approved = undefined;
          // The call timed out before this check began, and its caller has the answer: no payment is held back here.
          if (inCharge && gone()) {
            refused.notChecked = true;
            return false;
          }
          const id = channelOf(r);
          if (id === undefined) return false;
          // With no record the client would read the chain by itself after this check, and build on what it finds. Read first.
          if (o.readContract && (await storage.get(id)) === undefined) {
            try {
              await resyncChannel(offer.hostId, id);
            } catch (e) {
              // Not in charge: the client tries the read again, as it always did.
              if (inCharge) throw e;
            }
          }
          const charged = amountOf((await storage.get(id))?.chargedCumulativeAmount);
          chargedAtStart ??= charged;
          const question = { price: tickPrice, amount: amountOf(r.amount), start: chargedAtStart, charged, unanswered: amountOf(readUnanswered(dir)[id]) };
          ruled = tickVoucher(question);
          asked = { id, amount: question.amount, unanswered: question.unanswered };
          if (!('sign' in ruled)) {
            o.core?.ask(offer.hostId, question, ruled);
            return false;
          }
          const told = ranges.check(id, tick, { price: tickPrice, charged, unanswered: question.unanswered, voucher: ruled.sign });
          if (o.ranges && !o.ranges.inCharge && told.question && told.answer) {
            o.ranges.ask(offer.hostId, told.question, told.answer);
            if (told.allows && !('take' in told.answer)) o.ranges.differs(offer.hostId, told.question, told.answer);
          }
          if (!told.allows) {
            refusedBy(told);
            return false;
          }
          if (!inCharge) {
            o.core?.ask(offer.hostId, question, ruled);
            return true;
          }
          if ((await o.core!.decide!(offer.hostId, question, ruled)) !== true) {
            refused.notChecked = true;
            return false;
          }
          approved = { id, voucher: ruled.sign };
          return true;
        };
        /** A voucher held back for a reason of the door's own, which `core.decide` does not know of. */
        const held = (e: unknown): void => {
          const why = `host ${offer.hostId}: ${e instanceof Error ? e.message : String(e)}`;
          console.error(`charter-door: a voucher was not checked, so not signed: ${why}`);
          // One CoreShadow answers every kind: told once, it counts once.
          if (o.core?.held) o.core.held(why);
          else (o.ranges ?? o.deposits ?? o.risks)?.held(why);
        };
        /**
         * The tick's ranges refuse a voucher: the tick has had its price. In charge, `many` and `order` are the door's own
         * records, not the host's doing: nothing is signed, nobody is blamed, and it alerts.
         */
        const refusedBy = ({ answer: a }: RangeCheck): void => {
          if (o.ranges?.inCharge && a && 'no' in a && (a.no === 'many' || a.no === 'order')) {
            refused.notChecked = true;
            held(`tick ${tick.index} of lease ${tick.lease}: ${rangeAnswerText(a)}`);
          } else refused.spent = true;
        };
        /** Writes `v` down as the tick's, and in charge only on charter-core's yes to the same question. Throws NotCheckedError for want of a check. */
        const recorded = async (channelId: string, v: TickVoucher): Promise<RangeCheck> => {
          let agreed: RangeQuestion | undefined;
          try {
            if (o.ranges?.inCharge) {
              // In charge the book is strict, so it always has a question.
              const told = ranges.check(channelId, tick, v);
              if (!told.allows) return told;
              // The wait is the door's own: a call that runs out of time in it is not the host's fault (httpHostApi).
              call.onChecking?.(tick, true);
              let yes = false;
              try {
                // A no from `decide` is told to the state file there.
                yes = !gone() && (await o.ranges.decide(offer.hostId, told.question!, told.answer!));
              } finally {
                call.onChecking?.(tick, false, yes);
              }
              if (!yes || gone()) {
                refused.notChecked = true;
                if (yes || gone()) held('the call ran out of time');
                throw new NotCheckedError();
              }
              agreed = told.question;
            }
            return ranges.record(channelId, tick, v, agreed);
          } catch (e) {
            refused.notChecked = true;
            if (!(e instanceof NotCheckedError)) held(e);
            throw e;
          }
        };
        /**
         * Kind 3 in charge: the deposit the door's rule gives is signed only on charter-core's yes to it. Throws
         * NotCheckedError for want of one. The wait is the door's own, as for kind 2.
         */
        /** This call's turn among the door's deposits, while it holds one: freed once its deposit is booked, or the call ends. */
        let freeTurn: (() => void) | undefined;
        /**
         * Kind 3 in charge: waits until no other deposit of the door is between its question and its booking. The wait is
         * the door's own; when the call's own time limit passes first, nothing is signed (NotCheckedError).
         */
        const takeTurn = async (): Promise<void> => {
          if (freeTurn) return;
          const before = depositTurn;
          let free!: () => void;
          const mine = new Promise<void>((r) => (free = r));
          depositTurn = before.then(() => mine);
          freeTurn = free;
          const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          const ended = new Promise<void>((r) => {
            if (signal?.aborted) r();
            else signal?.addEventListener('abort', () => r(), { once: true });
          });
          call.onChecking?.(tick, true);
          await Promise.race([before, ended]);
          // A call that ran out of time stays marked as waiting on the door, so its timeout is never the host's fault.
          if (!gone()) {
            call.onChecking?.(tick, false);
            return;
          }
          refused.notChecked = true;
          held(new Error("a deposit waited for its turn past the call's time limit"));
          throw new NotCheckedError();
        };
        const depositChecked = async (ruled: DepositRuling | undefined): Promise<void> => {
          let yes = false;
          let asked = false;
          if (ruled && !gone()) {
            call.onChecking?.(tick, true);
            try {
              // Kind 11 first: kind 3 is asked only about totals that it has given too.
              yes = true;
              if (o.risks?.inCharge) {
                asked = ruled.risk !== undefined;
                yes = ruled.risk !== undefined && (await o.risks.decide(offer.hostId, ruled.risk));
              }
              if (yes && o.deposits?.inCharge) {
                asked = !gone();
                yes = asked && (await o.deposits.decide(offer.hostId, ruled.question, ruled.answer));
              }
            } finally {
              call.onChecking?.(tick, false, yes);
            }
          }
          // While the program was waited for, another deposit may have been booked: the yes is for the numbers as they stand.
          const again = yes ? o.depositFor.ruling?.(offer.hostId) : undefined;
          const still = again !== undefined && depositFields(again.question).join(' ') === depositFields(ruled!.question).join(' ');
          if (still && !gone()) return;
          refused.notChecked = true;
          // A no from `decide` is told to the state file there; the rest here.
          if (!ruled) held(new Error('a deposit with no question to check it by'));
          else if (yes && !still) held(new Error(`a deposit of ${depositAnswerText(ruled.answer)}: the door's capital moved while charter-core was asked`));
          else if (o.risks?.inCharge && !ruled.risk) held(new Error('a deposit with no capital at risk to check it by'));
          else if (!asked || yes) held(new Error(`a deposit of ${depositAnswerText(ruled.answer)}: the call ran out of time`));
          throw new NotCheckedError();
        };
        /** The last step before the key: a voucher is written down as its tick's first, and in charge it must be the one allowed, once. */
        const guarded: ClientEvmSigner = {
          ...signer,
          signTypedData: async (m) => {
            const voucher = m.primaryType === 'Voucher' ? { id: String(m.message.channelId).toLowerCase(), max: BigInt(String(m.message.maxClaimableAmount)) } : undefined;
            if (inCharge) {
              if (gone() || !approved || (voucher && (voucher.id !== approved.id || voucher.max !== approved.voucher))) {
                refused.notChecked = true;
                held(gone() ? 'the call ran out of time' : 'the number to sign was not the one allowed');
                throw new NotCheckedError();
              }
              if (voucher) approved = undefined;
            }
            if (voucher) {
              if (asked === undefined) {
                refused.spent = true;
                throw new TickAlreadyPaidError();
              }
              const said = await recorded(voucher.id, { price: tickPrice, charged: voucher.max - asked.amount, unanswered: asked.unanswered, voucher: voucher.max });
              if (!said.allows) {
                refusedBy(said);
                throw refused.notChecked ? new NotCheckedError() : new TickAlreadyPaidError();
              }
            }
            return signer.signTypedData(m);
          },
        };
        const scheme = new BatchSettlementEvmScheme(guarded, {
          // One channel per host, even for hosts that share a payTo and receiver authorizer: the salt is the hostId.
          salt: channelSalt(offer.hostId),
          storage,
          depositStrategy: async ({ minimumDepositAmount }) => {
            if (await depositPending(offer.hostId)) {
              refused.pending = true;
              throw new DepositPendingError(offer.hostId);
            }
            // In charge, the question is built only once this deposit's turn has come.
            if (depositsCharged) await takeTurn();
            const ruled = o.deposits || o.risks ? o.depositFor.ruling?.(offer.hostId) : undefined;
            const d = ruled ? ('give' in ruled.answer ? ruled.answer.give : 'over_cap') : o.depositFor(offer.hostId);
            if (ruled && o.deposits && !o.deposits.inCharge) o.deposits.ask(offer.hostId, ruled.question, ruled.answer);
            if (ruled?.risk && o.risks && !o.risks.inCharge) o.risks.ask(offer.hostId, ruled.risk);
            // Never raised to the minimum: the door deposits no more than depositFor allows.
            if (d === 'over_cap' || d < BigInt(minimumDepositAmount)) {
              refused.capped = true;
              throw new CapitalCapError(offer.hostId);
            }
            if (depositsCharged) await depositChecked(ruled);
            return d;
          },
        });
        // No spend controls: `isTheTick` caps the amount, and `depositFor` alone sizes a deposit (the default
        // controls would cap it at five times $1 without a word).
        const client = new x402Client().register(DOOR_NETWORK, scheme).setSpendControls(false);
        client
          .registerPolicy((version, reqs) => {
            const kept = keep(version, reqs).filter(onPinned);
            const usable = kept.filter((r) => !withdrawn(r));
            if (usable.length === 0) refused[kept.length > 0 ? 'capped' : 'unexpected'] = true;
            return usable;
          })
          // And once one is chosen, check it again before anything is signed.
          .onBeforePaymentCreation(async ({ selectedRequirements }) => {
            if (pays(selectedRequirements)) {
              call.onChecking?.(tick, inCharge);
              let yes = false;
              try {
                yes = await mayPay(selectedRequirements);
                if (yes) return undefined;
              } catch (e) {
                refused.notChecked = true;
                held(e);
              } finally {
                call.onChecking?.(tick, false, yes);
              }
              if (!refused.spent && !refused.notChecked) refused.unexpected = true;
              return { abort: true, reason: refused.notChecked ? 'not_checked' : 'host_overcharged' };
            }
            refused[allowed(selectedRequirements) ? 'capped' : 'unexpected'] = true;
            return { abort: true, reason: 'unexpected_payment' };
          })
          // A signed deposit is pending until the channel record shows it (a successful settle adds it).
          .onAfterPaymentCreation(async ({ paymentPayload }) => {
            const p = paymentPayload.payload as {
              type?: unknown;
              channelConfig?: unknown;
              deposit?: { amount?: unknown; authorization?: { erc3009Authorization?: { validBefore?: unknown } } };
              voucher?: { channelId?: unknown; maxClaimableAmount?: unknown };
            };
            if (typeof p.voucher?.channelId === 'string') {
              const ch = p.voucher.channelId.toLowerCase();
              const max = amountOf(String(p.voucher.maxClaimableAmount));
              if (max > (unanswered.get(ch) ?? 0n)) unanswered.set(ch, max);
              if (ruled) o.core?.signed(offer.hostId, ruled, amountOf(String(p.voucher?.maxClaimableAmount)));
              await keepConfig(dir, ch, p.channelConfig);
              // Only count non-deposit vouchers as immediate tick spend: a failed deposit tick is already
              // held pending by `pending` (and cannot be claimed on chain unless the deposit itself lands).
              // This fires at signing, before the paid request is sent, so the counting is deliberately
              // conservative: if the connection then drops, the door cannot tell whether the host received
              // (and can claim) the voucher or never saw it, and books it as spent either way rather than
              // risk signing the same amount again uncounted. The per-channel baseline in `httpHostApi`
              // keeps a later recovery that settles this voucher from booking it a second time.
              if (p.type === 'voucher' && typeof p.voucher.maxClaimableAmount === 'string' && /^\d+$/.test(p.voucher.maxClaimableAmount)) {
                const max = BigInt(p.voucher.maxClaimableAmount);
                const prev = signedVouchers.get(ch);
                if (prev === undefined || max > prev) signedVouchers.set(ch, max);
                onVoucherSigned?.(ch, max);
              }
            }
            if (p.type !== 'deposit' || typeof p.deposit?.amount !== 'string' || typeof p.voucher?.channelId !== 'string') return;
            const channelId = p.voucher.channelId.toLowerCase();
            // Funding pins the config: the first deposit, or the first into a new config once nothing was at risk.
            const c = p.channelConfig as Partial<Record<'receiver' | 'receiverAuthorizer', string> & { withdrawDelay: number }> | undefined;
            await writePin(dir, { channelId, receiver: String(c?.receiver), receiverAuthorizer: String(c?.receiverAuthorizer), withdrawDelay: Number(c?.withdrawDelay) });
            const amount = amountOf(p.deposit.amount);
            const before = amountOf((await storage.get(channelId))?.balance);
            const vb = p.deposit.authorization?.erc3009Authorization?.validBefore;
            const validBefore = typeof vb === 'string' && /^\d{1,15}$/.test(vb) ? Number(vb) : undefined;
            pending.set(offer.hostId, { channelId, balanceAfter: before + amount, amount, ...(validBefore === undefined ? {} : { validBefore }) });
            o.onDeposit?.(offer.hostId, channelId, amount);
            // Booked: the next deposit may be sized.
            freeTurn?.();
            onDepositSigned?.();
          });
        // The 402 itself is read first: when it asks for nothing the door pays, the client never sees it.
        const watched: typeof fetch = async (req, reqInit) => {
          if (unanswered.size > 0) {
            for (const [ch, max] of unanswered) if (max > (sent.get(ch) ?? 0n)) sent.set(ch, max);
            call.onSent?.(tick);
          }
          const res = await base(req, reqInit);
          unanswered.clear();
          const accepts = res.status === 402 && !carriesPayment(req, reqInit) ? acceptsOf(res) : undefined;
          if (accepts && !accepts.some(pays)) {
            await res.body?.cancel().catch(() => undefined);
            if (accepts.some(allowed)) throw new CapitalCapError(offer.hostId);
            throw new UnexpectedPaymentError();
          }
          return res;
        };
        try {
          const res = await wrapFetchWithPayment(watched, client)(input, init);
          // Best-effort, as on the error path: the host settled and answered, so a storage read failing
          // here must not turn a paid tick into a failure the lease never advances for.
          await noteBooked().catch(() => undefined);
          return res;
        } catch (e) {
          await noteBooked().catch(() => undefined);
          // `unanswered` holds only vouchers between signing and an answer: past a refusal nothing was sent.
          if (unanswered.size > 0 && !Object.values(refused).includes(true)) {
            for (const [ch, max] of unanswered) noteUnanswered(dir, ch, max);
            onUnanswered?.();
          }
          if (refused.notChecked) {
            // Not when a voucher went out before the check: that one is booked. With nothing in charge, as it always was.
            if (sent.size === 0 || !(inCharge || o.ranges?.inCharge || depositsCharged)) throw new NotCheckedError();
            for (const [ch, max] of sent) noteUnanswered(dir, ch, max);
            throw new SentUncheckedError();
          }
          if (refused.spent) throw new TickAlreadyPaidError();
          // A refusal after a voucher left is not "nothing was sent": not the door's lack of capital, and not a free no.
          if (sent.size > 0 && (refused.pending || refused.capped || refused.unexpected)) throw new VoucherKeptError();
          if (refused.pending) throw new DepositPendingError(offer.hostId);
          if (refused.capped) throw new CapitalCapError(offer.hostId);
          if (refused.unexpected) throw new UnexpectedPaymentError();
          throw e;
        } finally {
          // Whatever happened, a turn this call still holds is given up.
          freeTurn?.();
        }
      }) as typeof fetch;
    },
  };
}

/** What a paid call tells its time limit while it runs. */
interface Clock {
  /** The call carries a deposit: the host has `longMs` from the start instead. */
  extend: () => void;
  /** The door's own check begins (true) or ends (false): meanwhile the host's time stands still. `sends`: it said yes, to the call's first voucher. */
  checking: (on: boolean, sends?: boolean) => void;
}

/**
 * `fn` with `ms` to answer, else SendTimeoutError; its signal is aborted then, so nothing more is sent. `paid`, for a call
 * that pays: `hook` receives its Clock. What the door's own checks take is not the host's: they have `ms` of their own in
 * all, and the host's limit moves on by what they took. `leftMs`, what the caller's deadline leaves, bounds everything: when
 * a check that would let the call's first voucher out ends with less than MIN_SEND_MS of it, the call ends as NotCheckedError
 * and nothing is sent. After any other check the call goes on: a refusal, or a voucher already sent, is its caller's to book.
 */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>, paid?: { longMs: number; leftMs?: number; hook: (clock: Clock) => void }): Promise<T> {
  const ac = new AbortController();
  const start = Date.now();
  const end = paid?.leftMs === undefined ? Infinity : start + paid.leftMs;
  let timer: NodeJS.Timeout | undefined;
  let fail!: (e: Error) => void;
  const timeout = new Promise<never>((_, reject) => (fail = reject));
  /** The host's limit, what the door's checks have taken so far, and when the one running now began. */
  let limit = ms;
  let checked = 0;
  let since: number | undefined;
  let over = false;
  const stop = (e: Error): void => {
    clearTimeout(timer);
    fail(e);
    ac.abort();
  };
  const arm = (): void => {
    clearTimeout(timer);
    const until = since === undefined ? start + checked + limit : since + ms - checked;
    timer = setTimeout(() => stop(new SendTimeoutError()), Math.max(0, Math.min(until, end) - Date.now()));
  };
  arm();
  paid?.hook({
    extend: () => {
      if (over) return;
      limit = paid.longMs;
      arm();
    },
    checking: (on, sends = false) => {
      if (over || on === (since !== undefined)) return;
      if (on) since = Date.now();
      else {
        checked += Date.now() - since!;
        since = undefined;
        if (sends && end - Date.now() < MIN_SEND_MS) return stop(new NotCheckedError());
      }
      arm();
    },
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    over = true;
    clearTimeout(timer);
  }
}

interface Answer {
  status: number;
  body: unknown;
  /** Why the host's facilitator refused to settle the payment, when the answer says (settleReasonOfAnswer). */
  reason?: string;
}

/**
 * The facilitator's reason for a failed settlement, from the PAYMENT-RESPONSE header of a host's answer. The
 * x402 middleware answers a failed settlement 402 with an empty body, so this header is the only place the
 * reason is. Only a plain code is taken (letters, digits, `_`, `-`, `.`, `:`, up to 120): it is logged and shown.
 */
export function settleReasonOfAnswer(header: string | null): string | undefined {
  if (!header) return undefined;
  try {
    const r = decodePaymentResponseHeader(header) as { success?: unknown; errorReason?: unknown };
    return r.success !== true && typeof r.errorReason === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(r.errorReason) ? r.errorReason : undefined;
  } catch {
    return undefined;
  }
}

function hostErrorOf(a: Answer): HostError {
  const e = (a.body as { error?: unknown } | null)?.error;
  return new HostError(a.status, typeof e === 'string' ? e : (a.reason ?? 'unknown'), a.body);
}

const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;

/**
 * A host's lease API over HTTPS. Every call is signed as the door's (`signDoorRequest`) over exactly the
 * path and body it sends. Opens, status and output reads are free and go straight out; a tick is paid
 * through `payer.paidFetch` at `tickPrice` (default the offer's), one per host at a time through `queue`.
 *
 * `spent()` is measured from the door's channel record, not the status: a tick costs what the record's
 * charged amount moved during it (a host may settle and answer non-2xx), plus any signed voucher the host
 * never acknowledged in PAYMENT-RESPONSE and the door has not already counted for that channel, or at
 * least its full price when it times out (it may have been paid). A tick index that cost anything, or
 * signed a voucher, is never sent again. Non-2xx throws HostError; a 402 the door will not pay throws
 * HostError(402, 'unexpected_payment'), which costs the tick's whole price when the host had already been sent a
 * voucher in that call (VoucherKeptError). A tick that carries a deposit may run `depositTimeoutMs` (default
 * DEPOSIT_TICK_TIMEOUT_MS) instead of `timeoutMs`, and times out as DepositTimeoutError. NotCheckedError: the door
 * could not check the voucher, so signed none; the same index may be sent again.
 */
export function httpHostApi(
  o: Offer,
  d: { payer: DoorPayer; queue: HostQueue; tickPrice?: Micro; timeoutMs?: number; depositTimeoutMs?: number; now?: () => number; fetch?: typeof fetch },
): HostApi {
  const now = d.now ?? Date.now;
  const timeoutMs = d.timeoutMs ?? HOST_TIMEOUT_MS;
  const depositTimeoutMs = d.depositTimeoutMs ?? DEPOSIT_TICK_TIMEOUT_MS;
  const price = d.tickPrice ?? o.tickPrice;
  const base = o.url.replace(/\/+$/, '');
  const free = d.fetch ?? fetch;
  // Ticks run one at a time per host (the queue), so one flag and map serve the tick in flight.
  let depositing = false;
  let clock: Clock | undefined;
  let unanswered = false;
  /** A voucher for the tick in flight has left the door. */
  let sent = false;
  /** The tick whose voucher is being checked. A call that timed out may still end after the next one began: it speaks for its own tick only. */
  let checking: TickId | undefined;
  let current: TickId = { lease: '', index: 0 };
  const signedByChannel = new Map<string, bigint>();
  // Per channel, the signed-but-unacknowledged excess already included in `spent`. It survives the tick
  // that signed it: when a later tick's recovery settles that voucher, the channel record jumps by the
  // stolen amount plus the new tick, and only the part above this baseline is new spend. Without it the
  // same stolen amount is booked twice, once at the steal and once as recovery over-spend.
  // Kept on disk by the payer, so steal -> restart -> recovery does not book the stolen amount twice.
  const countedUnackedByChannel = d.payer.countedUnacked(o.hostId);
  const paid = d.payer.paidFetch(o, price, () => {
    depositing = true;
    clock?.extend();
  }, (channelId, maxClaimable) => {
    const prev = signedByChannel.get(channelId);
    if (prev === undefined || maxClaimable > prev) signedByChannel.set(channelId, maxClaimable);
  }, () => {
    unanswered = true;
  }, { tick: () => current, onSent: (tick) => {
    if (tick === current) sent = true;
  }, onChecking: (tick, on, yes) => {
    if (on && tick === current) checking = tick;
    else if (!on && tick === checking) checking = undefined;
    else return;
    clock?.checking(on, yes === true && !sent);
  } });
  let spent: Micro = 0n;
  const counted = new Set<string>();

  /** How long a call may take: the default, capped by its deadline. Too close to the deadline, it is not sent. */
  const budget = (deadline: number | undefined): number => {
    if (deadline === undefined) return timeoutMs;
    const left = deadline - now();
    if (left < MIN_SEND_MS) throw new DeadlinePassedError();
    return Math.min(timeoutMs, left);
  };

  async function send(method: 'GET' | 'POST', path: string, body: unknown, f: typeof fetch, deadline?: number, hook?: (clock: Clock) => void): Promise<Answer> {
    const ms = budget(deadline);
    const leftMs = deadline === undefined ? undefined : deadline - now();
    const url = new URL(base + path);
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = await signDoorRequest(d.payer.account, url.origin, method, url.pathname + url.search, text, now());
    const headers = { ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    return withTimeout(ms, async (signal) => {
      const res = await f(url, { method, headers, signal, ...(body === undefined ? {} : { body: text }) });
      const raw = await res.text();
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Not JSON: kept as text.
      }
      const reason = res.status >= 400 ? settleReasonOfAnswer(res.headers.get('payment-response')) : undefined;
      if (reason !== undefined) console.error(`charter-door: host ${o.hostId} did not settle a payment on ${path}: ${reason}`);
      return { status: res.status, body: parsed, ...(reason === undefined ? {} : { reason }) };
    }, hook && { longMs: depositTimeoutMs, ...(leftMs === undefined ? {} : { leftMs }), hook });
  }

  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, deadline?: number): Promise<unknown> => {
    const a = await send(method, path, body, free, deadline);
    if (!ok(a)) throw hostErrorOf(a);
    return a.body;
  };

  const part = async (leaseId: string, n: number): Promise<OutputPart> => {
    // Past MAX_OUTPUT_PARTS a lease's output is not read: no host makes the door fetch without end.
    if (n >= MAX_OUTPUT_PARTS) throw new HostError(404, 'not_found');
    return (await call('GET', `/v1/leases/${leaseId}/output/${n}`)) as OutputPart;
  };

  return {
    open: async (job: JobSpec) => (await call('POST', '/v1/leases', { job })) as OpenResult,
    tick: async (leaseId, index, opts) => {
      const key = `${leaseId}:${index}`;
      const deadline = opts?.deadline;
      return d.queue.run(o.hostId, deadline, async (): Promise<TickResult> => {
        if (counted.has(key)) throw new HostError(409, 'duplicate');
        // The cost is what the channel record moved plus any signed voucher the host did not acknowledge
        // in PAYMENT-RESPONSE, above what an earlier tick already counted for that channel: a delivered
        // voucher is claimable on chain regardless of HTTP status, and a signing whose delivery is
        // unknown is booked the same way (see `paidFetch`). Returns the amount added to `spent`.
        const before = await d.payer.charged(o.hostId);
        const settle = async (): Promise<bigint> => {
          let unacked = 0n;
          let alreadyCounted = 0n;
          const unackedNow = new Map<string, bigint>();
          if (signedByChannel.size > 0) {
            const byId = new Map((await d.payer.channels(o.hostId)).map((c) => [c.channelId.toLowerCase(), c.charged]));
            for (const [ch, signedMax] of signedByChannel) {
              const baseline = countedUnackedByChannel.get(ch) ?? 0n;
              const recorded = byId.get(ch);
              // A channel `channels()` does not know (record rotated or pruned, or lagging the signing) is
              // not a channel recorded at 0: its whole cumulative history is not this tick's spend. This
              // call signed at most one price of new claimable on top of what was already counted, so the
              // excess it can newly book is capped there.
              const excess =
                recorded === undefined
                  ? signedMax < baseline + price
                    ? signedMax
                    : baseline + price
                  : signedMax > recorded
                    ? signedMax - recorded
                    : 0n;
              unackedNow.set(ch, excess);
              unacked += excess;
              alreadyCounted += baseline;
            }
          }
          const moved = (await d.payer.charged(o.hostId)) + unacked - alreadyCounted - before;
          // Advance the baseline even when nothing new moved: the record may have caught up with a
          // voucher an earlier tick already counted, and a stale baseline would undercount the next tick.
          for (const [ch, excess] of unackedNow) {
            countedUnackedByChannel.set(ch, excess);
            // Best-effort: the in-memory baseline above is what this process books by, and a disk
            // failure here must not turn an answered tick into a failure.
            try {
              d.payer.noteCountedUnacked(o.hostId, ch, excess);
            } catch {
              // A restart may then re-book this excess once; the tick itself stands.
            }
          }
          if (moved > 0n) spent += moved;
          if (moved > 0n || signedByChannel.size > 0) counted.add(key);
          return moved > 0n ? moved : 0n;
        };
        let a: Answer;
        depositing = false;
        unanswered = false;
        sent = false;
        checking = undefined;
        current = { lease: leaseId, index };
        signedByChannel.clear();
        try {
          a = await send('POST', `/v1/leases/${leaseId}/ticks`, { index }, paid, deadline, (x) => (clock = x));
          clock = undefined;
        } catch (e) {
          clock = undefined;
          // Nothing was signed for this tick now, so it cost nothing: what the record moved here was booked before (`tickVoucher`).
          if (e instanceof NotCheckedError || (e instanceof SendTimeoutError && checking && !sent)) throw new NotCheckedError();
          if (e instanceof SendTimeoutError) {
            // No answer: it may have been paid. Book what the channel record and any signed voucher
            // prove (a recovery forced to sign twice can leave more than one price claimable), and
            // never less than the price, since delivery of even an unsigned tick is unknown.
            const moved = await settle().catch(() => 0n);
            if (moved < price) spent += price - moved;
            counted.add(key);
            if (depositing) throw new DepositTimeoutError();
          } else {
            const was = spent;
            await settle();
            if (unanswered && signedByChannel.size === 0) {
              // Sent and never answered (the connection dropped): as with a timeout, it may have been paid.
              // A signed voucher is already booked by settle() above; this covers a deposit, which is not.
              spent += price;
              counted.add(key);
            }
            // Paid by an earlier attempt, as this one found out: booked now, once, in full. The same for a voucher the host
            // was sent in this call and may still claim, whatever it says it charged, or when a check then gave no yes.
            if (e instanceof TickAlreadyPaidError || e instanceof VoucherKeptError || e instanceof SentUncheckedError) {
              if (spent < was + price) spent = was + price;
              counted.add(key);
            }
          }
          if (e instanceof TickAlreadyPaidError) throw new HostError(402, 'already_paid');
          if (e instanceof UnexpectedPaymentError) throw new HostError(402, 'unexpected_payment');
          throw e;
        }
        await settle();
        if (!ok(a)) throw hostErrorOf(a);
        return a.body as TickResult;
      }, now);
    },
    // Free and unqueued: `priority` has nothing to jump. A deadline still bounds the read.
    status: async (leaseId, opts) => ((await call('GET', `/v1/leases/${leaseId}`, undefined, opts?.deadline)) as { lease: Lease }).lease,
    web: async (leaseId, on) => void (await call('POST', `/v1/leases/${leaseId}/web`, { web: on })),
    sleep: async (leaseId, ask) => ((await call('POST', `/v1/leases/${leaseId}/sleep`, ask)) as { lease: Lease }).lease,
    wake: async (leaseId) => ((await call('POST', `/v1/leases/${leaseId}/wake`, {})) as { lease: Lease }).lease,
    outputPart: part,
    output: async (leaseId) => {
      const first = await part(leaseId, 0);
      if (!Number.isSafeInteger(first.parts) || first.parts > MAX_OUTPUT_PARTS) throw new HostError(502, 'too_many_parts');
      const chunks = [Buffer.from(first.data, 'base64')];
      for (let n = 1; n < first.parts; n++) chunks.push(Buffer.from((await part(leaseId, n)).data, 'base64'));
      return Buffer.concat(chunks);
    },
    spent: () => spent,
  };
}
