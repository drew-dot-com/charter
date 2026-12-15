/**
 * The three actions. One is free and two pay, and every paid one reads the two caps from the
 * agent's settings and refuses, before it asks charter-mcp for anything that could pay, when the
 * cheapest hour would not fit under them. charter-mcp, started by the service with the same two
 * caps, checks them again when it signs.
 */
import type { Action, ActionResult, IAgentRuntime, Memory, State } from '@elizaos/core';
import { CapError, amountMicro, microToUsdc, priceMicro, SETTING, type Caps } from './settings.js';
import { charterService, type CharterService } from './service.js';

export const READ_OFFERS = 'READ_CHARTER_OFFERS';
export const RENT_HOME = 'RENT_CHARTER_HOME';
export const EXTEND_HOME = 'EXTEND_CHARTER_HOME';
export const HOME_IMAGES = ['charter-home', 'charter-hermes'] as const;
type HomeImage = (typeof HOME_IMAGES)[number];

const LEASE_ID = /^[0-9a-f]{32}$/;
/** The shape of a public key line only. charter-mcp checks which key types and encodings Charter accepts. */
const PUBLIC_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)\s+\S+/;
const DEFAULT_WAIT_SECONDS = 40;
const POLL_MS = 10_000;

/** One machine as charter-mcp lists it in `charter_offers` (mcp/src/server.ts). */
export interface Offer {
  offerId: string;
  usdcPerInterval: string;
  intervalSeconds: number;
  cpu: number;
  memoryMiB: number;
  images: string[];
  hiddenHost?: boolean;
  hiddenEgress?: boolean;
  home?: { diskGiB?: number; retentionDays?: number; slots?: number; root?: boolean; http?: boolean; free?: number; tested?: boolean } | null;
  operator?: string | null;
  record?: { probesPassed?: number; leasesFinished?: number; successRate?: number; new?: boolean; funding?: string } | null;
}
/** What charter-mcp answers to `charter_offers`: the list, and its own caps and spend, which are the agent's. */
export interface OffersAnswer {
  offers: Offer[];
  docs?: string;
  maxUsdcPerHour: string;
  maxUsdcPerDay: string;
  spentTodayUsdc: string;
}
/** What charter-mcp answers to `charter_rent_home` (mcp/src/core.ts, `Rented`). */
export interface Rented {
  leaseId: string;
  offerId: string;
  paidUsdc: string;
  paidThrough: string;
  tx?: string;
}
/** What charter-mcp answers to `charter_extend` (mcp/src/core.ts). */
export interface Extended {
  leaseId: string;
  hoursPaid: number;
  paidUsdc: string;
  paidThrough: string;
  txs: string[];
  stopped?: string;
}
/** The lease as charter-mcp shows it (mcp/src/core.ts, `LeaseView`). */
export interface LeaseView {
  leaseId: string;
  state: string;
  closedReason?: string;
  paidIntervals: number;
  paidThrough: string;
  minutesLeft: number | null;
  ssh?: { host: string; port: number; user: string; how: string };
  onion?: { host: string; port: number; user: string; how: string };
  http?: { url: string; port: number };
  outputParts: number;
  note?: string;
}

/** The parameters the runtime validated for this call (`HandlerOptions.parameters`); a direct call may pass them at the top level. */
export function paramsOf(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== 'object') return {};
  const o = options as { parameters?: unknown };
  if (o.parameters && typeof o.parameters === 'object') return o.parameters as Record<string, unknown>;
  return o as Record<string, unknown>;
}

const refusal = (error: string): ActionResult => ({ success: false, error, text: error });
/** A refusal made before any request that could pay. */
function fail(msg: string): never {
  throw new CapError(msg);
}

/** 1 to 8 SSH public key lines. A private key, or anything not shaped like a public key line, is refused unread. */
export function sshPublicKeys(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const keys = list.map((k) => String(k ?? '').trim()).filter((k) => k !== '');
  if (keys.length < 1 || keys.length > 8) fail('give 1 to 8 SSH public keys (the contents of the .pub files); nothing was sent or paid');
  if (keys.some((k) => /PRIVATE KEY/.test(k))) fail('that is a private key. Pass the PUBLIC key lines only (the .pub files); nothing was sent or paid');
  const bad = keys.find((k) => k.length > 1023 || !PUBLIC_KEY.test(k));
  if (bad !== undefined) fail('each key must be one public key line starting with ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa; nothing was sent or paid');
  return keys;
}

function imageOf(raw: unknown): HomeImage {
  if (raw === undefined || raw === null || raw === '') return 'charter-home';
  if (raw === 'charter-home' || raw === 'charter-hermes') return raw;
  fail('image is charter-home (a plain box) or charter-hermes (Hermes Agent preinstalled); nothing was sent or paid');
}

function waitSeconds(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WAIT_SECONDS;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 10 || n > 240) fail(`waitSeconds is a whole number from 10 to 240; nothing was sent or paid`);
  return n;
}

export function leaseIdOf(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!LEASE_ID.test(s)) fail('leaseId is the 32 lowercase hex characters a rent returned; nothing was sent or paid');
  return s;
}

export interface UsableOffer {
  offerId: string;
  /** Micro-USDC. */
  priceMicro: bigint;
  priceUsdc: string;
}

/**
 * The offers a home with this image can open on, as charter-mcp picks them (`pickFitOffer`): the
 * image runs there, the price is a plain amount above zero, the host is not waiting for the door's
 * funding, and a home slot is free.
 */
export function usableHomeOffers(offers: unknown, image: HomeImage): UsableOffer[] {
  const out: UsableOffer[] = [];
  for (const o of Array.isArray(offers) ? (offers as Offer[]) : []) {
    if (!o || !Array.isArray(o.images) || !o.images.includes(image)) continue;
    const micro = priceMicro(o.usdcPerInterval);
    if (micro === undefined || o.record?.funding === 'waiting' || o.home?.free === 0) continue;
    out.push({ offerId: o.offerId, priceMicro: micro, priceUsdc: microToUsdc(micro) });
  }
  return out;
}

export interface Door {
  answer: OffersAnswer;
  /** The cheapest machine this image can open on. */
  cheapest: UsableOffer;
  /** Micro-USDC charter-mcp's ledger has for today (UTC). */
  spentMicro: bigint;
}

/**
 * Reads the offers (free) and applies the agent's caps before anything that could pay: charter-mcp
 * must report the agent's own caps (it was started with them, so it will not sign past them), and
 * the cheapest hour must fit under the per-action cap and under what is left of the day's cap. An
 * extend pays the lease's own open-time price, which only charter-mcp knows; it checks that price
 * against the same caps before it signs.
 */
export async function readDoor(service: CharterService, caps: Caps, image: HomeImage): Promise<Door> {
  if (caps.perAction === 0n) fail(`${SETTING.PER_ACTION} is 0, so this agent pays nothing. The operator raises it to rent or extend; nothing was paid.`);
  const a = await service.call('charter_offers');
  if (!a.ok) fail(`cannot read the offers: ${a.error}. Nothing was sent or paid.`);
  const v = a.value as Partial<OffersAnswer> | null;
  if (!v || !Array.isArray(v.offers)) fail('charter-mcp answered the offers with no list; nothing was sent or paid');
  if (v.maxUsdcPerHour !== caps.perActionUsdc || v.maxUsdcPerDay !== caps.perDayUsdc) {
    fail(
      `charter-mcp reports caps of ${String(v.maxUsdcPerHour)} USDC per hour and ${String(v.maxUsdcPerDay)} per day, not this agent's ${caps.perActionUsdc} and ${caps.perDayUsdc}: it was not started with the agent's settings, so the paid actions stay off. Nothing was paid.`,
    );
  }
  const usable = usableHomeOffers(v.offers, image);
  if (usable.length === 0) fail(`no machine on sale runs ${image} right now (the offers list ${v.offers.length}). Try again later; nothing was paid.`);
  const cheapest = usable.reduce((l, r) => (r.priceMicro < l.priceMicro ? r : l));
  if (cheapest.priceMicro > caps.perAction) {
    fail(`one interval costs ${cheapest.priceUsdc} USDC, over this agent's cap of ${caps.perActionUsdc} USDC per paid action (${SETTING.PER_ACTION}). Nothing was paid.`);
  }
  const spentMicro = amountMicro(v.spentTodayUsdc);
  if (spentMicro === undefined) fail(`charter-mcp's spent-today is not a plain USDC amount (${JSON.stringify(v.spentTodayUsdc)}); nothing was paid.`);
  if (spentMicro + cheapest.priceMicro > caps.perDay) {
    fail(
      `the day's cap: ${microToUsdc(spentMicro)} of ${caps.perDayUsdc} USDC spent today (UTC) and one interval costs at least ${cheapest.priceUsdc}. The operator raises it with ${SETTING.PER_DAY}. Nothing was paid.`,
    );
  }
  return { answer: v as OffersAnswer, cheapest, spentMicro };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readLease(service: CharterService, leaseId: string): Promise<LeaseView | undefined> {
  const l = await service.call('charter_lease', { leaseId });
  if (!l.ok) return undefined;
  const lease = (l.value as { lease?: Partial<LeaseView> } | null)?.lease;
  return lease && typeof lease === 'object' ? (lease as LeaseView) : undefined;
}

/** Waits up to `waitSeconds` for the host to publish the home's SSH address, reading the lease (free) every ten seconds. */
async function waitForSsh(service: CharterService, leaseId: string, waitSeconds: number): Promise<LeaseView | undefined> {
  const until = Date.now() + waitSeconds * 1000;
  for (;;) {
    const lease = await readLease(service, leaseId);
    if (!lease || lease.ssh || lease.state !== 'running' || Date.now() >= until) return lease;
    await sleep(Math.min(POLL_MS, Math.max(0, until - Date.now())));
  }
}

const sshLine = (lease: LeaseView | undefined): string =>
  lease?.ssh
    ? `SSH: ${lease.ssh.how} (plain SSH to a public address; the host's operator can read the disk).`
  : 'The SSH address is not published yet: the lease shows it once the host opens the home, about a minute. Read the lease again before paying for more time.';

const paid = (usdc: string | undefined, tx: string | undefined): string =>
  `${usdc ?? 'an unknown amount of'} USDC on Base${tx ? ` (transaction ${tx})` : ' (no transaction hash was returned; read the wallet before paying again)'}`;

const capsLine = (caps: Caps): string =>
  `This agent may spend at most ${caps.perActionUsdc} USDC per paid action and ${caps.perDayUsdc} USDC a day (UTC); read the offers (free) to see what was spent today.`;

function offerLines(offers: Offer[]): string[] {
  return offers.map((o) => {
    const home = o.home
      ? `; home: ${o.home.diskGiB ?? '?'} GiB disk kept ${o.home.retentionDays ?? '?'} days, ${o.home.free ?? '?'} of ${o.home.slots ?? '?'} slots free${o.home.tested ? ', tested' : ''}`
      : '';
    const record = o.record
      ? `; record: ${o.record.probesPassed ?? '?'} probes passed, ${o.record.leasesFinished ?? '?'} leases finished${typeof o.record.successRate === 'number' ? `, ${Math.round(o.record.successRate * 100)}% success` : ''}`
      : '';
    return `- ${o.offerId}: ${o.usdcPerInterval} USDC per ${o.intervalSeconds} s, ${o.cpu} CPU, ${o.memoryMiB} MiB${home}${record}; images: ${(o.images ?? []).join(', ')}`;
  });
}

export const readOffersAction: Action = {
  name: READ_OFFERS,
  similes: ['CHARTER_OFFERS', 'LIST_CHARTER_MACHINES', 'CHARTER_PRICES'],
  description:
    'Free. The machines Charter has on sale right now: the price of an interval in USDC (hosts set their own), CPU, memory, the images each runs, whether it offers a Linux home, and the host\'s record. Also says what this agent may spend (its caps) and what it spent today. Costs nothing. Read this before renting.',
  validate: async () => true,
  handler: async (runtime: IAgentRuntime): Promise<ActionResult> => {
    try {
      const service = charterService(runtime);
      const caps = service.caps();
      const a = await service.call('charter_offers');
      if (!a.ok) return refusal(`cannot read the offers: ${a.error}`);
      const v = a.value as Partial<OffersAnswer> | null;
      if (!v || !Array.isArray(v.offers)) return refusal('charter-mcp answered the offers with no list');
      const offers = v.offers as Offer[];
      const text = [
        'Charter machines on sale (USDC; hosts are run by independent operators, not vetted by Charter):',
        ...(offers.length > 0 ? offerLines(offers) : ['- none']),
        `This agent may spend at most ${caps.perActionUsdc} USDC per paid action and ${caps.perDayUsdc} USDC a day (UTC); spent today: ${String(v.spentTodayUsdc ?? 'unknown')} USDC.`,
        v.docs ? `Docs: ${v.docs}` : '',
      ]
        .filter((l) => l !== '')
        .join('\n');
      return { success: true, text, data: { offers, spentTodayUsdc: v.spentTodayUsdc ?? null, caps: { perActionUsdc: caps.perActionUsdc, perDayUsdc: caps.perDayUsdc } } };
    } catch (e) {
      return refusal(e instanceof Error ? e.message : String(e));
    }
  },
  exampleCalls: [
    { user: 'What machines does Charter have on sale?', actions: [READ_OFFERS] },
    { user: 'How much would a Charter home cost me, and what may you spend?', actions: [READ_OFFERS] },
  ],
};

export const rentHomeAction: Action = {
  name: RENT_HOME,
  similes: ['CHARTER_RENT_HOME', 'RENT_A_CHARTER_HOME', 'OPEN_A_CHARTER_HOME'],
  description:
    'PAID. Opens a Linux home of the operator\'s own on Charter (Debian, 1 CPU, 1 GiB memory, login "tenant", disk kept 7 days after the lease ends) and pays its first hour from this agent\'s Charter wallet in USDC on Base. Never pays more than CHARTER_MAX_USDC_PER_ACTION for this call or CHARTER_MAX_USDC_PER_DAY in a day, and refuses before paying when the cheapest hour would. Needs the operator\'s SSH PUBLIC key lines (never a private key): the same keys open the same disk again. Returns the lease id, the Base transaction, the time paid through and, once the host opens it, the SSH command. Hosts are independent operators who can read the disk. Read the offers first; ask the operator before paying.',
  validate: async () => true,
  parameters: [
    { name: 'sshPublicKeys', description: '1 to 8 SSH public key lines (the contents of the .pub files), the keys that will log in', required: true, schema: { type: 'array', items: { type: 'string' } } },
    { name: 'image', description: 'charter-home (default) is a plain box; charter-hermes has Hermes Agent preinstalled', required: false, schema: { type: 'string', enum: [...HOME_IMAGES] } },
    { name: 'waitSeconds', description: `how long to wait for the SSH address before returning the lease id (10 to 240, default ${DEFAULT_WAIT_SECONDS})`, required: false, schema: { type: 'number', minimum: 10, maximum: 240 } },
  ],
  handler: async (runtime: IAgentRuntime, _message: Memory, _state?: State, options?: unknown): Promise<ActionResult> => {
    try {
      const p = paramsOf(options);
      const keys = sshPublicKeys(p.sshPublicKeys);
      const image = imageOf(p.image);
      const wait = waitSeconds(p.waitSeconds);
      const service = charterService(runtime);
      const caps = service.caps();
      await readDoor(service, caps, image);
      const r = await service.call('charter_rent_home', { sshKeys: keys, ...(image === 'charter-home' ? {} : { image }) });
      if (!r.ok) return refusal(r.error);
      const rented = (r.value ?? {}) as Partial<Rented>;
      if (!LEASE_ID.test(String(rented.leaseId ?? ''))) {
        return refusal(
          `charter-mcp's rent answer names no lease id, so whether the payment was signed is unknown: ${JSON.stringify(r.value).slice(0, 300)}. Read the wallet (spent today) before paying again.`,
        );
      }
      const lease = await waitForSsh(service, rented.leaseId!, wait);
      const text = [
        `Opened a Charter home and paid its first hour: lease ${rented.leaseId}, ${paid(rented.paidUsdc, rented.tx)}, paid through ${rented.paidThrough ?? 'unknown'}.`,
        sshLine(lease),
        capsLine(caps),
      ].join('\n');
      return { success: true, text, data: { ...rented, lease: lease ?? null } };
    } catch (e) {
      return refusal(e instanceof Error ? e.message : String(e));
    }
  },
  exampleCalls: [
    {
      user: 'Rent me a Charter home with my key',
      actions: [RENT_HOME],
      params: { [RENT_HOME]: { sshPublicKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExam user@laptop'] } },
    },
  ],
};

export const extendHomeAction: Action = {
  name: EXTEND_HOME,
  similes: ['CHARTER_EXTEND_HOME', 'EXTEND_A_CHARTER_HOME', 'KEEP_MY_CHARTER_HOME'],
  description:
    'PAID. Pays one more hour on a Charter home this agent opened (its lease id), at the lease\'s own open-time price, from this agent\'s Charter wallet in USDC on Base, before the paid time runs out. Never pays more than CHARTER_MAX_USDC_PER_ACTION for this call or CHARTER_MAX_USDC_PER_DAY in a day, and refuses before paying when the hour would. Returns the Base transaction and the time paid through.',
  validate: async () => true,
  parameters: [{ name: 'leaseId', description: 'the lease id the rent returned (32 lowercase hex characters)', required: true, schema: { type: 'string', pattern: '^[0-9a-f]{32}$' } }],
  handler: async (runtime: IAgentRuntime, _message: Memory, _state?: State, options?: unknown): Promise<ActionResult> => {
    try {
      const leaseId = leaseIdOf(paramsOf(options).leaseId);
      const service = charterService(runtime);
      const caps = service.caps();
      await readDoor(service, caps, 'charter-home');
      const r = await service.call('charter_extend', { leaseId, hours: 1 });
      if (!r.ok) return refusal(r.error);
      const ext = r.value as Partial<Extended> | null;
      if (ext?.hoursPaid !== 1) return refusal(ext?.stopped ?? 'charter-mcp paid no hour on this lease; nothing more was paid.');
      const lease = await readLease(service, leaseId);
      const text = [`Paid one more hour on lease ${leaseId}: ${paid(ext.paidUsdc, ext.txs?.[0])}, paid through ${ext.paidThrough ?? 'unknown'}.`, sshLine(lease), capsLine(caps)].join('\n');
      return { success: true, text, data: { ...ext, lease: lease ?? null } };
    } catch (e) {
      return refusal(e instanceof Error ? e.message : String(e));
    }
  },
  exampleCalls: [{ user: 'Keep my Charter home running another hour', actions: [EXTEND_HOME], params: { [EXTEND_HOME]: { leaseId: '0123456789abcdef0123456789abcdef' } } }],
};

export const charterActions: Action[] = [readOffersAction, rentHomeAction, extendHomeAction];
