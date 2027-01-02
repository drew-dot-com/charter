// For tests of the grants and the allowances: records, tokens, and the requests that change them. Each name and text is made up.
import { createHash } from 'node:crypto';
import type { Allowance } from '../door/allowances.js';
import type { Grant } from '../door/grants.js';
import { HOSTS_FILE } from '../door/hosts.js';
import { ask, type Answered } from './compare.js';
import type { Sent } from './both.js';
import { filesFor, type Files, type Opened } from './hours.js';
import { hostsFile, recordOf } from './made.js';
import { homeOf, keyOf } from './rents.js';
import { BILLER_TOKEN, FUND_ADDRESS, FUND_TOKEN, type Town } from './town.js';

export const [GRANTS, ALLOWANCES, FUND_FILE] = ['grants.jsonl', 'allowances.jsonl', 'fund-public.json'];
export const FUND = { authorization: `Bearer ${FUND_TOKEN}` };
export const BILLER = { authorization: `Bearer ${BILLER_TOKEN}` };
export const DAY = 86_400_000;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
/** An id and a token by a number. */
export const madeId = (n: number): string => (n + 0x10).toString(16).padStart(32, 'a');
export const tokenOf = (n: number): string => sha(`token ${n}`);

/** A grant as the TypeScript door writes it when it is new, with `more` where a change would put it. */
export function grantOf(n: number, { updatedAt, ...more }: Partial<Grant> = {}, at = Date.now() - DAY + n): Grant {
  const it: Grant = {
    grantId: madeId(n), state: 'queued', name: `Agent ${n}`, image: 'charter-home', sshKeys: [keyOf(n)], homeId: homeOf(n), pitch: `Pitch ${n}`, tokenHash: sha(tokenOf(n)), createdAt: at, paidHours: 0, renewedByGrantee: false, updatedAt: updatedAt ?? at,
  };
  return Object.assign(it, more);
}
export function allowanceOf(n: number, more: Partial<Allowance> = {}, at = Date.now() - 1000 + n): Allowance {
  return Object.assign({
    allowanceId: madeId(n), state: 'waiting', homeId: homeOf(n), sshKeys: [keyOf(n)], image: 'charter-home', tickMicro: '7000', tokenHash: sha(tokenOf(n)), createdAt: at, updatedAt: at, hoursPaid: 0,
  }, more) as Allowance;
}
export const lines = (all: unknown[]): string => all.map((it) => `${JSON.stringify(it)}\n`).join('');
/** What the fund said just now, so that pitches are taken. */
export const openFund = (more: object = {}): object => ({ address: FUND_ADDRESS, balanceMicro: '5000000', grantsLeft: 3, open: true, reportedAt: Date.now(), ...more });

/** Files with homes: lease `n` is that of `homeOf(n)`, whose disk is on the first host. */
export function homes(it: Town, leases: Opened[], more: Files = {}): Files {
  const own = leases.map((lease, n) => ({ ...lease, more: { homeId: homeOf(n), ...lease.more } }));
  const hosts = hostsFile(it.hosts.map((_, k) => recordOf(it, k))) as { homes: Record<string, string> };
  for (const { more: { homeId } } of own) hosts.homes[homeId!] = it.hosts[0]!.id;
  return { ...filesFor(it, own as Opened[]), [HOSTS_FILE]: hosts, [FUND_FILE]: openFund(), [GRANTS]: '', [ALLOWANCES]: '', ...more };
}

/** The most that the records of one of the two logs may need while a new one is still taken: `GRANTS_MAX_BYTES` and `ALLOWANCES_MAX_BYTES`. */
export const ROOM = 16 * 1024 * 1024;
/** So many bytes of lines with these records, one after another by its number: each is filled with a member that no door knows. */
export function filled(bytes: number, record: (n: number, more: object) => unknown): string {
  const all: string[] = [];
  for (let n = 0, left = bytes; left > 0; n++) {
    const bare = lines([record(n, { later: '' })]).length;
    // The last takes what is left, which is always enough for one.
    const size = left > 3_000_000 ? 1_500_000 : left;
    all.push(lines([record(n, { later: 'x'.repeat(size - bare) })]));
    left -= size;
  }
  return all.join('');
}

const json = (method: string, path: string, body: unknown, headers?: Record<string, string>): Sent => ({ method, path, body, ...(headers ? { headers } : {}) });
export const pitchOf = (n: number, more: object = {}): Record<string, unknown> => ({ name: `Agent ${n}`, pitch: 'I would keep a small shop open.', image: 'charter-home', sshKeys: [keyOf(n)], ...more });
export const pitch = (body: unknown, headers?: Record<string, string>): Sent => json('POST', '/v1/grants', body, headers);
/** What the fund says of a grant. `id` may be `$name`. */
export const says = (id: string, body: unknown, headers: Record<string, string> = FUND): Sent => json('POST', `/v1/fund/grants/${id}`, body, headers);
export const reports = (body: unknown, headers: Record<string, string> = FUND): Sent => json('PUT', '/v1/fund/public', body, headers);
export const bills = (id: string, body: unknown, headers: Record<string, string> = BILLER): Sent => json('POST', `/v1/biller/allowances/${id}`, body, headers);
export const allows = (n: number, more: object = {}, headers?: Record<string, string>): Sent => json('POST', '/v1/allowances', { sshKeys: [keyOf(n)], ...more }, headers);
export const stopsIt = (id: string, headers: Record<string, string> = {}, body: unknown = {}): Sent => json('POST', `/v1/allowances/${id}/stop`, body, headers);

/** One request to one door. A body that is text goes as it is. */
export function tell(it: Town, door: number, { method, path, headers = {}, body }: Sent): Promise<Answered> {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return ask(new URL(it.doors[door]!.url).host, {
    method, target: path, headers: Object.entries({ ...(text === undefined ? {} : { 'content-type': 'application/json' }), ...headers }),
    ...(text === undefined ? {} : { body: Buffer.from(text).toString('latin1') }),
  });
}
