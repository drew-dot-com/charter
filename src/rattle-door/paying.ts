import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader } from '@x402/core/http';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { BatchSettlementEvmScheme, InMemoryChannelStorage } from '@x402/evm/batch-settlement/server';
import { createBatchSettlementEIP3009DepositPayload } from '@x402/evm/batch-settlement/client';
import express, { type Request } from 'express';
import type { Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { seeded } from '../door/test-core.js';
import { headerOf, idOf, signVoucher, type Config } from '../rattle-host/payments.js';
import { BASE_USDC, MIN_WINDOW_SECONDS, WITHDRAW_DELAY_SECONDS, claimSigner, paymentIdOf, type X402Config } from '../x402/seller.js';
import { askDoor } from './ask.js';
import { gateFor } from './gate.js';
import { DOOR, RENTER, TRANSFER, honest, type TownChain } from './town.js';

/**
 * Payments of a renter, right ones and wrong ones, and what the door in TypeScript makes of them: `paymentIdOf`, the window, and then the library's server with
 * a facilitator that is the town's. The keys hold nothing anywhere.
 */

export const NETWORK = 'eip155:8453';
const CLAIM_KEY: Hex = `0x${'ab'.repeat(32)}`;
export const CLAIM = claimSigner(CLAIM_KEY).address;
export const PAY_TO = DOOR.address;
export const STRANGER = privateKeyToAccount(`0x${'ef'.repeat(32)}`);
/** A second without a fraction. */
export const NOW = 1_766_500_000_000;
const T = NOW / 1000;
const LEASE = '0123456789abcdef'.repeat(2);
export const PATHS = { tick: `/v1/leases/${LEASE}/ticks`, rent: '/v1/rent' } as const;

/** What the door's 402 says for this price, by its own gate. */
export async function requiredOf(price: bigint): Promise<Record<'tick' | 'rent', PaymentRequired & { url: string }>> {
  const cfg: X402Config = { payTo: PAY_TO, network: NETWORK, facilitatorUrl: 'http://127.0.0.1:9', claimKey: CLAIM_KEY, channelDir: '.' };
  const app = express();
  app.use(gateFor(cfg, () => price, true));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const of = async (path: string) => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
      return { ...decodePaymentRequiredHeader((await fetch(url, { method: 'POST' })).headers.get('payment-required')!), url };
    };
    return { tick: await of(PATHS.tick), rent: await of(PATHS.rent) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** The offer of `charter-door ask`, for the same. */
export const offerOf = (folder: string, route: 'tick' | 'rent', price: bigint, url: string): unknown[] => [folder, route, PATHS[route], PAY_TO, CLAIM.toLowerCase(), true, Number(price), url];

export interface Paid {
  x402Version: number;
  resource?: unknown;
  extensions?: Record<string, unknown>;
  accepted: PaymentRequirements;
  payload: Record<string, any>;
}

/** As a client makes one: it repeats the resource and the extensions. */
const around = (required: PaymentRequired, scheme: string, payload: Record<string, unknown>): Paid => structuredClone({
  x402Version: 2, resource: required.resource, extensions: required.extensions, accepted: required.accepts.find((it) => it.scheme === scheme)!, payload,
});

export async function exactOf(required: PaymentRequired, nonce: Hex, change: Record<string, string> = {}, who: PrivateKeyAccount = RENTER, seconds = T): Promise<Paid> {
  const wanted = required.accepts.find((it) => it.scheme === 'exact')!;
  const authorization: Record<string, string> = { from: RENTER.address, to: wanted.payTo, value: wanted.amount, validAfter: String(seconds - 60), validBefore: String(seconds + 300), nonce, ...change };
  const signature = await who.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC }, types: TRANSFER, primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: BigInt(authorization.value!), validAfter: BigInt(authorization.validAfter!), validBefore: BigInt(authorization.validBefore!) } as never,
  });
  return around(required, 'exact', { signature, authorization });
}

export const configOf = (salt: number, change: Partial<Config> = {}): Config => ({
  payer: RENTER.address, payerAuthorizer: RENTER.address, receiver: PAY_TO, receiverAuthorizer: CLAIM, token: BASE_USDC, withdrawDelay: WITHDRAW_DELAY_SECONDS, salt: `0x${salt.toString(16).padStart(64, '0')}`, ...change,
});

export async function channelOf(required: PaymentRequired, signed: bigint, deposit: bigint | undefined, config: Config, who: PrivateKeyAccount = RENTER): Promise<Paid> {
  const accepted = required.accepts.find((it) => it.scheme === 'batch-settlement')!;
  if (deposit !== undefined) return around(required, 'batch-settlement', (await createBatchSettlementEIP3009DepositPayload(who, 2, accepted, config as never, deposit.toString(), signed.toString())).payload as never);
  const channelId = idOf(config);
  return around(required, 'batch-settlement', { type: 'voucher', channelConfig: config, voucher: { channelId, maxClaimableAmount: signed.toString(), signature: await signVoucher(who, channelId, signed) } });
}

const twice = (sent: Paid, name: string): string => {
  const text = JSON.stringify(sent);
  const at = text.lastIndexOf(`"${name}":`);
  // The first one is wrong, and JSON.parse takes the last.
  return Buffer.from(`${text.slice(0, at)}"${name}":"0",${text.slice(at)}`).toString('base64');
};

/** What is wrong, by the scheme, and which answer it gets: a 400 with its code, a no of the 402 before the facilitator is asked, or its no. `yes`: the door does not mind. `stricter`: only Rattle says 400. `crossed`: Rattle says that it is not for this, and the other door says no later. */
export const WRONG: Record<string, 'bad_payment' | 'authorization_window' | 'terms' | 'echo' | 'facilitator' | 'yes' | 'stricter' | 'crossed'> = {
  'exact: another network': 'terms', 'exact: another asset': 'terms', 'exact: another address': 'terms', 'exact: another amount': 'terms', 'exact: another name in extra': 'terms',
  'exact: signed for another address': 'facilitator', 'exact: signed for another amount': 'facilitator', 'exact: a stranger signed': 'facilitator',
  'exact: a short signature': 'facilitator', 'exact: a bit of the signature': 'facilitator', 'exact: no signature': 'facilitator',
  'exact: under 110 s left': 'authorization_window', 'exact: not good yet': 'authorization_window', 'exact: over 300 s': 'yes',
  'exact: a window that is a number': 'bad_payment', 'exact: a window of 16 digits': 'bad_payment', 'exact: a short nonce': 'bad_payment', 'exact: a short address': 'bad_payment', 'exact: no authorization': 'bad_payment', 'exact: Permit2 beside it': 'bad_payment',
  'exact: from twice': 'stricter', 'exact: nonce twice': 'stricter', 'exact: value twice': 'stricter', 'exact: value in hex': 'stricter',
  'exact: another resource': 'yes', 'exact: no resource': 'yes', 'exact: no extensions': 'yes', 'exact: another builder code': 'echo', 'exact: another input': 'echo', 'exact: an extension more': 'yes', 'exact: a member more': 'yes',
  'exact: other capitals': 'yes', 'exact: what is accepted is a channel': 'crossed', 'exact: not base64': 'bad_payment', 'exact: not JSON': 'bad_payment', 'exact: empty': 'bad_payment',
  'channel: another network': 'terms', 'channel: another asset': 'terms', 'channel: another address': 'terms', 'channel: another amount': 'terms',
  'channel: another receiver': 'facilitator', 'channel: another token': 'facilitator', 'channel: another delay': 'facilitator', 'channel: another claim address': 'facilitator', 'channel: the id of other settings': 'facilitator',
  'channel: a stranger signed': 'facilitator', 'channel: a bit of the signature': 'facilitator', 'channel: over the balance': 'facilitator',
  'channel: a deposit with under 110 s left': 'authorization_window', 'channel: a deposit that is not good yet': 'authorization_window', 'channel: a deposit with Permit2 beside it': 'bad_payment', 'channel: a deposit with no authorization': 'bad_payment',
  'channel: an authorization beside it': 'bad_payment', 'channel: a short id': 'bad_payment', 'channel: no payer': 'bad_payment', 'channel: a total in hex': 'bad_payment', 'channel: a total twice': 'stricter',
  'channel: another builder code': 'echo', 'channel: another resource': 'yes', 'channel: other capitals': 'yes', 'channel: what is accepted is exact': 'crossed',
};

/** Of those that are the facilitator's no in the other door, what Rattle says itself with nobody asked. Of the others it says nothing, and asks. */
export const OURS: Record<string, string> = {
  'channel: another receiver': 'receiver', 'channel: another claim address': 'claimer', 'channel: another token': 'token', 'channel: another delay': 'delay', 'channel: the id of other settings': 'channel',
};

export interface Compared {
  /** By what was wrong, or `exact`, `voucher` and `deposit` for one with nothing wrong. */
  counts: Record<string, number>;
  /** How many of them each of the two takes. */
  taken: number;
  faults: string[];
}

/** One payment with this fault. */
async function made(wrong: string, required: PaymentRequired, price: bigint, below: (n: number) => number): Promise<{ header: string; balance: bigint }> {
  const nonce: Hex = `0x${Array.from({ length: 8 }, () => below(2 ** 31).toString(16).padStart(8, '0')).join('')}`;
  const is = (what: string): boolean => wrong.endsWith(`: ${what}`);
  const isExact = wrong.startsWith('exact');
  const signedBy = is('a stranger signed') ? STRANGER : RENTER;
  let sent: Paid;
  let balance = 0n;
  if (isExact) {
    const change: Record<string, string> = {};
    if (is('signed for another address')) change.to = STRANGER.address;
    if (is('signed for another amount')) change.value = String(price + BigInt([1, -1, 1000][below(3)]!));
    if (is('under 110 s left')) change.validBefore = String(T + below(MIN_WINDOW_SECONDS));
    if (is('not good yet')) change.validAfter = String(T + 1 + below(1000));
    if (is('over 300 s')) change.validBefore = String(T + 301 + below(1_000_000));
    // At its edges.
    if (wrong === 'exact') [change.validAfter, change.validBefore] = [String(T - below(100)), String(T + MIN_WINDOW_SECONDS + below(191))];
    sent = await exactOf(required, nonce, change, signedBy);
  } else {
    const config = configOf(1 + below(1000), {
      ...(is('another receiver') ? { receiver: STRANGER.address } : {}), ...(is('another token') ? { token: STRANGER.address } : {}),
      ...(is('another delay') ? { withdrawDelay: 3601 } : {}), ...(is('another claim address') ? { receiverAuthorizer: STRANGER.address } : {}),
    });
    const signed = price * BigInt(1 + below(50));
    const isDeposit = wrong === 'deposit' || wrong.includes('deposit') || (wrong !== 'voucher' && below(3) === 0);
    balance = is('over the balance') ? signed - 1n : signed + BigInt(below(1000));
    const deposit = isDeposit ? balance - balance / 2n : undefined;
    if (deposit !== undefined) balance -= deposit;
    sent = await channelOf(required, signed, deposit, config, signedBy);
    const { voucher } = sent.payload;
    if (is('the id of other settings')) {
      voucher.channelId = idOf({ ...config, withdrawDelay: 3601 });
      voucher.signature = await signVoucher(RENTER, voucher.channelId, signed);
    }
  }
  const { accepted, payload } = sent;
  const erc = payload.deposit?.authorization?.erc3009Authorization as Record<string, string> | undefined;
  const id = isExact ? payload.authorization as Record<string, any> : payload.voucher as Record<string, any>;
  const signer = isExact ? payload : payload.voucher as Record<string, any>;
  if (erc) [erc.validAfter, erc.validBefore] = is('a deposit that is not good yet') ? [String(T + 1), String(T + 300)] : is('a deposit with under 110 s left') ? [String(T - 9), String(T + 109)] : [erc.validAfter!, erc.validBefore!];
  if (is('what is accepted is a channel') || is('what is accepted is exact')) sent.accepted = required.accepts.find((it) => it.scheme !== accepted.scheme)!;
  if (is('another network')) accepted.network = 'eip155:84532';
  if (is('another asset')) accepted.asset = STRANGER.address;
  if (is('another address')) accepted.payTo = STRANGER.address;
  if (is('another amount')) accepted.amount = String(price + 1n);
  if (is('another name in extra')) accepted.extra = { ...accepted.extra, name: 'USDC' };
  if (is('a short signature')) signer.signature = signer.signature.slice(0, -2);
  if (is('no signature')) delete signer.signature;
  if (is('a bit of the signature')) {
    const bytes = Buffer.from(signer.signature.slice(2), 'hex');
    const place = below(64);
    bytes[place] = bytes[place]! ^ (1 << below(8));
    signer.signature = `0x${bytes.toString('hex')}`;
  }
  if (is('a window that is a number')) id.validBefore = Number(id.validBefore);
  if (is('a window of 16 digits')) id.validBefore = '1'.repeat(16);
  if (is('a short nonce')) id.nonce = id.nonce.slice(0, -1);
  if (is('a short address')) id.from = id.from.slice(0, -1);
  if (is('no authorization')) delete payload.authorization;
  if (is('Permit2 beside it')) payload.permit2Authorization = below(2) ? {} : null;
  if (is('value in hex')) id.value = `0x${BigInt(id.value).toString(16)}`;
  if (is('another resource')) sent.resource = [{ ...(sent.resource as object), url: 'https://elsewhere.example/' }, 'a', null, { ...(sent.resource as object), description: 'x' }][below(4)];
  if (is('no resource')) delete sent.resource;
  if (is('no extensions')) delete sent.extensions;
  if (is('another builder code')) sent.extensions!['builder-code'] = { info: { a: 'another' } };
  if (is('another input')) (sent.extensions!.bazaar as any).info.input.method = 'GET';
  if (is('an extension more')) sent.extensions!.more = { info: {} };
  if (is('a member more')) ([sent, payload, id][below(3)] as Record<string, unknown>).more = [1.5, null, { a: [] }][below(3)];
  if (is('other capitals')) {
    // viem takes an address with capitals only as a checksum.
    if (isExact) [id.from, id.nonce] = [id.from.toLowerCase(), `0x${id.nonce.slice(2).toUpperCase()}`];
    else payload.channelConfig = { ...payload.channelConfig, payer: payload.channelConfig.payer.toLowerCase(), receiver: payload.channelConfig.receiver.toLowerCase() };
  }
  if (is('a deposit with Permit2 beside it')) payload.deposit.authorization.permit2Authorization = {};
  if (is('a deposit with no authorization')) payload.deposit.authorization = {};
  if (is('an authorization beside it')) payload.authorization = {};
  if (is('a short id')) id.channelId = id.channelId.slice(0, -1);
  if (is('no payer')) delete payload.channelConfig.payer;
  if (is('a total in hex')) id.maxClaimableAmount = `0x${BigInt(id.maxClaimableAmount).toString(16)}`;
  const named = /: (from|nonce|value) twice$/.exec(wrong)?.[1] ?? (is('a total twice') ? 'maxClaimableAmount' : undefined);
  const header = named ? twice(sent, named) : is('not base64') ? `${headerOf(sent).slice(0, -4)}!` : is('not JSON') ? Buffer.from(JSON.stringify(sent).slice(0, -1)).toString('base64') : is('empty') ? '' : headerOf(sent);
  return { header, balance };
}

export async function compare(seed: number, count: number, folder: string): Promise<Compared> {
  Date.now = () => NOW;
  const below = seeded(seed);
  const prices = await Promise.all(Array.from({ length: 4 }, async () => {
    const price = BigInt(1000 + below(20_000));
    return { price, required: await requiredOf(price) };
  }));
  const chain: TownChain = { block: 1000n, balances: new Map([[RENTER.address.toLowerCase(), 10n ** 15n]]), nonces: new Map(), channels: new Map() };
  const facilitator = async (payload: PaymentPayload, wanted: PaymentRequirements) => (await honest(chain, '/verify', { paymentPayload: payload, paymentRequirements: wanted } as never)) as never;
  const client = {
    getSupported: async () => ({ kinds: ['batch-settlement', 'exact'].map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })), extensions: [], signers: {} }),
    verify: facilitator,
  } as unknown as FacilitatorClient;
  // As `buildSchemes` of src/x402/seller.ts, with the door's 0 for the age of what is known of a channel.
  const storage = new InMemoryChannelStorage();
  const batch = new BatchSettlementEvmScheme(PAY_TO, { storage, receiverAuthorizerSigner: claimSigner(CLAIM_KEY), withdrawDelay: WITHDRAW_DELAY_SECONDS, onchainStateTtlMs: 0 });
  const server = new x402ResourceServer(client).register(NETWORK, batch).register(NETWORK, new ExactEvmScheme());
  await server.initialize();

  const theirs = async (header: string, required: PaymentRequired): Promise<{ why?: string; id?: unknown }> => {
    const id = paymentIdOf({ headers: { 'payment-signature': header } } as unknown as Request);
    if (typeof id === 'string') return { why: id === 'none' ? 'missing' : 'bad_payment' };
    // As `admitPayment` of src/door/server.ts.
    if (id.validAfter !== undefined && (id.validAfter > T || id.validBefore! < T + MIN_WINDOW_SECONDS)) return { why: 'authorization_window' };
    const window = id.validAfter === undefined ? null : [id.validAfter, id.validBefore];
    const told = id.kind === 'exact' ? [id.from, id.nonce, String(id.value), window] : [id.from, id.channelId, id.maxClaimable, window];
    const p = decodePaymentSignatureHeader(header);
    const match = server.findMatchingRequirements(required.accepts, p);
    if (!match) return { why: 'No matching payment requirements', id: told };
    const echo = server.validateExtensions(required, p);
    if (!echo.valid) return { why: 'extension_echo_mismatch', id: told };
    const said = await server.verifyPayment(p, match).catch((e: unknown) => ({ isValid: false, invalidReason: String(e) }));
    return said.isValid ? { id: told } : { why: `facilitator: ${said.invalidReason}`, id: told };
  };

  const out: Compared = { counts: {}, taken: 0, faults: [] };
  const kinds = Object.keys(WRONG);
  const cases: { about: string; wrong: string; route: 'tick' | 'rent'; at: number; header: string; balance: bigint; said: Awaited<ReturnType<typeof theirs>> }[] = [];
  for (let n = 0; n < count; n++) {
    const wrong = below(2) === 0 ? ['exact', 'voucher', 'deposit'][below(3)]! : kinds[below(kinds.length)]!;
    const at = below(prices.length);
    const route = below(2) ? 'tick' : 'rent';
    const required = prices[at]!.required[route];
    const { header, balance } = await made(wrong, required, prices[at]!.price, below);
    chain.channels.clear();
    chain.nonces.clear();
    const id = wrong.startsWith('exact') ? undefined : (JSON.parse(Buffer.from(header, 'base64').toString()) as Paid).payload.channelConfig as Config;
    const channel = id?.payer ? idOf(id).toLowerCase() : undefined;
    if (channel) chain.channels.set(channel, { balance, claimed: 0n });
    const said = await theirs(header, required);
    for (const it of await storage.list()) await storage.updateChannel(it.channelId, () => undefined);
    cases.push({ about: `${seed}/${n}: ${wrong}, ${route}`, wrong, route, at, header, balance, said });
  }

  // All of one offer in one question.
  const groups = new Map<string, number[]>();
  cases.forEach((c, i) => { const key = `${c.at} ${c.route}`; groups.set(key, [...(groups.get(key) ?? []), i]); });
  const asked = [...groups.values()].flatMap((all) => Array.from({ length: Math.ceil(all.length / 500) }, (_, k) => all.slice(k * 500, (k + 1) * 500)));
  const answers = await askDoor(asked.map((all) => {
    const { at, route } = cases[all[0]!]!;
    const { price, required } = prices[at]!;
    return { op: 'P', bytes: Buffer.from(JSON.stringify([offerOf(folder, route, price, required[route].url), NOW, all.map((i) => [['PAYMENT-SIGNATURE', cases[i]!.header]])])) };
  }), [], 120_000);
  answers.forEach((answer, k) => {
    if (!answer.ok) return void out.faults.push(`a question was refused: ${answer.bytes.toString()}`);
    (JSON.parse(answer.bytes.toString()) as [string, unknown[]?, (string | null)?][]).forEach(([kind, id, why], j) => {
      const { about, wrong, said } = cases[asked[k]![j]!]!;
      const fault = (what: string): void => void out.faults.push(`${about}: ${what}. Rattle: ${JSON.stringify([kind, id, why])}. The other door: ${JSON.stringify(said)}`);
      out.counts[wrong] = (out.counts[wrong] ?? 0) + 1;
      const expected = WRONG[wrong] ?? 'yes';
      const isAsked = kind === 'exact' || kind === 'channel';
      if (expected === 'stricter') {
        if (kind !== 'bad_payment') fault('it was to be refused as bad_payment');
        return;
      }
      if (expected === 'bad_payment' || expected === 'authorization_window') {
        if (kind !== expected || said.why !== expected) fault(`it was to be ${expected}`);
        return;
      }
      if (!isAsked) return fault('only Rattle says 400');
      if (JSON.stringify(id!.slice(0, 4)) !== JSON.stringify(said.id)) fault('they read another payment');
      const isTheirsOurs = expected === 'terms' ? why === 'No matching payment requirements' && said.why === why
        : expected === 'crossed' ? why === 'No matching payment requirements' && said.why !== undefined
        : expected === 'echo' ? why === 'extension_echo_mismatch' && said.why === why
          // What Rattle refuses here by itself (`OURS`) the facilitator refuses too.
          : expected === 'facilitator' ? said.why?.startsWith('facilitator: ') && why === (OURS[wrong] ?? null)
            : why === null && said.why === undefined;
      if (!isTheirsOurs) fault(`it was to be ${expected}`);
      if (said.why === undefined) out.taken++;
    });
  });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = await compare(Number(process.argv[2]), Number(process.argv[3]), process.argv[4]!);
  process.stdout.write(JSON.stringify({ ...out, faults: out.faults.slice(0, 20) }));
}
