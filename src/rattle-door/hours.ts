// For tests of paid hours: a town whose doors have leases, renters who pay for them, and what became of it.
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, renameSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import type { PrivateKeyAccount } from 'viem/accounts';
import type { DoorLease } from '../door/ledger.js';
import { newLease } from '../lease.js';
import { headerOf } from '../rattle-host/payments.js';
import type { Lease } from '../types.js';
import { DoorsDiffer, type Difference, type Sent } from './both.js';
import { both, hash, LEDGER_FILE, ledgerFile, offerOf } from './made.js';
import { exactOf, type Paid } from './paying.js';
import { RENTER, type Call, type HostAnswer, type Town } from './town.js';

export const HOUR = 3_600_000;
export const idOf = (n: number): string => (n + 0xb0).toString(16).padStart(32, '8');
export const tickOf = (n: number, index: unknown = 0, more: Partial<Sent> = {}): Sent => ({ method: 'POST', path: `/v1/leases/${idOf(n)}/ticks`, body: { index }, ...more });
export const paid = (n: number, index = 0, pays: 'exact' | 'batch' = 'exact'): Sent => tickOf(n, index, { pays });

export interface Opened { k?: number; ticks?: number; more?: Partial<Omit<DoorLease, 'offer'>>; host?: Partial<Lease> }
export type Files = Record<string, unknown>;

/** The files of a door with these leases, each a home that waits for its first hour or has had some, and the same leases at their hosts. */
export function filesFor(it: Town, leases: Opened[]): Files {
  const at = Date.now() - 1000;
  const file = JSON.parse(ledgerFile(leases.map(({ k = 0, ticks = 0 }, n) => ({ id: idOf(n), offer: offerOf(it, k), createdAt: at, ticks, payer: RENTER.address })))) as DoorLease[];
  for (const [n, { k = 0, ticks = 0, more, host }] of leases.entries()) {
    const homeId = hash(`home ${n}`);
    Object.assign(file[n]!, { homeId, ...more });
    const job = { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAA' }, maxIntervals: 0 } as unknown as Lease['job'];
    const lease = { ...newLease(idOf(n), it.hosts[k]!.offer, job, at, homeId), bootedAt: at, ...(ticks > 0 ? { state: 'running', paidIntervals: ticks, paidThrough: at + ticks * HOUR } : { state: 'awaiting_first_tick' }), ...host } as Lease;
    for (const store of it.hosts[k]!.leases) store.put(lease);
  }
  // The TypeScript door makes the other two for everybody to read, and the Rattle door makes none so (rattle/README.md).
  return { [LEDGER_FILE]: file, 'tick-txs.jsonl': '', 'optin-codes.jsonl': '' };
}
export const withLeases = (leases: Opened[], o: Omit<Parameters<typeof both>[0] & object, 'files'> & { files?: (it: Town) => Files } = {}): Promise<Town> =>
  both({ ...o, files: (it) => ({ ...filesFor(it, leases), ...o.files?.(it) }) });
/** The lease as a door has it. */
export const leaseIn = (it: Town, n: number, door = 1): DoorLease => (JSON.parse(readFileSync(join(it.doors[door]!.dataDir, LEDGER_FILE), 'utf8')) as DoorLease[]).find(({ leaseId }) => leaseId === idOf(n))!;
/** The lines of one of the files that only the Rattle door has, without one that is torn. */
export const journal = (it: Town, name: 'asked' | 'settling'): any[] => readFileSync(join(it.doors.at(-1)!.dataDir, `${name}.jsonl`), 'utf8').split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
/** Those with no end. */
export const openIn = (it: Town, name: 'asked' | 'settling'): any[] => { const all = journal(it, name); return all.filter((a) => a.end === undefined && !all.some((b) => b.n === a.n && b.end !== undefined)); };

export const seconds = (): number => Math.floor(Date.now() / 1000);
let clients = 0;
/** What the doors ask for this hour. Both are asked, so that their logs stay the same. */
export async function asks(it: Town, n: number, index = 0): Promise<PaymentRequired> {
  const from = `10.9.${++clients >> 8}.${clients & 255}`;
  const answers = await Promise.all(it.doors.map((door) => fetch(`${door.url}/v1/leases/${idOf(n)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ index }) })));
  for (const answer of answers) assert.equal(answer.status, 402, await answer.text());
  return decodePaymentRequiredHeader(answers[0]!.headers.get('payment-required')!);
}
/** A host asks for what it always asks for, in so many characters, by something beside it that nobody reads. `grows`: that takes more room once it is written again. */
export const longer = (chars: number, grows = false): HostAnswer => ({
  demand: (required) => {
    const text = JSON.stringify({ ...required, extensions: { more: { info: ['MORE'], schema: {} } } });
    const room = Math.floor(chars / 4) * 3 - text.length;
    return text.replace('"MORE"', grows ? Array.from({ length: Math.floor(room / 5) }, () => '9e20').join(',') : `"${'x'.repeat(room + 4)}"`);
  },
});
export const nonce = (): `0x${string}` => `0x${randomBytes(32).toString('hex')}`;
export const exact = (required: PaymentRequired, who: PrivateKeyAccount = RENTER, change: Record<string, string> = {}): Promise<Paid> => exactOf(required, nonce(), { from: who.address, ...change }, who, seconds());
export const signed = (n: number, index: unknown, payment: unknown, headers: Record<string, string> = {}): Sent => tickOf(n, index, { headers: { 'payment-signature': typeof payment === 'string' ? payment : headerOf(payment), ...headers } });
/** Where the two say why a settlement gave no answer: the library in its own words, and this door in one. */
export const UNCLEAR: Difference = { where: 'header payment-response' };
/** For the last question of a test: lets a difference pass that is only there. */
export const only = (where: RegExp) => (e: unknown): void => { if (!(e instanceof DoorsDiffer) || e.found.some((it) => !where.test(it.where))) throw e; };
export const micro = (v: unknown): string => String((v as { $bigint?: string }).$bigint ?? v);
export const isPaid = ({ method, headers }: Call): boolean => method === 'POST' && headers['payment-signature'] !== undefined;
export const isTick = ({ method, path }: Call): boolean => method === 'POST' && path.endsWith('/ticks');
export const bases = (it: Town, kind: string): number => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === 1 && isTick(call) && (kind !== 'paid' || isPaid(call))).length;

/** Sends a tick with a payment to one door. */
export async function sendTo(it: Town, door: number, n: number, index: number, payment: unknown): Promise<{ status: number; body: any; ms: number }> {
  const began = performance.now();
  const from = `10.8.${++clients >> 8}.${clients & 255}`;
  const res = await fetch(`${it.doors[door]!.url}/v1/leases/${idOf(n)}/ticks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from, 'payment-signature': headerOf(payment) }, body: JSON.stringify({ index }) });
  const why = res.headers.get('payment-required');
  return { status: res.status, body: { ...(res.status === 402 && why ? { error: decodePaymentRequiredHeader(why).error } : {}), ...await res.json() as object }, ms: performance.now() - began };
}
export const paidCalls = (it: Town, door: number): number => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && isTick(call) && isPaid(call)).length;
export const settles = (it: Town, door: number): number => [...it.coinbase.calls, ...it.payai.calls].filter((call) => call.door === door && call.path === '/settle').length;

export type Way = 'pass' | 'hang' | 'leave' | 'lost' | { status: number; body: string };
/** Puts something between a door and its key program, which goes on. `how` says what becomes of each call. `lost`: it is done, and the answer is not given. */
export async function keysBetween(t: { after(f: () => unknown): void }, it: Town, door: number): Promise<{ how: (path: string, body: string) => Way | Promise<Way>; asked: string[]; drop(): void; end(): void }> {
  const at = it.doors[door]!.keys!.socket;
  renameSync(at, `${at}.real`);
  // `drop` ends the calls that hang, and `end` leaves the place to the key program itself.
  const between = { how: (_path: string, _body: string): Way | Promise<Way> => 'pass', asked: [] as string[], drop: (): void => server.closeAllConnections(), end: (): void => { server.closeAllConnections(); server.close(); } };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part)).on('end', async () => {
      between.asked.push(req.url!);
      const how = await between.how(req.url!, String(Buffer.concat(parts)));
      if (how === 'hang') return;
      if (how === 'leave') return void req.socket.destroy();
      if (typeof how === 'object') return void res.writeHead(how.status, { 'content-type': 'application/json' }).end(how.body);
      request({ socketPath: `${at}.real`, path: req.url, method: req.method, headers: req.headers }, (from) => {
        if (how === 'lost') return void from.resume().on('end', () => req.socket.destroy());
        res.writeHead(from.statusCode!, from.headers);
        from.pipe(res);
      }).on('error', () => req.socket.destroy()).end(Buffer.concat(parts));
    });
  }).listen(at);
  await once(server, 'listening');
  t.after(between.end);
  return between;
}
export const isAsk = (path: string): boolean => path === '/v1/ticks';
export const isReport = (path: string): boolean => path.startsWith('/v1/ticks/');
