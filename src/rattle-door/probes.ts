// For the tests of probes: towns whose hosts are due for one, and what the doors did with them.
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, type HostRecord } from '../door/hosts.js';
import { standFor } from './both.js';
import { hostsFile, recordOf, towns } from './made.js';
import { town, type Call, type Town } from './town.js';

export const DAY = 86_400_000;

/** Enough of the door's money for every host of a test. */
export const RICH = { CHARTER_PROBES_PER_DAY: '50', CHARTER_PROBE_CAPITAL_CAP: '100000000', CHARTER_HOST_CAPITAL_CAP: '100000000' };

export type State = 'listed' | 'hidden' | 'probing';
/** A host that is due: one that was probed two days ago, or never. Those that were come first, in their order. */
export const dueHost = (it: Town, k: number, state: State = 'listed', more: Partial<HostRecord> = {}): HostRecord =>
  recordOf(it, k, { state, probes: state === 'probing' ? { passed: 0, failed: 0, consecutiveFailed: 0 } : { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: Date.now() - 2 * DAY + k }, ...more });

/** A town whose doors stand still, with these hosts in their files. `it.start()` starts them all. */
export async function atRest(o: Partial<Parameters<typeof town>[0]> & { records: (it: Town) => HostRecord[]; files?: (it: Town) => Record<string, unknown>; times?: Record<string, number> }): Promise<Town> {
  const it = await town({ doors: ['ts', 'rattle'], ...o, settings: { ...RICH, ...o.settings } });
  towns.push(it);
  await Promise.all(it.doors.map((door) => door.stop()));
  const files = Object.entries({ [HOSTS_FILE]: hostsFile(o.records(it)), ...o.files?.(it) });
  for (const door of it.doors) {
    if (door.kind === 'rattle' && o.times) door.args = ['--test-times', JSON.stringify(o.times)];
    for (const [name, value] of files) writeFileSync(join(door.dataDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
  }
  return it;
}
export const startAll = async (it: Town): Promise<void> => void (await Promise.all(it.doors.map((door) => door.start())));

/** What a door said of its probes, without its own name. */
export const saidOf = (it: Town, door = it.doors.length - 1): string[] => it.doors[door]!.said!().split('\n').flatMap((line) => /^charter-door: (probe .*)$/.exec(line)?.[1] ?? []);
/** Waits until a door has said so many lines of its probes. */
export async function until(done: () => boolean, what: string, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !done(); await sleep(20)) assert.ok(Date.now() < end, what);
}
export const saysOf = (it: Town, lines: number, door = it.doors.length - 1, ms?: number): Promise<void> => until(() => saidOf(it, door).length >= lines, `${lines} lines of ${it.doors[door]!.said!()}`, ms);

/** Has the leases of the probes stand for each other, by host and in their order. */
export function pairProbes(it: Town): void {
  for (const { calls } of it.hosts) {
    const [a, b] = [0, 1].map((door) => [...new Set(calls.filter((call) => call.door === door).flatMap(({ path }) => /^\/v1\/leases\/([0-9a-f]{32})/.exec(path)?.[1] ?? []))]);
    for (const [n, id] of a!.entries()) if (id !== b![n]) standFor(it, id, b![n]!);
  }
}

/** The calls of a door to one host, in their order, without what is made anew each time. */
export const callsOf = (it: Town, k: number, door = it.doors.length - 1): string[] => it.hosts[k]!.calls.filter((call) => call.door === door).map(lineOf);
const lineOf = ({ method, path, body, headers }: Call): string =>
  [method, path.replace(/[0-9a-f]{32}/, 'L'), body.replace(/b\\"[0-9a-f]{32}\\"/, 'NONCE'), headers['payment-signature'] === undefined ? '' : 'paid', headers['x-charter-door'] === undefined && Object.keys(headers).some((name) => /signature|auth/.test(name) && name !== 'payment-signature') ? 'signed' : ''].filter((part) => part !== '').join(' ');

export const hostIn = (it: Town, k: number, door = it.doors.length - 1): HostRecord => hostsIn(it, door).hosts.find(({ hostId }) => hostId === it.hosts[k]!.id)!;
export const hostsIn = (it: Town, door = it.doors.length - 1): { hosts: HostRecord[]; firstProbes: { day: string; count: number } } => JSON.parse(readFileSync(join(it.doors[door]!.dataDir, HOSTS_FILE), 'utf8')) as never;

export const isOpen = ({ method, path }: Call): boolean => method === 'POST' && path === '/v1/leases';
export const isOffer = ({ path }: Call): boolean => path === '/v1/offer';
export const isStatus = ({ method, path }: Call): boolean => method === 'GET' && /^\/v1\/leases\/[0-9a-f]{32}$/.test(path);
export const isPart = ({ path }: Call): boolean => path.endsWith('/output/0');
