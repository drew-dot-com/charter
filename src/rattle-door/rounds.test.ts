// The other rounds of the Rattle door (rattle/door/src/timers.rt): the reaper, the sweep, web addresses, residents and old pitches. The probes are in probes.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { PITCH_KEEP_MS } from '../door/grants.js';
import { IDLE_WITHDRAW_MS, leasesTicking, reapChannels, type HostRecord } from '../door/hosts.js';
import type { DoorLease } from '../door/ledger.js';
import { hostsCommand } from '../door/hosts-command.js';
import { PROBE_SCRIPT } from '../door/probe.js';
import { RESIDENTS_FILE, residentsCommand, type ResidentListing } from '../door/residents.js';
import { doorSide, HOST, SWEEP_TO } from '../door/keys/test-door.js';
import { seeded } from '../door/test-core.js';
import { WebBlocks, webCommand } from '../door/web-blocks.js';
import { freePort } from '../rattle-base/serve.js';
import { askJson } from './ask.js';
import { asks, exact, HOUR, idOf, keysBetween, sendTo, type Files, type Opened, type Way } from './hours.js';
import { get, hash, hostsFile, offerOf, recordOf, skip, towns } from './made.js';
import { allowanceOf, ALLOWANCES, DAY, GRANTS, grantOf, homes, lines, madeId, openFund, stopsIt, tell, tokenOf } from './papers.js';
import { atRest, callsOf, dueHost, isOffer, isOpen, isStatus, RICH, saidOf, startAll, until } from './probes.js';
import { noStrace } from './killed.js';
import { DOOR_PROGRAM, stopFirst, texts, website } from './programs.js';
import { homeOf } from './rents.js';
import { POOR, RENTER, town, type Call, type Town } from './town.js';
import { begin, saysIt, type Process } from './whole.js';

const WALLET = RENTER.address.toLowerCase();
const isWeb = ({ method, path }: Call): boolean => method !== 'GET' && path.endsWith('/web');
const webOf = (n: number, k = 0): string => `https://h${homeOf(n)}.host${k}.example`;
const listed = (n: number, more: Partial<ResidentListing> = {}): ResidentListing => ({ homeId: homeOf(n), leaseId: idOf(n), web: webOf(n), category: 'other', wallet: WALLET, listedAt: Date.now() - HOUR, selfPaidHours: 3, cardSeenAt: Date.now() - 1000, ...more });
/** Homes that have paid for a day, with the same names at their host. */
const withHomes = (leases: Opened[]) => (it: Town): Files => homes(it, leases.map((lease, n) => ({ ticks: 24, ...lease, host: { homeId: homeOf(n), ...lease.host } })));
const inFile = <T>(it: Town, name: string, door = it.doors.length - 1): T => JSON.parse(readFileSync(join(it.doors[door]!.dataDir, name), 'utf8')) as T;
const residentsIn = (it: Town, door?: number): ResidentListing[] => inFile(it, RESIDENTS_FILE, door);

/** A town with these files, whose Rattle door has these times. */
async function rounds(times: Record<string, number>, files: (it: Town) => Files, o: Partial<Parameters<typeof town>[0]> = {}): Promise<Town> {
  const it = await town({ doors: ['rattle'], ...o });
  towns.push(it);
  const door = it.doors[0]!;
  await door.stop();
  door.args = ['--test-times', JSON.stringify(times)];
  for (const [name, value] of Object.entries(files(it))) writeFileSync(join(door.dataDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
  return it;
}
/** The door alone, with something between it and its key program. */
async function between(t: { after(f: () => unknown): void }, it: Town): Promise<Awaited<ReturnType<typeof keysBetween>>> {
  await it.doors[0]!.keys!.start();
  return keysBetween(t, it, 0);
}
const said = (it: Town, door = it.doors.length - 1): string => it.doors[door]!.said!();

// ---- The hosts that are due

test('the hosts that the reaper names are those of the TypeScript door, for 100,000 made ledgers and lists of hosts', { skip, timeout: 900_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  const now = 1_790_000_000_000;
  const ids = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64));
  const offer = { id: 'o', url: 'https://a.example', payTo: `0x${'b'.repeat(40)}`, cpu: 1, memoryMiB: 512, intervalSeconds: 3600, firstTickGraceSeconds: 90, tickPrice: '1000', openPrice: '0', statusPrice: '0', images: [], hiddenHost: false, hiddenEgress: true, expiresAt: 9_999_999_999_000 };
  const old = (): number => now - pick([IDLE_WITHDRAW_MS - 1, IDLE_WITHDRAW_MS, IDLE_WITHDRAW_MS + 1, 0, -DAY, 8 * DAY, n(1e9)]);
  const questions: unknown[] = [];
  const wanted: string[][] = [];
  let ticks = 0;
  for (let i = 0; i < 100_000; i++) {
    const hosts = ids.slice(0, 1 + n(4)).map((hostId) => ({ hostId, state: pick(['listed', 'hidden', 'probing', 'dropped']), registeredAt: old(), lastAt: n(3) ? old() : undefined }));
    const leases = Array.from({ length: n(5) }, (_, k) => {
      const [interval, paid, slept] = [pick([60, 3600, 86_400, 86_401, 1e9]), pick([0, 1, 2, 24, 200]), n(3) === 0];
      const real = Math.min(interval, 86_400) * 1000;
      const edge = pick([2 * real + 10_000, paid * real * (slept ? 12 : 1) + 10_000, IDLE_WITHDRAW_MS, 0]) + pick([-1, 0, 1]);
      return {
        leaseId: String(k).padStart(32, 'c'), offerId: 'a:o', ticksPaidByRenter: paid, ticksPaidToHost: paid, losses: '0', stopped: n(5) === 0, createdAt: n(2) ? now - edge : old(), nextIndex: paid, hostReads: 0,
        offer: { ...offer, hostId: pick(ids), intervalSeconds: interval }, ...(n(4) ? { lastTickAt: n(2) ? now - edge : old() } : {}), ...(slept ? { slept: true } : {}),
      };
    });
    const all = leases as unknown as DoorLease[];
    const due: string[] = [];
    await reapChannels({
      registry: { all: () => hosts.map(({ hostId, state, registeredAt, lastAt }) => ({ hostId, state, registeredAt, probes: { lastAt }, url: hostId }) as unknown as HostRecord) },
      payer: {
        channels: async (hostId: string) => [{ channelId: hostId, balance: 5n, charged: 0n, config: { withdrawDelay: 1 } }] as never, resync: async () => {}, pinnedChannel: async (hostId: string) => hostId, withdrawing: async () => [],
        markWithdrawing: async () => {}, clearWithdrawing: async () => {},
      },
      chain: { state: async () => ({ balance: 5n, totalClaimed: 0n, withdrawInitiatedAt: 0 }), initiateWithdraw: async (c: { channelId: string }) => void due.push(c.channelId), finalizeWithdraw: async () => {} } as never,
      capital: { locked: () => 0n, withdrawn: () => {} },
      // As main.ts has it.
      lastLeaseAt: (hostId) => {
        let last = hosts.find((it) => it.hostId === hostId)?.lastAt;
        for (const l of all) {
          if (l.offer.hostId !== hostId) continue;
          const at = Math.max(l.createdAt, l.lastTickAt ?? 0);
          if (last === undefined || at > last) last = at;
        }
        return last;
      },
      ticking: (hostId) => leasesTicking(all, hostId, now), now: () => now, log: () => {},
    } as Parameters<typeof reapChannels>[0]);
    questions.push([hosts.map(({ hostId, state, registeredAt, lastAt }) => [hostId, state === 'dropped', registeredAt, lastAt ?? null]), leases, now]);
    wanted.push(due);
    if (hosts.some(({ hostId }) => leasesTicking(all, hostId, now))) ticks++;
  }
  for (let i = 0; i < questions.length; i += 1000) {
    const got = (await askJson('Y', questions.slice(i, i + 1000))) as string[][];
    assert.ok(Array.isArray(got), JSON.stringify(got));
    for (const [k, due] of got.entries()) assert.deepEqual(due, wanted[i + k], JSON.stringify(questions[i + k]));
  }
  t.diagnostic(`${wanted.filter((it) => it.length > 0).length} with a host that is due, ${ticks} with one that ticks`);
  assert.ok(wanted.filter((it) => it.length > 0).length > 20_000 && wanted.filter((it) => it.length === 0).length > 5000 && ticks > 20_000);
});

test('what a job printed is read as the TypeScript door reads it, for 40,000 texts', { skip, timeout: 300_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  const questions: Array<[string, string]> = [];
  for (let i = 0; i < 40_000; i++) {
    const nonce = n(1e9).toString(16).padStart(32, '0');
    const digest = hash(nonce);
    const plain = pick([digest, `${digest}\n`, `x${digest}`, `xy${digest}z`, digest.toUpperCase(), digest.slice(1), digest.slice(0, -1), `\xff\xfe${digest}`, '']);
    let data = Buffer.from(plain, 'latin1').toString(pick(['base64', 'base64', 'base64url']));
    for (let k = n(4); k > 0; k--) { const at = n(data.length + 1); data = data.slice(0, at) + pick(['\n', ' ', '=', '*', '-', '_', 'A', '\u00e9', '\u{1f600}', '\0', '%']) + data.slice(at); }
    // Half of a pair is no text of JSON here (rattle/README.md).
    questions.push([Buffer.from(n(20) ? data : data.slice(0, -1 - n(3))).toString(), nonce]);
  }
  const wanted = questions.map(([data, nonce]) => Buffer.from(data, 'base64').toString().includes(hash(nonce)));
  for (let i = 0; i < questions.length; i += 4000) assert.deepEqual(await askJson('m', questions.slice(i, i + 4000)), wanted.slice(i, i + 4000));
  assert.ok(wanted.filter(Boolean).length > 5000 && wanted.filter((it) => !it).length > 5000);
  assert.equal(PROBE_SCRIPT('ab'.repeat(16)), `import hashlib\nprint(hashlib.sha256(b"${'ab'.repeat(16)}").hexdigest())`);
});

test('the door names the hosts that are due, and the key program refuses one that is not', { skip, timeout: 200_000 }, async (t) => {
  const week = 8 * DAY;
  const it = await rounds({ reaper: 1500, again: 700 }, (it) => ({
    ...homes(it, [{ k: 0, ticks: 1 }, { k: 2, ticks: 1 }]),
    'hosts.json': hostsFile([0, 1, 2, 3].map((k) => recordOf(it, k, { ...(k >= 2 ? { state: 'dropped' } : {}), probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: Date.now() - (k === 1 ? week : 0) } }))),
  }), { hosts: 4, settings: { CHARTER_PROBES_PER_DAY: '0' } });
  const keys = await between(t, it);
  const named: string[][] = [];
  keys.how = (path, body) => { if (path === '/v1/reap') named.push((JSON.parse(body) as { due: string[] }).due); return 'pass'; };
  // Its probe would make it one that is in use.
  it.hosts[1]!.next('hang', isOffer);
  await it.doors[0]!.startAlone!();
  await until(() => named.length >= 2, 'two rounds');
  // The second is due by its time, and the last one is dropped. On the third, which is dropped too, a lease still ticks.
  for (const due of named) assert.deepEqual([...due].sort(), [it.hosts[1]!.id, it.hosts[3]!.id].sort());
  // The door pays an hour at the first, so there is money at it. The key program takes none back, whoever says that it is due.
  assert.equal((await sendTo(it, 0, 0, 1, await exact(await asks(it, 0, 1)))).status, 200);
  const sends = (): number => it.base.calls.filter(({ method }) => method === 'eth_sendRawTransaction').length;
  const before = sends();
  assert.equal(await say(it, '/v1/reap', { due: [it.hosts[0]!.id] }), 200);
  assert.equal(sends(), before);
});

/** One question to the key program, not by the door: the status of its answer. */
const say = (it: Town, path: string, body: unknown): Promise<number> => new Promise((resolve, reject) => {
  request({ socketPath: it.doors[0]!.keys!.socket, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => void res.resume().on('end', () => resolve(res.statusCode!))).on('error', reject).end(JSON.stringify(body));
});

// ---- The key program and the rounds

test('a round that the key program does not take, or whose answer is lost, is tried again until it is taken', { skip, timeout: 200_000 }, async (t) => {
  const it = await rounds({ again: 800 }, () => ({}));
  const keys = await between(t, it);
  const count = (path: string): number => keys.asked.filter((it) => it === path).length;
  let refuses = true;
  keys.how = (path) => (path === '/v1/reap' || path === '/v1/sweep' ? (refuses ? { status: 503, body: '{"error":"stopping"}' } : 'lost') : 'pass');
  await it.doors[0]!.startAlone!();
  await until(() => count('/v1/reap') >= 3 && count('/v1/sweep') >= 3, 'both are tried again');
  refuses = false;
  const [reaps, sweeps] = [count('/v1/reap'), count('/v1/sweep')];
  await until(() => count('/v1/reap') >= reaps + 3 && count('/v1/sweep') >= sweeps + 3, 'both go on');
  // Taken at last, each waits for its own time.
  keys.how = () => 'pass';
  await sleep(1500);
  const last = [count('/v1/reap'), count('/v1/sweep')];
  await sleep(2500);
  assert.deepEqual([count('/v1/reap'), count('/v1/sweep'), count('/v1/payouts')], [...last, 0]);
  // It is told once and not each time.
  assert.equal(said(it).split('payouts and sweep: the key program did not take this round').length, 2);
  assert.ok(said(it).split('reaper: the key program did not take this round').length <= 3);
});

test('payouts end before the sweep begins, and a payout\'s event is booked once, also after a kill', { skip, timeout: 300_000 }, async (t) => {
  const d = await doorSide();
  t.after(() => d.close());
  const referrer = `0x${'e1'.repeat(20)}`;
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([]);
  d.writeReferrers({ [referrer]: { earned: 200_000n } });
  const env = { ...d.env, PATH: process.env.PATH, CHARTER_DOOR_PORT: String(await freePort()) };
  const run = async (word: string, program: string, args: string[]): Promise<Process> => {
    const it = begin(program, args, env);
    stopFirst(t, async () => void (await it.stop('SIGKILL')));
    await saysIt(it, word);
    return it;
  };
  await run('charter-keys listening on ', process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../door/main.ts', import.meta.url)), 'keys']);
  const args = ['door', await website(t), await texts(), '1,1,1,1'];
  const paid = (): number => Number((JSON.parse(readFileSync(join(d.data, 'referrals.json'), 'utf8')) as { referrers: Record<string, { paid: string }> }).referrers[referrer]!.paid);
  const door = await run('charter-door listening on ', DOOR_PROGRAM, args);
  await until(() => paid() === 200_000, 'it is paid and booked');
  await until(() => d.base.transfers.length === 2, 'and swept');
  // The referrer first, and what is left after that.
  assert.deepEqual(d.base.transfers.map(({ to }) => to.toLowerCase()), [referrer, SWEEP_TO]);
  await door.stop('SIGKILL');
  const again = await run('charter-door listening on ', DOOR_PROGRAM, args);
  await sleep(4000);
  assert.deepEqual([paid(), d.base.transfers.filter(({ to }) => to.toLowerCase() === referrer).length], [200_000, 1]);
  await again.stop();
});

// ---- Web addresses and residents, both doors

test('web addresses and residents, a minute after the start: the hosts are told and the list is kept as at the TypeScript door', { skip, timeout: 400_000 }, async () => {
  const now = Date.now();
  const leases: Opened[] = [
    {}, {}, {}, {}, { more: { stopped: true } }, {}, {}, {}, {}, {}, {}, {}, { more: { stopped: true } }, {}, {}, { k: 1 }, { more: { createdAt: now - 40 * HOUR, lastTickAt: now - 5 * HOUR } },
  ];
  const it = await atRest({
    hosts: 2, settings: RICH, records: (it) => [recordOf(it, 0), recordOf(it, 1)],
    files: (it) => ({
      ...withHomes(leases)(it), 'hosts.json': hostsFile([recordOf(it, 0, { offer: offerOf(it, 0), offerFetchedAt: now }), recordOf(it, 1)]), 'fund-public.json': openFund(),
      'web-blocks.json': JSON.stringify([[0, true], [1, false], [4, true], [5, true], [6, true], [7, true], [11, true]].map(([n, blocked]) => ({ homeId: homeOf(n as number), blocked, at: now }))),
      // One that no hour was paid for, one that was, one that is blocked too, and one that waits.
      [GRANTS]: lines([grantOf(2, { state: 'active' }), grantOf(3, { state: 'active', paidHours: 2, renewedByGrantee: true }), grantOf(7, { state: 'active' }), grantOf(8), grantOf(15, { state: 'active' })]),
      [RESIDENTS_FILE]: [listed(9), listed(10), listed(11), listed(12), listed(13, { cardFailingSince: now - 25 * HOUR }), listed(14, { cardFailingSince: now - 23 * HOUR }), listed(16), listed(9, { homeId: homeOf(99), web: webOf(99) }), listed(8, { web: 'https://other.example' }), listed(77)],
    }),
  });
  const bad = [10, 13, 14].map((n) => `h${homeOf(n)}.`);
  it.card = (res, name) => void res.setHeader('content-type', 'application/json').end(JSON.stringify({ name: 'Ada', about: 'x', payTo: bad.some((start) => name.startsWith(start)) ? POOR.address : RENTER.address, services: [{ name: 'a', method: 'GET', path: '/a', priceMicro: 1 }] }));
  const at = (n: number) => (call: Call): boolean => isWeb(call) && call.path.includes(idOf(n));
  it.hosts[0]!.next({ status: 409, body: { error: 'not_live' } }, at(5));
  it.hosts[0]!.next({ status: 500, body: { error: 'internal' } }, at(6));
  await startAll(it);
  // Each is told a minute after its start, and what failed a minute later.
  await sleep(70_000);
  const stateOf = (door: number, n: number): string[] => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && at(n)(call)).map(({ body }) => body);
  // The door has no offer of the second host yet, so it does not know that this one can serve static files. After a read of the offers it does.
  await Promise.all(it.doors.map(async ({ url }) => (await fetch(`${url}/v1/offers`)).text()));
  await sleep(55_000);
  for (const door of [0, 1]) assert.deepEqual([stateOf(door, 15).length, new Set(stateOf(door, 15)).size, stateOf(door, 2)], [2, 2, stateOf(door, 15).slice(1)], String(door));
  const calls = (door: number): string[] => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && isWeb(call)).map(({ method, path, body }) => `${method} ${path} ${body}`);
  assert.deepEqual(calls(1), calls(0));
  assert.ok(calls(1).length >= 7, calls(1).join('\n'));
  assert.equal(calls(1).filter((call) => call.includes(idOf(5))).length, 1);
  assert.equal(calls(1).filter((call) => call.includes(idOf(6))).length, 2);
  const told = (door: number): string[] => said(it, door).split('\n').filter((line) => /: (web|resident) /.test(line)).map((line) => line.replace(/(will try again: ).*/, '$1'));
  // The two rounds run side by side.
  for (const kind of [': web ', ': resident ']) assert.deepEqual(told(1).filter((line) => line.includes(kind)), told(0).filter((line) => line.includes(kind)));
  const cards = (door: number): string[] => it.homes.filter((call) => call.door === door).map(({ path }) => path);
  assert.deepEqual(cards(1), cards(0));
  const kept = (door: number): unknown => residentsIn(it, door).map(({ homeId, cardFailingSince, cardSeenAt, ...rest }) => [homeId, cardFailingSince === undefined ? 'good' : cardFailingSince > now ? 'fails now' : cardFailingSince, cardSeenAt! > now, rest]);
  assert.deepEqual(kept(1), kept(0));
  assert.deepEqual(residentsIn(it).map(({ homeId }) => homeId), [9, 10, 14, 16, 99].map(homeOf));
});

test('each round of web addresses tells what changed and nothing else, and a restart tells it once', { skip, timeout: 200_000 }, async () => {
  const it = await rounds({ webFirst: 200, web: 400 }, withHomes([{}, {}]));
  const door = it.doors[0]!;
  await door.start();
  const calls = (): string[] => it.hosts[0]!.calls.filter(isWeb).map(({ path, body }) => `${path.includes(idOf(0)) ? 0 : 1} ${body}`);
  await sleep(1500);
  assert.deepEqual(calls(), []);
  const command = (...args: string[]): void => assert.equal(webCommand(args, { CHARTER_DATA_DIR: door.dataDir }, Date.now, () => {}), 0);
  command('block', homeOf(1));
  await until(() => calls().length === 1, 'off');
  await sleep(1500);
  command('unblock', homeOf(1));
  await until(() => calls().length === 2, 'on');
  await sleep(1500);
  assert.equal(calls().length, 2);
  assert.notEqual(calls()[0], calls()[1]);
  assert.match(said(it), new RegExp(`charter-door: web off for lease ${idOf(1)} \\(home ${homeOf(1)}\\)\ncharter-door: web on for lease`));
  await door.stop();
  await door.start();
  await until(() => calls().length === 3, 'once more');
  await sleep(1500);
  assert.deepEqual(calls().slice(2), calls().slice(1, 2));
});

test('the file of blocks is read once for all the homes of a round, and again once it changed', { skip: noStrace, timeout: 200_000 }, async () => {
  const blocks = (all: number[]): string => JSON.stringify(all.map((n) => ({ homeId: homeOf(n), blocked: true, at: 1 })));
  const it = await rounds({ webFirst: 200, web: 500 }, (it) => ({ ...withHomes([{}, {}, {}, {}, {}, {}])(it), 'web-blocks.json': blocks([0, 1, 2, 3, 4]) }));
  const door = it.doors[0]!;
  const log = join(door.dataDir, '..', 'strace');
  door.under = ['strace', '-f', '-o', log, '-e', 'trace=open,openat'];
  await door.start();
  const opened = (): number => readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('/web-blocks.json"')).length;
  await until(() => it.hosts[0]!.calls.filter(isWeb).length === 5, 'five are told');
  await sleep(1500);
  // One more may be of a look at the start.
  const before = opened();
  assert.ok(before >= 1 && before <= 2, String(before));
  writeFileSync(join(door.dataDir, 'web-blocks.json'), blocks([0, 1, 2, 3, 4, 5]), { mode: 0o600 });
  await until(() => it.hosts[0]!.calls.filter(isWeb).length === 6, 'the sixth is told');
  await sleep(1500);
  assert.equal(opened(), before + 1);
});

test('what changes while a host is told of another home counts: a lease that stops is told nothing, and a block that is lifted is not set', { skip, timeout: 200_000 }, async () => {
  const it = await rounds({ webFirst: 200, web: 60_000 }, (it) => ({ ...withHomes([{}, {}, { k: 1 }])(it), 'web-blocks.json': JSON.stringify([0, 1, 2].map((n) => ({ homeId: homeOf(n), blocked: true, at: 1 }))) }), { hosts: 2 });
  const door = it.doors[0]!;
  it.hosts[0]!.next({ status: 200, raw: '{}', afterMs: 5000 }, isWeb);
  await door.start();
  await until(() => it.hosts[0]!.calls.some(isWeb), 'the first call');
  new WebBlocks(join(door.dataDir, 'web-blocks.json')).set(homeOf(1), false, Date.now());
  // The third is stopped, since the payment for its hour does not settle.
  it.coinbase.answer = 'liar';
  it.coinbase.settles = 'yes';
  assert.equal((await sendTo(it, 0, 2, 24, await exact(await asks(it, 2, 24), POOR))).status, 402);
  assert.equal(inFile<DoorLease[]>(it, 'door-ledger.json').find(({ leaseId }) => leaseId === idOf(2))!.stopped, true);
  await until(() => said(it).includes(`web on for lease ${idOf(1)}`), said(it));
  await sleep(1000);
  assert.deepEqual(it.hosts.flatMap(({ calls }) => calls).filter(isWeb).map(({ path }) => [0, 1, 2].find((n) => path.includes(idOf(n)))), [0, 1]);
});

test('a home that is taken off the list and listed anew while its card is read is left as it is', { skip, timeout: 200_000 }, async () => {
  const it = await rounds({ residentsFirst: 200 }, (it) => ({ ...withHomes([{}, {}])(it), [RESIDENTS_FILE]: [listed(0, { cardFailingSince: Date.now() - 25 * HOUR }), listed(1, { cardFailingSince: Date.now() - 25 * HOUR })] }));
  const door = it.doors[0]!;
  const waiting: Array<() => void> = [];
  it.card = (res) => void waiting.push(() => void res.writeHead(404).end());
  await door.start();
  await until(() => waiting.length === 1, 'the first card');
  assert.equal(residentsCommand(['remove', homeOf(0)], { CHARTER_DATA_DIR: door.dataDir }, () => {}), 0);
  const anew = listed(0, { wallet: POOR.address.toLowerCase(), listedAt: Date.now(), selfPaidHours: 0 });
  writeFileSync(join(door.dataDir, RESIDENTS_FILE), JSON.stringify([...residentsIn(it), anew]), { mode: 0o600 });
  waiting[0]!();
  await until(() => waiting.length === 2, 'the second card');
  waiting[1]!();
  await until(() => said(it).includes('unlisted'), 'the second is taken off');
  assert.deepEqual(residentsIn(it), [anew]);
  assert.equal(said(it).split('unlisted: its card failed for 24 hours').length, 2);
});

test('the hourly look at residents asks whether the lease is live, and the one after the start does not', { skip, timeout: 200_000 }, async () => {
  const late = { more: { createdAt: Date.now() - 40 * HOUR, lastTickAt: Date.now() - 5 * HOUR }, ticks: 2 };
  const it = await rounds({ residentsFirst: 200, residents: 8000 }, (it) => ({ ...withHomes([late, {}])(it), [RESIDENTS_FILE]: [listed(0), listed(1)] }));
  await it.doors[0]!.start();
  await until(() => it.homes.length >= 2, 'both cards');
  await sleep(300);
  assert.deepEqual(residentsIn(it).map(({ homeId }) => homeId), [homeOf(0), homeOf(1)]);
  await until(() => residentsIn(it).length === 1, 'the hourly one');
  assert.deepEqual(residentsIn(it).map(({ homeId }) => homeId), [homeOf(1)]);
  assert.match(said(it), new RegExp(`charter-door: resident ${homeOf(0)} unlisted: its lease or web name ended`));
});

test('old pitches go before the door listens and at each round', { skip, timeout: 600_000 }, async () => {
  const began = Date.now();
  let margin = 0;
  const it = await rounds({ pitches: 700 }, () => {
    // The second gets old only once the door runs: what came before this, which was a start of the same door and more, should take longer than its next start.
    const now = Date.now();
    const old = now - PITCH_KEEP_MS;
    margin = Math.max(5_000, now - began);
    return { 'fund-public.json': openFund(), [GRANTS]: lines([grantOf(0, {}, old - 1), grantOf(1, {}, old + margin), grantOf(2)]) };
  });
  const door = it.doors[0]!;
  await door.start();
  const text = (): string => readFileSync(join(door.dataDir, GRANTS), 'utf8');
  assert.deepEqual([0, 1, 2].map((n) => text().includes(`Pitch ${n}`)), [false, true, true]);
  await until(() => !text().includes('Pitch 1'), 'the round', margin + 30_000);
  assert.ok(text().includes('Pitch 2'));
});

test('the key lines of an allowance that expired go at the next round, and a round that could not write is made up for', { skip, timeout: 120_000 }, async () => {
  const it = await rounds({ pitches: 700 }, () => ({ [ALLOWANCES]: lines([allowanceOf(0, { state: 'expired' }), allowanceOf(1), allowanceOf(2)]) }));
  const door = it.doors[0]!;
  await door.start();
  const keys = (): number[] => readFileSync(join(door.dataDir, ALLOWANCES), 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { sshKeys: string[] }).sshKeys.length);
  assert.deepEqual(keys(), [0, 1, 1]);
  // Lines can still be added while no file can be made beside it.
  mkdirSync(join(door.dataDir, `${ALLOWANCES}.tmp-rt`));
  assert.equal((await tell(it, 0, stopsIt(madeId(1), { 'x-allowance-token': tokenOf(1) }))).status, 200);
  await until(() => said(it).includes('charter-door: allowances.jsonl not rewritten'), 'it is told');
  assert.equal(keys().at(-1), 1);
  rmdirSync(join(door.dataDir, `${ALLOWANCES}.tmp-rt`));
  await until(() => keys().join() === '0,0,1', 'the round after that');
});

// ---- Between the rounds

test('one hanging host delays no other round, and no renter', { skip, timeout: 200_000 }, async (t) => {
  const it = await rounds({ webFirst: 200, web: 300, residentsFirst: 200, residents: 500, reaper: 500, pitches: 300, probes: 500 }, (it) => ({
    ...withHomes([{ k: 1 }, { k: 1 }])(it), 'hosts.json': hostsFile([dueHost(it, 0, 'hidden'), recordOf(it, 1)]), [RESIDENTS_FILE]: [listed(1, { web: webOf(1, 1) })],
  }), { hosts: 2 });
  const keys = await between(t, it);
  const door = it.doors[0]!;
  it.hosts[0]!.next('hang', isOffer);
  await door.startAlone!();
  await until(() => it.hosts[0]!.calls.some(isOffer), 'the host that hangs');
  const began = Date.now();
  const count = (path: string): number => keys.asked.filter((it) => it === path).length;
  const [reaps, cards] = [count('/v1/reap'), it.homes.length];
  new WebBlocks(join(door.dataDir, 'web-blocks.json')).set(homeOf(0), true, Date.now());
  await until(() => it.hosts[1]!.calls.some(isWeb) && count('/v1/reap') >= reaps + 3 && it.homes.length >= cards + 3, 'all others go on', 6000);
  const asked = Date.now();
  assert.equal((await tell(it, 0, get('/v1/offers'))).status, 200);
  assert.equal((await sendTo(it, 0, 0, 24, await exact(await asks(it, 0, 24)))).status, 200);
  assert.ok(Date.now() - asked < 3000);
  assert.ok(Date.now() - began < 9000, 'the host still hangs');
  assert.deepEqual(saidOf(it), []);
  assert.equal(it.hosts[0]!.calls.filter(isOffer).length, 1);
});

test('a round that still runs is not doubled', { skip, timeout: 200_000 }, async (t) => {
  const it = await rounds({ probes: 200, reaper: 200, webFirst: 200, web: 200, residentsFirst: 100, residents: 200 }, (it) => ({
    ...withHomes([{ k: 1 }, { k: 1 }])(it), 'hosts.json': hostsFile([dueHost(it, 0), recordOf(it, 1)]), 'web-blocks.json': JSON.stringify([{ homeId: homeOf(0), blocked: true, at: 1 }]), [RESIDENTS_FILE]: [listed(1, { web: webOf(1, 1) })],
  }), { hosts: 2 });
  const keys = await between(t, it);
  keys.how = (path) => (path === '/v1/reap' ? 'hang' : 'pass');
  for (let i = 0; i < 9; i++) { it.hosts[0]!.next('hang', isOffer); it.hosts[1]!.next('hang', isWeb); }
  it.card = () => {};
  await it.doors[0]!.startAlone!();
  await sleep(5000);
  assert.deepEqual([it.hosts[0]!.calls.filter(isOffer).length, it.hosts[1]!.calls.filter(isWeb).length, it.homes.length, keys.asked.filter((path) => path === '/v1/reap').length], [1, 1, 1, 1]);
});

// Not that rounds go by a clock that nobody can set: a loop by the time of day would pass this too, since nothing here sets that clock while the door runs. A test can't set it, so that is only to be read in `Clock` (rattle/door/src/timers.rt), which has an `Instant`.
test('records with times that lie a day ahead or behind bring one round of each kind at the start, and no storm', { skip, timeout: 200_000 }, async (t) => {
  for (const by of [DAY, -DAY]) {
    const at = Date.now() + by;
    const it = await rounds({}, (it) => ({
      ...withHomes([{ more: { createdAt: at, lastTickAt: at } }])(it), 'hosts.json': hostsFile([recordOf(it, 0, { registeredAt: at, probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: at - 1000 } })]), [RESIDENTS_FILE]: [listed(0, { listedAt: at, cardSeenAt: at })],
    }), { settings: RICH });
    const keys = await between(t, it);
    await it.doors[0]!.startAlone!();
    await sleep(6000);
    const count = (path: string): number => keys.asked.filter((it) => it === path).length;
    // A host whose last probe is a day old is due once.
    assert.deepEqual([count('/v1/reap'), count('/v1/sweep'), it.hosts[0]!.calls.filter(isOpen).length], [1, 1, by > 0 ? 0 : 1], String(by));
    await it.doors[0]!.stop();
    keys.end();
  }
});

test('stopped in the middle of each round: it ends within 10 s, begins nothing more, and nothing is half written', { skip, timeout: 600_000 }, async (t) => {
  type Step = { name: string; times: Record<string, number>; files: (it: Town) => Files; begin: (it: Town, keys: Awaited<ReturnType<typeof keysBetween>>) => () => boolean };
  const probed = (it: Town): Files => ({ 'hosts.json': hostsFile([dueHost(it, 0), dueHost(it, 1)]) });
  const seen = (it: Town, is: (call: Call) => boolean) => (): boolean => it.hosts.some(({ calls }) => calls.some(is));
  const slow = (is: (call: Call) => boolean) => (it: Town): (() => boolean) => { it.hosts[0]!.next('slow', is); return seen(it, is); };
  const steps: Step[] = [
    { name: 'the offer of a probe', times: {}, files: probed, begin: slow(isOffer) },
    { name: 'the open of a probe', times: {}, files: probed, begin: slow(isOpen) },
    { name: 'the hour of a probe', times: {}, files: probed, begin: slow(({ path }) => path.endsWith('/ticks')) },
    { name: 'the wait of a probe', times: {}, files: probed, begin: (it) => { for (let i = 0; i < 99; i++) it.hosts[0]!.next({ status: 200, body: { lease: { state: 'running' } } }, isStatus); return seen(it, isStatus); } },
    { name: 'the reaper', times: { reaper: 200, again: 200 }, files: () => ({}), begin: (_, keys) => { keys.how = async (path): Promise<Way> => (path === '/v1/reap' ? (await sleep(1500), 'pass') : 'pass'); return () => keys.asked.includes('/v1/reap'); } },
    { name: 'the sweep', times: { sweep: 200, again: 200 }, files: () => ({}), begin: (_, keys) => { keys.how = async (path): Promise<Way> => (path === '/v1/sweep' ? (await sleep(1500), 'pass') : 'pass'); return () => keys.asked.includes('/v1/sweep'); } },
    { name: 'web addresses', times: { webFirst: 100 }, files: (it) => ({ ...withHomes([{}, {}])(it), 'web-blocks.json': JSON.stringify([0, 1].map((n) => ({ homeId: homeOf(n), blocked: true, at: 1 }))) }), begin: slow(isWeb) },
    { name: 'residents', times: { residentsFirst: 100 }, files: (it) => ({ ...withHomes([{}, {}])(it), [RESIDENTS_FILE]: [listed(0), listed(1)] }), begin: (it) => { it.card = (res) => void setTimeout(() => res.writeHead(404).end(), 1500); return () => it.homes.length > 0; } },
  ];
  for (const { name, times, files, begin } of steps) {
    const ofKeys = name === 'the reaper' ? '/v1/reap' : name === 'the sweep' ? '/v1/sweep' : undefined;
    const it = await rounds(times, files, { hosts: 2, settings: RICH });
    const door = it.doors[0]!;
    const keys = await between(t, it);
    const hasBegun = begin(it, keys);
    await door.startAlone!();
    await until(hasBegun, name);
    const began = Date.now();
    const askedOf = (path: string): number => keys.asked.filter((it) => it === path).length;
    const before = ofKeys && askedOf(ofKeys);
    process.kill(door.pid()!, 'SIGTERM');
    await until(() => door.pid() === undefined, `${name}: it ends`, 10_000);
    t.diagnostic(`${name}: ${Date.now() - began} ms`);
    // The times of these two are short here, so a round more would be asked for within the wait of the first.
    if (ofKeys) assert.deepEqual([before, askedOf(ofKeys)], [1, 1], name);
    // The second host, home or listing is never begun with.
    assert.deepEqual([callsOf(it, 1), it.hosts[0]!.calls.filter(isWeb).length <= 1, it.homes.length <= 1], [[], true, true], name);
    for (const file of ['hosts.json', 'door-ledger.json', RESIDENTS_FILE, 'web-blocks.json']) try { inFile(it, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const [host] = inFile<{ hosts: HostRecord[] }>(it, 'hosts.json').hosts;
    if (name.includes('probe')) assert.deepEqual([host!.probes.passed, host!.probes.failed], [1, 0], name);
    await door.stop();
  }
});

test('a door that is told to stop asks for no reaper and no sweep any more, also while an hour that is under way keeps it for a while', { skip, timeout: 200_000 }, async (t) => {
  const it = await rounds({ reaper: 100, sweep: 100, again: 100 }, (it) => ({ 'hosts.json': hostsFile([dueHost(it, 0)]) }), { settings: RICH });
  const door = it.doors[0]!;
  const keys = await between(t, it);
  const count = (path: string): number => keys.asked.filter((it) => it === path).length;
  it.hosts[0]!.next('slow', ({ path }) => path.endsWith('/ticks'));
  await door.startAlone!();
  await until(() => it.hosts[0]!.calls.some(({ path }) => path.endsWith('/ticks')), 'the hour');
  await until(() => count('/v1/reap') > 1 && count('/v1/sweep') > 1, 'both go round', 5_000);
  const before = [count('/v1/reap'), count('/v1/sweep')];
  process.kill(door.pid()!, 'SIGTERM');
  const began = Date.now();
  await until(() => door.pid() === undefined, 'it ends', 10_000);
  assert.ok(Date.now() - began > 1000, 'the hour kept it');
  // One of each may have been on its way, and one more until the door has seen the signal. In that second there would be some ten of each.
  const more = [count('/v1/reap') - before[0]!, count('/v1/sweep') - before[1]!];
  assert.ok(more.every((it) => it <= 2), more.join());
});

// ---- The operator's commands beside a door that runs

test('a host that the operator drops while the door runs is named to the reaper and probed no more', { skip, timeout: 200_000 }, async (t) => {
  const it = await rounds({ reaper: 700 }, () => ({}), { hosts: 2 });
  const keys = await between(t, it);
  const named: string[][] = [];
  keys.how = (path, body) => { if (path === '/v1/reap') named.push((JSON.parse(body) as { due: string[] }).due); return 'pass'; };
  const door = it.doors[0]!;
  await door.startAlone!();
  await until(() => named.length > 0, 'a round');
  assert.deepEqual(named[0], []);
  assert.equal(hostsCommand(['drop', it.hosts[1]!.id], { CHARTER_DATA_DIR: door.dataDir }, Date.now, () => {}), 0);
  await until(() => named.at(-1)!.length === 1, 'it is due');
  assert.deepEqual(named.at(-1), [it.hosts[1]!.id]);
});
