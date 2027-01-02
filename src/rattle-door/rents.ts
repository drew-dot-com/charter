// For tests of opens and rents: the bodies, the keys of homes, and what became of a lease.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import type { DoorLease } from '../door/ledger.js';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';
import { headerOf } from '../rattle-host/payments.js';
import type { Sent } from './both.js';
import { LEDGER_FILE } from './made.js';
import type { Call, Town } from './town.js';

/** A key of ed25519 for a home of its own. */
export function keyOf(n: number): string {
  const field = (it: Buffer): Buffer => { const size = Buffer.alloc(4); size.writeUInt32BE(it.length); return Buffer.concat([size, it]); };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(Buffer.alloc(32, n + 1))]).toString('base64')}`;
}
export const homeOf = (n: number): string => homeIdOf(normalizeSshKeys([keyOf(n)])!);
export const home = (n: number): Record<string, unknown> => ({ home: { sshKeys: [keyOf(n)] } });
export const FETCH = { urls: ['https://a.example/x'] };
export const PYTHON = { python: { script: 'print(1)' } };
export const RATTLE = { rattle: { files: { 'src/main.rt': 'fn main() {}' } } };
export const offerId = (it: Town, k = 0): string => `${it.hosts[k]!.id}:${it.hosts[k]!.offer.id}`;

export const openOf = (body: unknown, more: Partial<Sent> = {}): Sent => ({ method: 'POST', path: '/v1/leases', body, ...more });
export const rentOf = (body: unknown, more: Partial<Sent> = {}): Sent => ({ method: 'POST', path: '/v1/rent', body, ...more });

export const isOpen = ({ method, path }: Call): boolean => method === 'POST' && path === '/v1/leases';
/** How often a door had a host open a lease. */
export const opens = (it: Town, door = 1): number => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && isOpen(call)).length;
export const ledgerOf = (it: Town, door = 1): DoorLease[] => JSON.parse(readFileSync(join(it.doors[door]!.dataDir, LEDGER_FILE), 'utf8')) as DoorLease[];

let clients = 0;
/** What the doors ask for this rent. Both are asked, so that their logs stay the same. */
export async function asksRent(it: Town, body: unknown): Promise<PaymentRequired> {
  const from = `10.6.${++clients >> 8}.${clients & 255}`;
  const answers = await Promise.all(it.doors.map((door) => fetch(`${door.url}/v1/rent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify(body) })));
  for (const answer of answers) assert.equal(answer.status, 402, await answer.text());
  return decodePaymentRequiredHeader(answers[0]!.headers.get('payment-required')!);
}
/** A rent with this payment, for both doors. */
export const rentWith = (body: unknown, payment: unknown, headers: Record<string, string> = {}): Sent => rentOf(body, { headers: { 'payment-signature': typeof payment === 'string' ? payment : headerOf(payment), ...headers } });
/** Sends a rent with a payment to one door. */
export async function rentAt(it: Town, door: number, body: unknown, payment: unknown): Promise<{ status: number; body: any; ms: number }> {
  const began = performance.now();
  const from = `10.5.${++clients >> 8}.${clients & 255}`;
  const res = await fetch(`${it.doors[door]!.url}/v1/rent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from, 'payment-signature': headerOf(payment) }, body: JSON.stringify(body) });
  const why = res.headers.get('payment-required');
  return { status: res.status, body: { ...(res.status === 402 && why ? { error: decodePaymentRequiredHeader(why).error } : {}), ...await res.json() as object }, ms: performance.now() - began };
}
/** Of a lease in a ledger, what it had of money. */
export const standOf = (l: DoorLease): unknown[] => [l.ticksPaidToHost, l.ticksPaidByRenter, l.stopped, String((l.losses as unknown as { $bigint?: string }).$bigint ?? l.losses), l.lossKind];
