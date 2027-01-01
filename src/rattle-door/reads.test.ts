// What only reads, and hosts that register, in the Rattle door (rattle/door/src/{texts,offers,host_api}.rt and routes/), against the TypeScript door in the same town.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { doorTexts } from '../../scripts/door-texts.js';
import { BOUNTIES } from '../door/bounties.js';
import { HOSTS_FILE, HostRegistry, hostIdOf, rankOffers, type HostRecord } from '../door/hosts.js';
import { MCP_TOOLS } from '../door/mcp.js';
import { openApiDoc } from '../door/openapi.js';
import { RECURRING_BOUNTIES } from '../door/recurring.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { offerToJson } from '../offer.js';
import type { Offer } from '../types.js';
import { SLACK } from '../rattle-base/serve.js';
import { Asker, askJson } from './ask.js';
import { sameAnswers, type Sent } from './both.js';
import { both, ended, get, hash, hostsFile, keysInstead, LEDGER_FILE, ledgerFile, offerOf, recordOf, skip, tagged, towns } from './made.js';
import { texts } from './programs.js';
import type { Town } from './town.js';

// ---- The texts

test('the texts are those that the door in TypeScript serves', async () => {
  const texts = await doorTexts();
  const pieces = texts['openapi.json'] as Record<'plain' | 'sleep', [string, string, string]>;
  const usd = (n: bigint): string => `$${n}`;
  for (const [name, sleeps] of [['plain', false], ['sleep', true]] as const) {
    const [start, middle, end] = pieces[name];
    for (const email of [undefined, 'door@a.example']) {
      for (const [prices, price] of [
        [[], { mode: 'dynamic', currency: 'USD', min: '$1', max: '$9' }],
        [[5n, 5n], { mode: 'fixed', currency: 'USD', amount: '$5' }],
        [[7n, 5n, 6n], { mode: 'dynamic', currency: 'USD', min: '$5', max: '$7' }],
      ] as const) {
        assert.equal(start + (email ? `,"email":${JSON.stringify(email)}` : '') + middle + JSON.stringify(price) + end, JSON.stringify(openApiDoc([...prices], 9n, usd, email, sleeps)));
      }
    }
  }
  const mcp = texts['mcp.json'] as { tools: { name: string }[]; instructions: string; howToRent: { content: { text: string }[] } };
  assert.deepEqual(mcp.tools.map(({ name }) => name).sort(), [...MCP_TOOLS].sort());
  assert.ok(mcp.instructions.length > 100 && mcp.howToRent.content[0]!.text.length > 100);
  const { bounties, ...said } = texts['bounties.json'] as Record<string, unknown>;
  assert.deepEqual(bounties, [...BOUNTIES, ...RECURRING_BOUNTIES]);
  assert.deepEqual(Object.keys(said), ['paidFrom', 'rules', 'recurringRules']);
  assert.ok(Object.values(said).every((it) => String(it).length > 20));
});

// ---- What needs no town

test('a success rate is written as JavaScript writes the number, for all counts up to 300', { skip: coreRunsHere() }, async (t) => {
  const it = new Asker();
  t.after(() => it.stop());
  const said = (await it.ask('S', [300])) as number[][];
  assert.equal(said.length, 301);
  const text = JSON.stringify(said);
  const wanted = Array.from({ length: 301 }, (_, finished) => Array.from({ length: 301 - finished }, (_, failed) => (finished + failed === 0 ? 1 : finished / (finished + failed))));
  assert.equal(text, JSON.stringify(wanted));
  // `JSON.parse` would hide digits too many, so the text itself is looked at too.
  assert.equal(await it.ask('S', [300, 'text']), JSON.stringify(wanted));
});

test('so many clients are counted, and then the one who was let through longest ago is forgotten', { skip: coreRunsHere() }, async (t) => {
  const it = new Asker();
  t.after(() => it.stop());
  // Two in 1000 ms, of three clients at most.
  const steps: [string, number, boolean][] = [
    ['a', 0, true], ['b', 1, true], ['a', 2, true], ['a', 3, false], ['c', 4, true], ['b', 5, true], ['b', 6, false],
    // Of a (2), b (5) and c (4) it is a that goes, so a is new again, and in its turn c goes, which had one left, and not b.
    ['d', 7, true], ['a', 8, true], ['a', 9, true], ['a', 10, false], ['b', 11, false], ['d', 12, true], ['d', 13, false],
    // The time of b is over for the first of its two.
    ['b', 1_001, true], ['b', 1_002, false],
  ];
  assert.deepEqual(await it.ask('B', ['limit', 2, 1_000, 3, steps.map(([who, at]) => [who, at])]), steps.map(([, , wanted]) => wanted));
});

test('those who come while enough wait get the last list for 10 minutes, and none that is older', { skip: coreRunsHere() }, async () => {
  const at = 1_766_500_000_000;
  const cases: [number | null, number, boolean][] = [
    [null, at, false], [at, at, true], [at, at + 61_000, true], [at, at + 600_000, true], [at, at + 600_001, false], [at, at + 3 * 3_600_000, false],
    // A clock that was set back.
    [at, at - 5_000, true],
  ];
  for (const [made, now, wanted] of cases) assert.equal(await askJson('B', ['late', made, now]), wanted, `${made} ${now}`);
});

test('offers are ranked as in TypeScript', { skip: coreRunsHere() }, async (t) => {
  const below = seeded(6);
  for (let round = 0; round < 40; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'charter-rank-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const hosts: HostRecord[] = Array.from({ length: 1 + below(8) }, (_, i) => {
      const url = `https://h${round}-${i}.example`;
      return {
        hostId: hash(url), url, state: (['listed', 'listed', 'listed', 'hidden', 'probing', 'dropped'] as const)[below(6)]!, registeredAt: i,
        probes: { passed: 1, failed: 0, consecutiveFailed: 0 }, leases: ended(below(3) * below(6), below(3)), intervalsPaid: 0, homeTested: below(2) === 1,
      };
    });
    writeFileSync(join(dir, HOSTS_FILE), JSON.stringify({ hosts, homes: {}, firstProbes: { day: '', count: 0 } }));
    const offers = Array.from({ length: below(14) }, (_, i): Offer => {
      const { hostId, url } = hosts[below(hosts.length)]!;
      return {
        id: `o${below(4)}${i}`, hostId, url, payTo: `0x${'a'.repeat(40)}`, cpu: 1, memoryMiB: 1, intervalSeconds: 3600, firstTickGraceSeconds: 90, tickPrice: BigInt(1 + below(4)), openPrice: 0n, statusPrice: 0n,
        images: [], hiddenHost: false, hiddenEgress: false, expiresAt: 1,
      };
    });
    const waiting = hosts.filter(() => below(4) === 0).map(({ hostId }) => hostId);
    const it = new Asker();
    t.after(() => it.stop());
    assert.deepEqual(await it.ask('b', [dir, 100, Date.now()]), []);
    const registry = new HostRegistry(join(dir, HOSTS_FILE));
    for (const home of [false, true]) {
      for (const who of [[], waiting]) {
        const wanted = rankOffers([...offers], registry, { home, waiting: (id) => who.includes(id) }).map(({ hostId, id }) => `${hostId}:${id}`);
        assert.deepEqual(await it.ask('R', [tagged(offers), who, home]), wanted);
      }
    }
    await it.end();
  }
});

// ---- The first routes

const OPEN = ['/v1/door', '/v1/offers', '/v1/recent', '/openapi.json', '/moltbook'];

test('with no host, the open reads answer alike', { skip, timeout: 120_000 }, async () => {
  const it = await both({ hosts: 0, files: () => ({ [HOSTS_FILE]: { hosts: [], homes: {}, firstProbes: { day: '', count: 0 } } }) });
  await sameAnswers(it, [
    ...OPEN.flatMap((path) => [get(path), get(`${path}/`), get(`${path}?a=b`), { method: 'HEAD', path }, { method: 'POST', path, body: {} }, { method: 'DELETE', path }, { method: 'OPTIONS', path }]),
    // Nor is anything else there.
    ...['/v1', '/v1/', '/v1/nothing', '/v1/doors', '/v1/door/a', '/v1/offers/a', '/v1/recent/a', '/openapi', '/openapi.json/a', '/moltbook/a', '//v1/door', '/v1//door'].flatMap((path) => [get(path), { method: 'POST', path, body: {} }, { method: 'OPTIONS', path }]),
    // What the client has already.
    { ...get('/v1/door'), keep: { tag: 'header etag' } }, get('/v1/door', { 'if-none-match': '$tag' }), get('/v1/offers', { 'if-none-match': 'W/"2-l9Fw4VUO7kr8CvBlt4zaMCqXZ0w"' }),
  ]);
});

test('/moltbook leads on, in the words that a client takes', { skip, timeout: 120_000 }, async () => {
  const it = towns[0]!;
  const accepts = [
    '*/*', 'text/html', 'text/plain', 'text/*', 'application/json', '', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', 'text/plain;q=0.5, text/html;q=0.6', 'text/html;q=0, */*',
    'text/html;q=0', 'text/*;q=0.3, text/html;q=0.2', 'TEXT/HTML', 'text/html;level=1', 'text/html ; q=0.9 , text/plain ; q=0.901', '*/*;q=0', 'nonsense', '*/html', ',,text/html', 'text/html;q=1, text/plain;q=1', '*/*, text/html;q=0.5',
  ];
  await sameAnswers(it, accepts.flatMap((accept) => [get('/moltbook', { accept }), { method: 'HEAD', path: '/moltbook', headers: { accept } }]));
});

/** Two hosts with a record, one that is hidden, one that does not answer, and leases of all. */
function mixed(it: Town): Record<string, unknown> {
  const lately = Date.now();
  const offer = (k: number): Offer => offerOf(it, k);
  const lease = (n: number, k: number, ticks: number, ago: number, payer?: string) => ({ id: hash(`lease ${n}`).slice(0, 32), offer: offer(k), createdAt: lately - ago, ticks, ...(payer ? { payer } : {}) });
  return {
    [HOSTS_FILE]: hostsFile([
      recordOf(it, 0, { leases: ended(7, 1), homeTested: true, probes: { passed: 3, failed: 1, consecutiveFailed: 0, lastAt: lately, lastFailedAt: lately - 1e9 } }),
      recordOf(it, 1, { leases: ended(1, 2) }),
      recordOf(it, 2, { state: 'hidden', offer: offer(2), offerFetchedAt: lately }),
      recordOf(it, 3, { leases: ended(3, 0) }),
      // Its last offer still counts, and that of the next no longer.
      recordOf(it, 4, { offer: offer(4), offerFetchedAt: lately - 5 * 60_000 }),
      recordOf(it, 5, { offer: offer(5), offerFetchedAt: lately - 11 * 60_000 }),
    ]),
    [LEDGER_FILE]: ledgerFile([
      ...Array.from({ length: 14 }, (_, n) => lease(n, n % 3, n % 4, 1e7 * ((n * 5) % 7), n % 2 ? `0x${'Ab'.repeat(20)}` : undefined)),
      lease(20, 0, 1, 1e7), lease(21, 4, 2, 5),
    ]),
  };
}

test('two hosts, a hidden one and some that are not reached: the open reads answer alike, with the same calls and files', { skip, timeout: 120_000 }, async () => {
  const it = await both({ hosts: 6, files: mixed });
  for (const k of [3, 4, 5]) it.hosts[k]!.next('leave');
  const again = OPEN.map((path) => get(path));
  await sameAnswers(it, [...again, ...again, ...OPEN.map((path) => ({ method: 'HEAD', path }))]);
  const shown = (await (await fetch(`${it.doors[1]!.url}/v1/offers`)).json()) as { offerId: string }[];
  assert.deepEqual(shown.map(({ offerId }) => it.hosts.findIndex(({ id }) => offerId.startsWith(id))), [0, 4, 1]);
  assert.deepEqual(it.hosts.map(({ calls }) => calls.filter(({ door }) => door === 1).length), [1, 1, 0, 1, 1, 1], 'one call for each listed host whose offer is old');
});

test('an offer that the door would not take is not listed', { skip, timeout: 180_000 }, async () => {
  const wrong: [Record<string, unknown> | string, number?][] = [
    ['{', 200], [{}, 500], [{ payTo: 'none' }], [{ tickPrice: 5 }], [{ tickPrice: '0' }], [{ openPrice: '1' }], [{ statusPrice: '1' }], [{ intervalSeconds: 60 }], [{ firstTickGraceSeconds: 91 }], [{ url: 'https://other.example' }],
    [{ id: 'x'.repeat(129) }], [{ images: Array.from({ length: 17 }, () => 'charter-home') }], [{ tickPrice: '1'.repeat(30) }],
    // Taken, and not shown: over what the door pays, of no image, and past its time. The last is shown.
    [{ tickPrice: '50001' }], [{ images: ['else'] }], [{ images: [] }], [{ expiresAt: 1 }], [{ expiresAt: 0 }],
    [{ rattle: ['prove', 'run'], job: { cpu: 1, memoryMiB: 2, more: 1 }, xHandle: 'a_host', more: { a: 1 }, home: { diskGiB: 1, retentionDays: 3, slots: 2, free: 0, staticWeb: true, http: true, sleep: { hoursPerPaidHour: 12, places: 1, more: 2 } } }],
    [{ home: { diskGiB: 1, retentionDays: 3, slots: 2, shortRetentionDays: 4 } }],
  ];
  const it = await both({ hosts: wrong.length, files: (t) => ({ [HOSTS_FILE]: hostsFile(wrong.map((_, k) => recordOf(t, k))) }) });
  for (const [k, [change, status = 200]] of wrong.entries()) {
    const good = JSON.parse(JSON.stringify(it.hosts[k]!.offer, (_n, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as object;
    it.hosts[k]!.next({ status, body: typeof change === 'string' ? change : { ...good, ...change } });
  }
  await sameAnswers(it, [get('/v1/offers'), get('/openapi.json')]);
  const shown = (await (await fetch(`${it.doors[1]!.url}/v1/offers`)).json()) as unknown[];
  assert.equal(shown.length, 1);
});

test('the offers are asked for again after 60 seconds, and by one of those who ask at once', { skip, timeout: 180_000 }, async () => {
  const it = await both({ hosts: 1, files: (t) => ({ [HOSTS_FILE]: hostsFile([recordOf(t, 0, { offer: offerOf(t, 0), offerFetchedAt: Date.now() - 20_000 })]) }) });
  const calls = (): number[] => [0, 1].map((n) => it.hosts[0]!.calls.filter(({ door }) => door === n).length);
  // The first start took some seconds of these.
  await sameAnswers(it, [get('/v1/offers')]);
  const begun = Date.now();
  assert.deepEqual(calls(), [0, 0], 'the offer is young');
  await sleep(50_000);
  await sameAnswers(it, [get('/v1/offers')]);
  assert.deepEqual(calls(), [0, 0], 'the offer is old, and the list is not');
  await sleep(begun + 61_000 - Date.now());
  await Promise.all(it.doors.flatMap(({ url }) => Array.from({ length: 20 }, async () => assert.equal((await fetch(`${url}/v1/offers`)).status, 200))));
  assert.deepEqual(calls(), [1, 1]);
  await sameAnswers(it, [get('/v1/offers')]);
});

test('of 36 hosts none is missing in the list, also when no thread can be made', { skip, timeout: 180_000 }, async () => {
  const COUNT = 36;
  const old = (t: Town): Record<string, unknown> => ({ [HOSTS_FILE]: hostsFile(t.hosts.map((_, k) => recordOf(t, k))) });
  const it = await both({ hosts: COUNT, files: old });
  await sameAnswers(it, [get('/v1/offers')]);
  const wanted = it.hosts.map(({ id }) => id).sort();
  const hostsIn = (list: { offerId: string }[]): string[] => list.map(({ offerId }) => offerId.split(':')[0]!).sort();
  assert.deepEqual(hostsIn((await (await fetch(`${it.doors[1]!.url}/v1/offers`)).json()) as never), wanted);

  // Another door gets no more threads once it has the one for this connection: Linux counts all of the user, and these are more than one.
  const [door] = (await both({ hosts: 4, doors: ['rattle'], files: old })).doors;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const read = (path: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    httpGet(door!.url + path, { agent }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => resolve({ status: res.statusCode!, text }));
    }).on('error', reject);
  });
  try {
    assert.equal((await read('/robots.txt')).status, 200);
    execFileSync('prlimit', ['--pid', String(door!.pid()), '--nproc=1:1']);
    const { status, text } = await read('/v1/offers');
    assert.deepEqual([status, (JSON.parse(text) as unknown[]).length], [200, 4]);
  } finally {
    agent.destroy();
  }
});

test('32 hosts at once are asked for their offers, and the others after them', { skip, timeout: 180_000 }, async () => {
  const COUNT = 40;
  const it = await both({ hosts: COUNT, files: (t) => ({ [HOSTS_FILE]: hostsFile(t.hosts.map((_, k) => recordOf(t, k, { offer: offerOf(t, k), offerFetchedAt: Date.now() - 4 * 60_000 }))) }) });
  for (const host of it.hosts) host.next('hang');
  const asked = (n: number): number => it.hosts.filter(({ calls }) => calls.some(({ door }) => door === n)).length;
  const lists = it.doors.map(async ({ url }) => ((await (await fetch(`${url}/v1/offers`)).json()) as unknown[]).length);
  await sleep(5_000);
  assert.deepEqual([asked(0), asked(1)], [COUNT, 32]);
  // Each keeps its last offer.
  assert.deepEqual(await Promise.all(lists), [COUNT, COUNT]);
  assert.deepEqual([asked(0), asked(1)], [COUNT, COUNT]);
});

test('while a dark host is waited for, 6 wait for the offers, the others get the last list, and leases are read', { skip, timeout: 240_000 }, async () => {
  const id = 'c'.repeat(32);
  const it = await both({ hosts: 2, doors: ['rattle'], files: (t) => ({
    [HOSTS_FILE]: hostsFile([recordOf(t, 0), recordOf(t, 1)]), [LEDGER_FILE]: ledgerFile([{ id, offer: offerOf(t, 0), createdAt: Date.now() - 60_000, ticks: 1 }]),
  }) });
  const [url, good, dark] = [it.doors[0]!.url, it.hosts[0]!, it.hosts[1]!];
  const read = async (path: string): Promise<{ status: number; body: any; ms: number }> => {
    const from = performance.now();
    const res = await fetch(url + path);
    return { status: res.status, body: await res.json(), ms: performance.now() - from };
  };
  const round = async (part: number): Promise<{ status: number; body: any; ms: number }[]> => {
    dark.next('hang');
    good.next({ status: 200, body: { lease: { id, state: 'running', outputParts: 2, paidThrough: Date.now() + 1e6 } } }, ({ path }) => path === `/v1/leases/${id}`);
    good.next({ status: 200, body: { part, parts: 2, data: 'YQ==' } }, ({ path }) => path.endsWith(`/output/${part}`));
    const lists = Array.from({ length: 64 }, (_, i) => read(i % 2 ? '/openapi.json' : '/v1/offers'));
    await sleep(1_000);
    // One after the other, since a part needs the lease.
    for (const path of [`/v1/leases/${id}`, `/v1/leases/${id}/output/${part}`]) {
      const { status, body, ms } = await read(path);
      assert.deepEqual([path, status], [path, 200], JSON.stringify(body));
      // The dark host is waited for for 9 seconds more.
      assert.ok(ms < SLACK, `${path}: ${ms} ms`);
    }
    return Promise.all(lists);
  };
  const isLate = ({ ms }: { ms: number }): boolean => ms > 5_000;
  // The first list of all: there is no last one.
  const first = await round(0);
  assert.equal(first.filter(isLate).length, 6);
  assert.deepEqual(first.filter((one) => !isLate(one)).map(({ status, body }) => [status, body]), Array.from({ length: 58 }, () => [503, { error: 'capacity' }]));
  assert.ok(first.filter(isLate).every(({ status }) => status === 200));
  await sleep(61_000);
  const later = await round(1);
  assert.equal(later.filter(isLate).length, 6);
  assert.ok(later.every(({ status }) => status === 200));
  for (const [i, { body }] of later.entries()) {
    if (i % 2 === 0) assert.deepEqual(body.map(({ offerId }: { offerId: string }) => offerId.split(':')[0]), [good.id]);
  }
  assert.ok(later.filter((one) => !isLate(one)).every(({ ms }) => ms < SLACK));
  assert.equal(dark.calls.filter(({ path }) => path === '/v1/offer').length, 2, 'one call for each list');
});

test('while 6 wait for the offers, one more gets a last list of 10 minutes, and 503 when it is older', { skip, timeout: 120_000 }, async () => {
  const it = await both({ hosts: 1, doors: ['rattle'], files: (t) => ({ [HOSTS_FILE]: hostsFile([recordOf(t, 0)]) }) });
  const door = it.doors[0]!;
  const env = readFileSync(`/proc/${door.pid()}/environ`, 'utf8').split('\0').filter((x) => x.startsWith('CHARTER_')).map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]);
  // The records have one writer.
  await door.stop();
  for (const [age, expected] of [[590_000, [200, []]], [601_000, [503, { error: 'capacity' }]]] as const) {
    it.hosts[0]!.next('hang');
    const asker = new Asker(60_000, [], door.way);
    // The list is made when the host was waited for, so the first 6 have one with nothing.
    const said = await asker.ask('L', [env, await texts(), age, 7]) as unknown[];
    asker.stop();
    const late = said.filter((x) => JSON.stringify(x) === JSON.stringify(expected)).length;
    assert.equal(said.length, 7);
    assert.deepEqual([late, said.length - late], age < 600_000 ? [7, 0] : [1, 6], JSON.stringify(said));
    assert.equal(it.hosts[0]!.calls.filter(({ path }) => path === '/v1/offer').length, age < 600_000 ? 1 : 2, 'one asks the host');
  }
});

// ---- Hosts

const register = (url: unknown, from?: string): Sent => ({ method: 'POST', path: '/v1/hosts', body: { url }, ...(from ? { headers: { 'x-forwarded-for': from } } : {}) });

test('every host that is not dropped is listed with its record, and none when there is none', { skip, timeout: 120_000 }, async () => {
  await sameAnswers(towns[0]!, [get('/v1/hosts'), get('/v1/hosts/'), { method: 'HEAD', path: '/v1/hosts' }, { method: 'DELETE', path: '/v1/hosts' }, { method: 'OPTIONS', path: '/v1/hosts' }, get('/v1/hosts/a')]);
  const at = Date.now() - 86_400_000;
  const it = await both({
    hosts: 5,
    files: (t) => ({
      [HOSTS_FILE]: hostsFile([
        recordOf(t, 0, { registeredAt: at + 5, leases: ended(2, 1) }), recordOf(t, 1, { registeredAt: at, state: 'hidden', probes: { passed: 0, failed: 2, consecutiveFailed: 2, lastAt: Date.now(), lastFailedAt: at + 9 } }),
        recordOf(t, 2, { registeredAt: at, state: 'dropped' }), recordOf(t, 3, { registeredAt: at, state: 'probing' }), recordOf(t, 4, { registeredAt: at + 5 }),
      ]),
    }),
  });
  await sameAnswers(it, [get('/v1/hosts')]);
  assert.equal(((await (await fetch(`${it.doors[1]!.url}/v1/hosts`)).json()) as unknown[]).length, 4);
});

test('a host that gets no deposit for want of room says so, and is offered last', { skip, timeout: 120_000 }, async () => {
  const young = { offerFetchedAt: Date.now() };
  // With no room at all each host waits that has passed a probe and holds nothing.
  const it = await both({
    hosts: 4, settings: { CHARTER_HOST_CAPITAL_CAP: '0' },
    files: (t) => ({ [HOSTS_FILE]: hostsFile([
      recordOf(t, 0, { ...young, offer: offerOf(t, 0) }), recordOf(t, 1, { ...young, offer: { ...offerOf(t, 1), tickPrice: 40_000n }, probes: { passed: 0, failed: 0, consecutiveFailed: 0, lastAt: Date.now() } }),
      recordOf(t, 2, { state: 'dropped' }), recordOf(t, 3, { state: 'hidden' }),
    ]) }),
  });
  await sameAnswers(it, [get('/v1/hosts'), get('/v1/offers')]);
  const hosts = (await (await fetch(`${it.doors[1]!.url}/v1/hosts`)).json()) as { hostId: string; record: { funding?: string } }[];
  assert.deepEqual(hosts.map(({ hostId, record }) => [it.hosts.findIndex(({ id }) => id === hostId), record.funding]), [[0, 'waiting'], [1, undefined], [3, 'waiting']]);
});

test('that a host waits for its deposit is told as the key program said it last, some seconds ago', { skip, timeout: 120_000 }, async () => {
  const it = await both({ hosts: 1, doors: ['rattle'], files: (t) => ({ [HOSTS_FILE]: hostsFile([recordOf(t, 0)]) }) });
  const door = it.doors[0]!;
  let waiting = false;
  const asked = await keysInstead(door, ({ who, books }) => ({ '/v1/who': () => who, '/v1/books': () => ({ ...books, hosts: [{ hostId: it.hosts[0]!.id, deposited: '0', charged: '0', atRisk: '0', waiting }] }) }));
  const funding = async (): Promise<unknown> => ((await (await fetch(`${door.url}/v1/hosts`)).json()) as { record: { funding?: string } }[])[0]!.record.funding;
  /** Until it has asked once more, and has read the answer. */
  const next = async (): Promise<void> => {
    const before = asked['/v1/books'] ?? 0;
    for (const until = Date.now() + 20_000; (asked['/v1/books'] ?? 0) === before; await sleep(20)) assert.ok(Date.now() < until, 'it does not ask');
    await sleep(300);
  };
  await next();
  assert.equal(await funding(), undefined);
  waiting = true;
  assert.equal(await funding(), undefined, 'it has not asked again yet');
  await next();
  assert.equal(await funding(), 'waiting');
});

test('a host registers, and is refused, in the same words', { skip, timeout: 240_000 }, async () => {
  const wrong: ([Record<string, unknown> | string, number?] | 'leave')[] = [
    ['<p>'], [''], ['{"payTo":'], ['[]'], ['null'], ['"a"'], ['5'], [{}, 500], [{}, 404], [{}, 204], [{ payTo: 5 }], [{ payTo: '0x1' }], [{ intervalSeconds: 86_401 }], [{ intervalSeconds: 1e300 }], [{ intervalSeconds: '3600' }], [{ intervalSeconds: 60 }],
    [{ url: 'https://other.example' }], [{ url: 'http://host.example' }], [{ url: 'none' }], [{ hostId: 'a'.repeat(64) }], [{ openPrice: '5' }], [{ statusPrice: '5' }], [{ firstTickGraceSeconds: 91 }], [{ tickPrice: '50001' }], [{ tickPrice: '9'.repeat(40) }],
    [{ xHandle: '@a' }], [{ xHandle: 'a'.repeat(16) }], [{ rattle: [] }], [{ rattle: ['run', 'run'] }], [{ rattle: ['fly'] }], [{ job: null }], [{ home: null }], [{ home: { diskGiB: 1, retentionDays: 1, slots: 1, free: 2 } }], [{ home: { diskGiB: 1, retentionDays: 1, slots: 1, root: false } }],
    [{ cpu: 0.5 }], [{ cpu: 0 }], [{ expiresAt: -1 }], [{ expiresAt: 1e16 }], [{ images: 'a' }], [{ images: [5] }], [{ id: '' }], [{ hiddenHost: 1 }], [{ more: 'x'.repeat(70_000) }], 'leave',
    // One over what a name, the list of images and a price may have. Of several the first is told, and each after what stands before them.
    [{ id: 'x'.repeat(129) }], [{ id: 'é'.repeat(65) }], [{ images: Array.from({ length: 17 }, (_, i) => `i${i}`) }], [{ images: ['charter-home', 'x'.repeat(129)] }], [{ images: ['\u{1f600}'.repeat(33)] }], [{ tickPrice: `1${'0'.repeat(18)}` }], [{ tickPrice: '9'.repeat(18) }],
    [{ id: 'x'.repeat(129), images: ['x'.repeat(129)], tickPrice: '9'.repeat(19) }], [{ images: ['x'.repeat(129)], tickPrice: '9'.repeat(19) }], [{ id: 'x'.repeat(129), firstTickGraceSeconds: 91 }],
    // Taken.
    [{ tickPrice: '50000', images: [], xHandle: '_a_' }], [{ tickPrice: '50000', id: 'é\u{1f600}', expiresAt: 0, more: 1 }], [{ tickPrice: '50000', id: 'é'.repeat(64), images: Array.from({ length: 16 }, (_, i) => `${i}`.padEnd(128, 'x')) }],
  ];
  const n = wrong.length;
  const urlOf = (k: number): string => `https://host${k}.example`;
  // One that is listed, one that its failures dropped, and two that are new and ask more than most may, one of which the operator lets.
  const it = await both({
    hosts: n + 4, settings: { CHARTER_LARGE_HOSTS: hostIdOf(urlOf(n + 2)), CHARTER_HOST_DEPOSIT: '400000' },
    files: (t) => ({ [HOSTS_FILE]: hostsFile([recordOf(t, n), recordOf(t, n + 1, { state: 'dropped', probes: { passed: 1, failed: 3, consecutiveFailed: 3 } }), recordOf(t, 9, { state: 'hidden' })]) }),
  });
  const good = (k: number): object => JSON.parse(offerToJson(it.hosts[k]!.offer)) as object;
  for (const [k, one] of wrong.entries()) {
    if (one === 'leave') it.hosts[k]!.next('leave');
    else {
      const [change, status = 200] = one;
      it.hosts[k]!.next(typeof change === 'string' ? { status, raw: change } : { status, body: { ...good(k), ...change } });
    }
  }
  for (const k of [n, n + 1]) it.hosts[k]!.next({ status: 200, raw: `\ufeff${JSON.stringify({ ...good(k), tickPrice: '50000' })}` });
  // This machine is not among them: the doors of a town may call it (way-out.test.ts has it refused).
  const urls = [
    undefined, 5, null, '', 'a', 'host0.example', 'http://host0.example', 'https://host0.example/a', 'https://host0.example?a', 'https://a@host0.example', 'https://localhost', 'https://10.0.0.1', 'https://[::1]', 'https://nobody', 'ftp://host0.example', ['https://host0.example'],
    // No such name, and one whose server is another.
    'https://nothing.invalid', 'https://a.example',
  ];
  await sameAnswers(it, [
    ...urls.map((url) => register(url)),
    { method: 'POST', path: '/v1/hosts', body: [] }, { method: 'POST', path: '/v1/hosts', body: {} }, { method: 'POST', path: '/v1/hosts', body: '' },
    ...it.hosts.map(({ url }) => register(url)),
    get('/v1/hosts'), get('/v1/offers'),
    // Once an hour for each, however it is written.
    register(it.hosts[0]!.url), register(` HTTPS://HOST${n + 2}.example:443/ `), register(it.hosts[n]!.url),
  ]);
  const states = JSON.parse(readFileSync(join(it.doors[1]!.dataDir, HOSTS_FILE), 'utf8')) as { hosts: HostRecord[] };
  assert.deepEqual(states.hosts.map(({ url }) => url).sort(), [9, n - 3, n - 2, n - 1, n, n + 1, n + 2].map(urlOf).sort(), 'three were there, and four are new');
});

/** Hosts that wait for a first probe, that nobody answers for, with offers longer than the bounds. */
const waitingHosts = (many: number): HostRecord[] => Array.from({ length: many }, (_, i) => {
  const url = `https://waits${i}.example`;
  const offer = { id: `${i}`.padEnd(400, 'x'), hostId: hostIdOf(url), url, payTo: `0x${'1'.repeat(40)}`, cpu: 1, memoryMiB: 512, intervalSeconds: 3600, firstTickGraceSeconds: 90, tickPrice: 10n ** 20n, openPrice: 0n, statusPrice: 0n, images: Array.from({ length: 40 }, (_, k) => `${k}`.padEnd(300, 'x')), hiddenHost: false, hiddenEgress: false, expiresAt: 0 } as unknown as Offer;
  return { hostId: offer.hostId, url, state: 'probing', registeredAt: Date.now() - 86_400_000 + i, probes: { passed: 0, failed: 0, consecutiveFailed: 0 }, leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false, offer, offerFetchedAt: 5, lastSeenAt: Date.now() - 86_400_000 };
});
/** None is probed today. */
const NO_PROBES = { CHARTER_PROBES_PER_DAY: '0' };

test('a new host is not taken while 300 wait for a first probe, once its offer was looked at, and one that is known registers', { skip, timeout: 240_000 }, async () => {
  const none = { passed: 0, failed: 0, consecutiveFailed: 0 };
  const it = await both({
    hosts: 9, settings: NO_PROBES,
    // Those that do not count: one that was probed, though it waits for the next, a hidden one and a dropped one.
    files: (t) => ({ [HOSTS_FILE]: hostsFile([...waitingHosts(298), recordOf(t, 0, { state: 'probing', probes: none }), recordOf(t, 1, { state: 'probing' }), recordOf(t, 2, { state: 'hidden' }), recordOf(t, 3, { state: 'dropped', probes: { ...none, failed: 3, consecutiveFailed: 3, lastAt: 5 } })]) }),
  });
  it.hosts[5]!.next({ status: 200, body: { ...(JSON.parse(offerToJson(it.hosts[5]!.offer)) as object), openPrice: '5' } });
  it.hosts[6]!.offer.tickPrice = 50_001n;
  // The 300th, and then those that are one too many: one with a bad offer, one that is too dear, and a good one.
  await sameAnswers(it, [4, 5, 6, 7, 0, 1, 2, 3].map((k) => register(it.hosts[k]!.url)));
  const said = await Promise.all(it.doors.map(async ({ url }) => {
    const res = await fetch(`${url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: it.hosts[8]!.url }) });
    return [res.status, await res.json()];
  }));
  assert.deepEqual(said, [[503, { error: 'capacity' }], [503, { error: 'capacity' }]]);
  const ids = (door: number): string[] => (JSON.parse(readFileSync(join(it.doors[door]!.dataDir, HOSTS_FILE), 'utf8')) as { hosts: HostRecord[] }).hosts.map(({ hostId }) => hostId);
  for (const door of [0, 1]) assert.deepEqual([4, 5, 6, 7, 8].map((k) => ids(door).includes(it.hosts[k]!.id)), [true, false, false, false, false]);
  await sameAnswers(it, [get('/v1/hosts')]);
});

test('a file with more hosts that wait, and with longer offers, than a door takes now is read as it is', { skip, timeout: 240_000 }, async () => {
  const over = { id: 'y'.repeat(500), images: ['charter-home', ...Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(200, 'y'))] };
  const it = await both({
    hosts: 3, settings: NO_PROBES,
    files: (t) => ({ [HOSTS_FILE]: hostsFile([...waitingHosts(320), recordOf(t, 0, { offer: { ...offerOf(t, 0), ...over }, offerFetchedAt: Date.now() }), recordOf(t, 1, { offer: { ...offerOf(t, 1), ...over }, offerFetchedAt: Date.now() - 120_000 })]) }),
  });
  // The second is asked again, and its answer is refused now.
  Object.assign(it.hosts[1]!.offer, over);
  await sameAnswers(it, [get('/v1/hosts'), get('/v1/offers'), register(it.hosts[1]!.url), register(it.hosts[2]!.url)]);
  for (const { dataDir } of it.doors) {
    const { hosts } = JSON.parse(readFileSync(join(dataDir, HOSTS_FILE), 'utf8')) as { hosts: HostRecord[] };
    assert.deepEqual([hosts.length, hosts[0]!.offer!.id.length, hosts[319]!.offer!.images.length, hosts[321]!.offer!.id.length], [322, 400, 40, 500]);
  }
});

test('where a host is refused otherwise than by the door in TypeScript', { skip, timeout: 120_000 }, async () => {
  const cases: [Record<string, unknown>, unknown[], unknown[]][] = [
    [{ intervalSeconds: 86_400.5 }, [400, 'bad_offer', 'interval'], [400, 'bad_offer', 'unparseable']],
    [{ more: Array.from({ length: 2000 }, () => 1) }, [202], [400, 'bad_offer', 'unparseable']],
    [{ url: 'https://xn--a.example' }, [400, 'bad_offer', 'unparseable'], [400, 'bad_offer', 'url_mismatch']],
    // Its first letter is a wide one, which a browser reads as the usual one.
    [{ url: 'https://\uff48ost3.example' }, [202], [400, 'bad_offer', 'url_mismatch']],
  ];
  const it = await both({ hosts: cases.length, files: () => ({ [HOSTS_FILE]: hostsFile([]) }) });
  for (const [k, [change, ...wanted]] of cases.entries()) {
    it.hosts[k]!.next({ status: 200, body: { ...(JSON.parse(offerToJson(it.hosts[k]!.offer)) as object), ...change } });
    const got = await Promise.all(it.doors.map(async ({ url }) => {
      const res = await fetch(`${url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: it.hosts[k]!.url }) });
      const { error, reason } = (await res.json()) as { error?: string; reason?: string };
      return [res.status, ...[error, reason].filter((word) => word !== undefined)];
    }));
    assert.deepEqual(got, wanted, JSON.stringify(change).slice(0, 80));
  }
});

test('one address registers ten times an hour, and is the one that the proxy says', { skip, timeout: 120_000 }, async () => {
  const it = towns[0]!;
  await sameAnswers(it, [
    ...Array.from({ length: 11 }, (_, i) => register(`https://a${i}`, '198.51.100.7')),
    // What a client adds itself does not count, and another client is let in.
    register('https://b', '203.0.113.9, 198.51.100.7'), register('https://b', '198.51.100.7, 203.0.113.9'),
  ]);
  const last = await fetch(`${it.doors[1]!.url}/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body: '{}' });
  assert.equal(last.status, 429);
});

test('with no proxy named, what a client writes into X-Forwarded-For changes nothing', { skip, timeout: 120_000 }, async () => {
  const id = 'd'.repeat(32);
  const it = await both({ hosts: 1, settings: { CHARTER_DOOR_TRUST_PROXY: '' }, files: (t) => ({ [HOSTS_FILE]: hostsFile([recordOf(t, 0)]) }) });
  for (const { kind, url } of it.doors) {
    const from = (n: number): Record<string, string> => ({ 'x-forwarded-for': `198.51.100.${n}`, 'content-type': 'application/json' });
    const [reads, registers]: [number[], number[]] = [[], []];
    for (let n = 0; n < 122; n++) reads.push((await fetch(`${url}/v1/leases/${id}`, { headers: from(n) })).status);
    for (let n = 0; n < 12; n++) registers.push((await fetch(`${url}/v1/hosts`, { method: 'POST', headers: from(n), body: JSON.stringify({ url: `https://a${n}` }) })).status);
    assert.deepEqual([kind, reads.filter((status) => status === 404).length, reads.slice(120)], [kind, 120, [429, 429]]);
    assert.deepEqual([kind, registers.filter((status) => status === 400).length, registers.slice(10)], [kind, 10, [429, 429]]);
  }
});
