import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sameAnswers, type Sent } from './both.js';
import { idOf, withLeases } from './hours.js';
import { both, get, hash, hostsFile, LEDGER_FILE, recordOf, skip } from './made.js';
import { FETCH, home, homeOf, isOpen, keyOf, ledgerOf, offerId, opens, openOf, PYTHON, RATTLE, rentOf } from './rents.js';
import { DOOR, FUND_ADDRESS, RENTER, type Town } from './town.js';

/** `POST /v1/leases` (rent.rt) beside the TypeScript door. */

const EMPTY = { 'tick-txs.jsonl': '', 'optin-codes.jsonl': '', [LEDGER_FILE]: '[]' };
const REFERRAL = '0x52908400098527886E0F7030069857D2E4169EE7';
const jobsAsked = (it: Town, door = 1): any[] => it.hosts.flatMap(({ calls }) => calls).filter((call) => call.door === door && isOpen(call)).map(({ body }) => JSON.parse(body).job);

test('a lease of each kind of job is opened, and the ledger has it', { skip, timeout: 300_000 }, async () => {
  const it = await both({ hosts: 2, files: () => EMPTY });
  const files = { 'src/main.rt': `fn main() {}\n${'// x\n'.repeat(9_000)}` };
  await sameAnswers(it, [
    openOf({ offerId: offerId(it), ...FETCH }, { keep: { lease: 'leaseId' } }), get('/v1/leases/$lease'),
    openOf({ offerId: offerId(it, 1), ...PYTHON }), openOf({ ...RATTLE, offerId: offerId(it), more: 1 }), openOf({ offerId: offerId(it), rattle: { files, prove: false } }),
    openOf({ offerId: offerId(it), ...FETCH, referral: REFERRAL }), openOf({ offerId: offerId(it), ...FETCH, referral: null }),
    openOf({ offerId: offerId(it, 1), ...home(0), referral: REFERRAL }), openOf({ offerId: offerId(it), home: { sshKeys: [keyOf(1)], image: 'charter-hermes' } }),
    // The host has this home already, and says so. The door does not look.
    openOf({ offerId: offerId(it, 1), ...home(0) }),
  ]);
  assert.equal(opens(it), 9);
  const all = ledgerOf(it);
  assert.deepEqual([all.length, all[4]!.referral, all[6]!.homeId, all[6]!.image, all[0]!.homeId], [9, REFERRAL.toLowerCase(), homeOf(0), 'charter-home', undefined]);
});

test('an open that is refused, in the order of the other door: no host is asked', { skip, timeout: 300_000 }, async () => {
  const it = await both({ hosts: 3, files: (it) => {
    it.hosts[1]!.offer.images = ['charter-job-fetch'];
    return { ...EMPTY, 'hosts.json': hostsFile([recordOf(it, 0), recordOf(it, 1), recordOf(it, 2, { state: 'hidden' })]) };
  } });
  const mine = offerId(it);
  const bad: unknown[] = [
    undefined, {}, [], FETCH, { offerId: mine }, { offerId: 7, ...FETCH }, { offerId: null, ...FETCH }, { offerId: mine, ...FETCH, ...PYTHON }, { offerId: mine, urls: ['ftp://x'] }, { offerId: mine, urls: [] },
    { offerId: mine, python: { script: ' ' } }, { offerId: mine, rattle: { files: { 'BUILD.bazel': '' } } }, { offerId: mine, home: { sshKeys: ['x'] } }, '{"offerId":', '7', '"x"',
    // Before the offer is looked for.
    ...[7, '', REFERRAL.replace('E', 'e'), `0x${'0'.repeat(40)}`, DOOR.address, DOOR.address.toLowerCase(), FUND_ADDRESS, {}, REFERRAL.slice(2)].map((referral) => ({ offerId: 'x', ...FETCH, referral })),
    ...['x', '', mine.toUpperCase(), `${mine}x`, it.hosts[0]!.id, `${it.hosts[0]!.id}:`, `${mine}\n`, offerId(it, 2), `${hash('nobody')}:town`].map((offerId) => ({ offerId, ...FETCH })),
    { offerId: offerId(it, 1), ...PYTHON }, { offerId: offerId(it, 1), ...home(0) },
  ];
  await sameAnswers(it, bad.map((body): Sent => openOf(body)));
  await sameAnswers(it, [openOf(FETCH, { headers: { 'content-type': 'text/plain' } }), openOf(`{"a":"${'x'.repeat(170_000)}"}`), openOf({ offerId: mine, ...FETCH }, { headers: { origin: 'https://else.example' } })]);
  assert.equal(opens(it), 1);
});

test('ten opens an hour for an address, with those that are refused, and thirty for the door, without them', { skip, timeout: 600_000 }, async () => {
  const it = await both({ hosts: 3, files: () => EMPTY });
  const from = (n: number): Partial<Sent> => ({ headers: { 'x-forwarded-for': `203.0.113.${n}` } });
  const good = (k: number, n: number): Sent => openOf({ offerId: offerId(it, k), ...FETCH }, from(n));
  await sameAnswers(it, [...Array.from({ length: 9 }, () => openOf({}, from(1))), good(0, 1), good(0, 1), openOf(undefined, from(1)), openOf('{', from(1))]);
  assert.equal(opens(it), 1);
  // A host has no more than 20 places.
  await sameAnswers(it, [...Array.from({ length: 29 }, (_, n) => good(n % 3, 2 + (n % 5))), good(0, 9), openOf({ offerId: 'x', ...FETCH }, from(9))]);
  assert.equal(opens(it), 30);
});

test('a home goes to the host that has its disk', { skip, timeout: 600_000 }, async () => {
  // Of home 0 to 4: listed, hidden, dropped, one that nobody knows, and listed with no offer for a home.
  const it = await both({ hosts: 4, files: (it) => {
    it.hosts[3]!.offer.images = ['charter-job-fetch', 'charter-job-python'];
    const file = hostsFile([recordOf(it, 0), recordOf(it, 1, { state: 'hidden' }), recordOf(it, 2, { state: 'dropped' }), recordOf(it, 3)]) as { homes: Record<string, string> };
    file.homes = { [homeOf(0)]: it.hosts[0]!.id, [homeOf(1)]: it.hosts[1]!.id, [homeOf(2)]: it.hosts[2]!.id, [homeOf(3)]: hash('nobody'), [homeOf(4)]: it.hosts[3]!.id };
    return { ...EMPTY, 'hosts.json': file };
  } });
  await sameAnswers(it, [0, 1, 2, 3, 4, 5].map((n) => openOf({ offerId: offerId(it), ...home(n) })));
  assert.equal(opens(it), 4);
  // A job that is no home goes where it is told.
  await sameAnswers(it, [openOf({ offerId: offerId(it, 3), ...PYTHON }), openOf({ offerId: offerId(it, 3), ...home(0) })]);
});

test('an offer that costs more than the door lets a host ask is not opened, and one that is over neither', { skip, timeout: 300_000 }, async () => {
  const it = await both({ hosts: 3, files: (it) => {
    it.hosts[0]!.offer.tickPrice = 50_001n;
    it.hosts[1]!.offer.expiresAt = Date.now() - 1;
    it.hosts[2]!.offer.tickPrice = 50_000n;
    return EMPTY;
  } });
  await sameAnswers(it, [0, 1, 2].map((k) => openOf({ offerId: offerId(it, k), ...FETCH })));
  assert.equal(opens(it), 1);
});

test('the web address of a home that is blocked, or on a grant', { skip, timeout: 600_000 }, async () => {
  const grant = (n: number, more: object): string => JSON.stringify({
    grantId: idOf(n), state: 'active', name: 'n', image: 'charter-home', sshKeys: [keyOf(n)], homeId: homeOf(n), pitch: 'p', tokenHash: hash('t'), createdAt: Date.now(), updatedAt: Date.now(), paidHours: 0, renewedByGrantee: false, ...more,
  });
  const it = await both({ hosts: 3, files: (it) => {
    delete it.hosts[1]!.offer.home!.staticWeb;
    delete it.hosts[2]!.offer.home!.http;
    return {
      ...EMPTY, 'web-blocks.json': [{ homeId: homeOf(0), blocked: true, at: 1 }, { homeId: homeOf(1), blocked: false, at: 1 }, { homeId: homeOf(4), blocked: true, at: 1 }],
      'grants.jsonl': `${[grant(2, {}), grant(3, { renewedByGrantee: true }), grant(4, {})].join('\n')}\n`,
    };
  } });
  await sameAnswers(it, [0, 1, 2, 3, 4, 5].map((n) => openOf({ offerId: offerId(it), ...home(n) })));
  assert.deepEqual(jobsAsked(it).map(({ args }) => args.WEB), ['0', undefined, 'static', undefined, '0', undefined]);
  await sameAnswers(it, [1, 2].flatMap((k) => [0, 2].map((n) => openOf({ offerId: offerId(it, k), home: { sshKeys: [keyOf(n)], image: 'charter-hermes' } }))));
  assert.deepEqual(jobsAsked(it).slice(6).map(({ args }) => args.WEB), ['0', '0', undefined, undefined]);
});

/** What a host may answer to an open. */
const ANSWERS: unknown[] = [
  null, [], {}, 7, 'a text', { leaseId: null }, { leaseId: 'x', state: 'awaiting_first_tick' }, { leaseId: 'A'.repeat(32), state: 'awaiting_first_tick' }, { leaseId: `${'a'.repeat(32)}\n`, state: 'awaiting_first_tick' },
  { leaseId: '1'.repeat(32) }, { leaseId: '2'.repeat(32), state: 'closed', closedReason: 'boot_failed', error: 'no disk' }, { leaseId: '3'.repeat(32), state: 'closed', closedReason: 'home_in_use', error: '' },
  { leaseId: '4'.repeat(32), state: { a: [1, null] }, closedReason: 0, error: { b: 1.5 }, more: 'x' }, { leaseId: '5'.repeat(32), state: 'running', closedReason: 'boot_failed', referral: 'x' }, { leaseId: '6'.repeat(32), state: null, closedReason: [], error: false },
];

test('what a host may answer to an open: the lease of another one, none, or a word', { skip, timeout: 600_000 }, async () => {
  const it = await withLeases([{}, { k: 1 }], { hosts: 2 });
  const ask = openOf({ offerId: offerId(it), ...FETCH });
  for (const body of ANSWERS) it.hosts[0]!.next({ status: 200, body }, isOpen);
  await sameAnswers(it, ANSWERS.map(() => ask));
  // A lease that the door has already, at this host or another one, stays as it is.
  for (const n of [0, 1]) it.hosts[0]!.next({ status: 200, body: { leaseId: idOf(n), state: 'awaiting_first_tick' } }, isOpen);
  const raw = ['', '<html>', '{"leaseId":'].map((raw) => ({ status: 201, raw }));
  for (const answer of raw) it.hosts[0]!.next(answer, isOpen);
  await sameAnswers(it, [...raw, 0, 0].map(() => ask));
  assert.equal(ledgerOf(it).length, 2 + 6);
});

test('a host that refuses an open, or does not answer: 502 with its word, and it is asked once', { skip, timeout: 600_000 }, async () => {
  const it = await both({ files: () => EMPTY });
  const answers = [
    { status: 503, body: { error: 'busy' } }, { status: 500, body: { error: 'x'.repeat(70) } }, { status: 400, body: {} }, { status: 409, raw: 'no' }, { status: 402, body: { error: 'pay' } }, { status: 302, raw: '' }, 'leave', 'lost', 'slow', 'hang',
  ] as const;
  for (const answer of answers) it.hosts[0]!.next(answer, isOpen);
  await sameAnswers(it, answers.map(() => openOf({ offerId: offerId(it), ...FETCH })), [], { settleMs: 5000 });
  assert.deepEqual([opens(it), ledgerOf(it).length], [10, 1]);
});

test('the day has no money left: no open and no rent. While it has some a rent is offered, whatever its hour costs', { skip, timeout: 300_000 }, async () => {
  const spent = (micro: number): object => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro: String(micro) } });
  for (const [micro, wanted] of [[500_000, 0], [499_999, 1]] as const) {
    const it = await both({ files: () => ({ ...EMPTY, ...spent(micro) }) });
    await sameAnswers(it, [openOf({ offerId: offerId(it), ...FETCH }), openOf({ offerId: 'x', ...FETCH }), rentOf(FETCH)]);
    assert.equal(opens(it), wanted);
  }
});

test('a lease that cannot be written, and a key program that is away: 503, and no lease is told of', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const ask = async (): Promise<unknown[]> => {
    const res = await fetch(`${it.doors[0]!.url}/v1/leases`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offerId: offerId(it), ...FETCH, referral: RENTER.address }) });
    const body = await res.json() as { error?: string; leaseId?: string };
    return [res.status, body.error, body.leaseId !== undefined];
  };
  const inTheWay = join(it.doors[0]!.dataDir, `${LEDGER_FILE}.tmp-rt`);
  mkdirSync(join(inTheWay, 'x'), { recursive: true });
  // The host has a lease now that nobody knows. It ends by itself when its first hour is not paid.
  assert.deepEqual([await ask(), opens(it, 0), ledgerOf(it, 0).length], [[503, 'retry_later', false], 1, 0]);
  rmSync(inTheWay, { recursive: true });
  assert.deepEqual([await ask(), opens(it, 0), ledgerOf(it, 0).length], [[200, undefined, true], 2, 1]);
  await it.doors[0]!.keys!.stop();
  assert.deepEqual([await ask(), opens(it, 0), ledgerOf(it, 0).length], [[503, 'retry_later', false], 2, 1]);
});

test('what this door alone refuses: the id of a lease in a list, and a referral while nobody has said who the door is', { skip, timeout: 300_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => EMPTY });
  const mine = it.doors[0]!;
  const ask = async (path: string, body: object): Promise<unknown[]> => {
    const res = await fetch(`${mine.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [res.status, (await res.json() as { error?: string }).error];
  };
  const fetches = { offerId: offerId(it), ...FETCH };
  it.hosts[0]!.next({ status: 200, body: { leaseId: ['7'.repeat(32)], state: 'awaiting_first_tick' } }, isOpen);
  assert.deepEqual([await ask('/v1/leases', fetches), opens(it, 0), ledgerOf(it, 0)], [[502, 'bad_host_answer'], 1, []]);
  assert.deepEqual(await ask('/v1/leases', fetches), [200, undefined]);
  await mine.stop();
  await mine.keys!.stop();
  await mine.startAlone!();
  const named = { ...fetches, referral: REFERRAL };
  assert.deepEqual([await ask('/v1/leases', named), await ask('/v1/rent', named), opens(it, 0)], [[503, 'retry_later'], [503, 'retry_later'], 2]);
});
