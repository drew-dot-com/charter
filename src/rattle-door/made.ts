// Towns with a door of each kind whose records are written before they start, for the tests that read (reads.test.ts, leases.test.ts).
import { after } from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostRecord } from '../door/hosts.js';
import { DoorLedger, snapshotOffer } from '../door/ledger.js';
import { coreRunsHere } from '../door/test-core.js';
import { caddy } from '../rattle-base/serve.js';
import { offerFromJson, offerToJson } from '../offer.js';
import type { Offer } from '../types.js';
import { fromHere, type Sent } from './both.js';
import { town, type Town } from './town.js';

export const skip = coreRunsHere() || (caddy() ? false : 'there is no caddy in PATH or CADDY');
export const LEDGER_FILE = 'door-ledger.json';
export const get = (path: string, headers?: Record<string, string>): Sent => ({ method: 'GET', path, ...(headers ? { headers } : {}) });
export const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
export const tagged = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? { $bigint: x.toString() } : x)));

/** Those of the test file, which end with it. */
export const towns: Town[] = [];
after(async () => { for (const it of towns) await it.close(); });
/** A town with a door of each kind, or with these, whose files are these when they start. */
export async function both(o: { hosts?: number; doors?: Array<'ts' | 'rattle'>; settings?: Record<string, string>; dataDir?: string; price?: bigint; headBytes?: number; files?: (it: Town) => Record<string, unknown> } = {}): Promise<Town> {
  const it = await town({ doors: o.doors ?? ['ts', 'rattle'], hosts: o.hosts, settings: o.settings, dataDir: o.dataDir, price: o.price, headBytes: o.headBytes });
  towns.push(it);
  if (o.files) await withFiles(it, o.files(it));
  if (it.doors.length === 2) await fromHere(it);
  return it;
}
async function withFiles(it: Town, files: Record<string, unknown>): Promise<void> {
  await Promise.all(it.doors.map((door) => door.stop()));
  for (const { dataDir } of it.doors) for (const [name, value] of Object.entries(files)) writeFileSync(join(dataDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
  await Promise.all(it.doors.map((door) => door.start()));
  if (it.doors.length === 2) await fromHere(it);
}

/** What the key program says to a question, for `keysInstead`: a value as JSON, or nothing. */
export type KeysSay = Record<string, (body: any) => unknown>;
/**
 * Stops the key program of a door and puts one in its place that answers these paths, and nothing to any other. `who` and `books` are what the real one said last, and so is what is said of the events unless `say` has it. It gives how often each path was asked.
 */
export async function keysInstead(door: Town['doors'][number], say: (real: { who: any; books: any }) => KeysSay): Promise<Record<string, number>> {
  const socketPath = door.keys!.socket;
  const real = (path: string): Promise<any> => new Promise((resolve, reject) => {
    request({ socketPath, path }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject).end();
  });
  const events = await real('/v1/events');
  const says: KeysSay = { '/v1/events': () => events, ...say({ who: await real('/v1/who'), books: await real('/v1/books') }) };
  await door.keys!.stop();
  rmSync(socketPath, { force: true });
  const asked: Record<string, number> = {};
  const server = createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => {
      const answer = says[req.url!]?.(text === '' ? undefined : JSON.parse(text));
      if (answer !== undefined) res.setHeader('content-type', 'application/json').end(JSON.stringify(answer));
      asked[req.url!] = (asked[req.url!] ?? 0) + 1;
    });
  }).listen(socketPath);
  after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return asked;
}

/** The offer of a host as a door keeps it. */
export const offerOf = (it: Town, k: number): Offer => offerFromJson(offerToJson(it.hosts[k]!.offer))!;
/** The record of a host of the town. It is younger than 30 days: after that a door asks a host that it never probed whether it is still there. */
export const recordOf = (it: Town, k: number, more: Partial<HostRecord> = {}): HostRecord => ({
  hostId: it.hosts[k]!.id, url: it.hosts[k]!.url, state: 'listed', registeredAt: Date.now() - 29 * 86_400_000 + k,
  probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: Date.now() }, leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false, ...more,
});
export const hostsFile = (hosts: HostRecord[]): unknown => tagged({ hosts, homes: {}, firstProbes: { day: '', count: 0 } });
export const ended = (finished: number, hostFailed: number): HostRecord['leases'] => ({ opened: finished + hostFailed, finished, hostFailed, consecutiveHostFailed: 0 });

/** The ledger's file after these leases: each is of a host's offer, and was paid so many times. */
export function ledgerFile(leases: { id: string; offer: Offer; createdAt: number; ticks: number; payer?: string }[]): string {
  if (leases.length === 0) return '[]';
  const dir = mkdtempSync(join(tmpdir(), 'charter-reads-'));
  try {
    const ledger = new DoorLedger(join(dir, LEDGER_FILE));
    for (const { id, offer, createdAt, ticks, payer } of leases) {
      ledger.open({ leaseId: id, offerId: `${offer.hostId}:${offer.id}`, createdAt, offer: snapshotOffer(offer), fee: '1000' });
      for (let i = 0; i < ticks; i++) {
        ledger.hostTick(id, createdAt + i, createdAt + 3_600_000 * (i + 1));
        ledger.renterTick(id, payer);
      }
    }
    return readFileSync(join(dir, LEDGER_FILE), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
