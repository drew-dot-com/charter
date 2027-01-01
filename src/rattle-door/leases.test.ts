// A lease as anybody reads it who has its id, its output, and what a referrer earned, in the Rattle door (rattle/door/src/{host_api,statuses,paid_time,sleep_record,access}.rt and routes/leases.rt), against the TypeScript door in the same town.
// The hosts answer what an honest one says, and what none does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS_FILE, hostIdOf, type HostRecord } from '../door/hosts.js';
import type { DoorLease } from '../door/ledger.js';
import { PAYOUTS_FILE } from '../door/referral-payouts.js';
import { REFERRALS_FILE } from '../door/referrals.js';
import { offerToJson } from '../offer.js';
import { SLACK } from '../rattle-base/serve.js';
import type { SleepRecord } from '../door/sleep-record.js';
import { Asker } from './ask.js';
import { sameAnswers, type Sent } from './both.js';
import { inTime } from './in-time.js';
import { both, get, hostsFile, keysInstead, LEDGER_FILE, ledgerFile, offerOf, recordOf, skip } from './made.js';
import type { HostAnswer, Town } from './town.js';

const [HOUR, MIN] = [3_600_000, 60_000];
const idOf = (n: number): string => (n + 0xa0).toString(16).padStart(32, '7');
const pathOf = (n: number): string => `/v1/leases/${idOf(n)}`;

/** What the ledger has of a lease beside what `ledgerFile` gives it. */
type More = Partial<Omit<DoorLease, 'offer'>>;
interface Case { what: string; ticks?: number; more?: More; says?: HostAnswer; lease?: Record<string, unknown> }

/** The files with a lease of host `k` for each case, opened an hour and a half ago. */
function filesFor(it: Town, cases: Case[], k = 0, hosts?: HostRecord[]): Record<string, unknown> {
  const opened = Date.now() - 1.5 * HOUR;
  const file = JSON.parse(ledgerFile(cases.map(({ ticks = 2 }, n) => ({ id: idOf(n), offer: offerOf(it, k), createdAt: opened, ticks, payer: `0x${'12'.repeat(20)}` })))) as { leases: DoorLease[] } | DoorLease[];
  const leases = Array.isArray(file) ? file : file.leases;
  for (const [n, { more }] of cases.entries()) Object.assign(leases.find(({ leaseId }) => leaseId === idOf(n))!, more);
  // The TypeScript door makes the file of the codes for everybody to read, and the Rattle door makes none so (rattle/README.md).
  return { 'optin-codes.jsonl': '', [LEDGER_FILE]: file, [HOSTS_FILE]: hostsFile(hosts ?? it.hosts.map((_, i) => recordOf(it, i))) };
}

/** What an honest host says of a lease that runs. */
const running = (n: number, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: idOf(n), offerId: 'town', job: { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAA' }, maxIntervals: 0 }, state: 'running', createdAt: 1_790_000_000_000, bootedAt: 1_790_000_000_001, paidIntervals: 2,
  paidThrough: Date.now() + HOUR / 2, tickPrice: '10000', homeId: 'f'.repeat(64), restarts: 0, access: null, ...more,
});
const says = (it: Town, cases: Case[], k = 0): void => {
  for (const [n, { says, lease }] of cases.entries()) it.hosts[k]!.next(says ?? { status: 200, body: { lease: running(n, lease) } }, ({ path }) => path === pathOf(n));
};
/** Each case in a town of its own files, read twice: the second time from what the door keeps. */
async function eachCase(cases: Case[], settings?: Record<string, string>): Promise<Town> {
  const it = await both({ hosts: 1, settings, files: (t) => filesFor(t, cases) });
  says(it, cases);
  for (const [n, { what }] of cases.entries()) {
    await sameAnswers(it, [get(pathOf(n)), get(pathOf(n))]).catch((e: unknown) => { throw new Error(`${what}: ${(e as Error).message}`, { cause: e }); });
  }
  return it;
}
/** What the Rattle door shows of a lease. What it kept may be old by then, so its host says it again. */
const shown = async (it: Town, n: number, lease?: Record<string, unknown>): Promise<any> => {
  it.hosts[0]!.next({ status: 200, body: { lease: running(n, lease) } }, ({ path }) => path === pathOf(n));
  return (await fetch(`${it.doors[1]!.url}${pathOf(n)}`, { headers: { 'x-forwarded-for': '192.0.2.200' } })).json();
};

// ---- The paid time and the sleep

const soon = (): number => Date.now() + 5 * MIN;
const ago = (ms: number): number => Date.now() - ms;
const ASLEEP = { phase: 'asleep', hoursPerPaidHour: 12 };

test('the paid time is never shown earlier than what was paid for, whatever the host says', { skip, timeout: 300_000 }, async () => {
  const lies: [string, Record<string, unknown>][] = [
    // Those of floor-routes.test.ts and floor-slept.test.ts.
    ['the truth', {}], ['the paid time ends now', { paidThrough: Date.now() }], ['the paid time ended long ago', { paidThrough: 1 }], ['no paid time', { paidThrough: undefined }], ['a paid time that is no number', { paidThrough: 'soon' }],
    ['still waiting for its first tick', { state: 'awaiting_first_tick', paidThrough: undefined }], ['asleep, and out of time', { sleep: ASLEEP, paidThrough: 1 }], ['asleep, out of time now', { sleep: ASLEEP, paidThrough: Date.now() }],
    // And others.
    ['far ahead', { paidThrough: Date.now() + 400 * HOUR }], ['a fraction', { paidThrough: Date.now() + HOUR + 0.5 }], ['less than nothing', { paidThrough: -5 }], ['too large', { paidThrough: 2 ** 53 }], ['the largest', { paidThrough: 2 ** 53 - 1 }], ['null', { paidThrough: null }],
    ['a sleep that is null', { sleep: null }], ['a sleep of no kind', { sleep: {} }], ['a sleep that is text', { sleep: 5 }], ['awake between sleeps', { sleep: { phase: 'awake', hoursPerPaidHour: 3, sleepAt: 5 } }], ['a rate of its own', { sleep: { ...ASLEEP, hoursPerPaidHour: 1, wakeAt: soon(), more: [1] } }],
    ['no state', { state: undefined }], ['a state that is no text', { state: 5 }], ['an unknown state', { state: 'gone' }], ['another lease', { id: 'f'.repeat(32) }], ['done', { state: 'done', paidThrough: 1, sleep: ASLEEP }],
  ];
  const slept: [string, More][] = [
    ['never', {}],
    ['put to sleep, and nothing is known', { slept: true }],
    ['asleep since', { slept: true, sleeping: { slept: 0, since: ago(HOUR) } }],
    ['asleep until soon', { slept: true, sleeping: { slept: 600_000, since: ago(HOUR), wake: soon() } }],
    ['once, and its wake passed', { slept: true, sleeping: { slept: 0, since: ago(HOUR), wake: ago(10 * MIN) } }],
    ['on a schedule', { slept: true, sleeping: { slept: 5, since: ago(HOUR), wake: ago(30 * MIN), every: HOUR, awake: 10 * MIN } }],
    ['on a schedule that never sleeps', { slept: true, sleeping: { slept: 5, since: ago(HOUR), wake: ago(30 * MIN), every: HOUR, awake: HOUR } }],
    ['a call was lost just now', { slept: true, sleeping: { slept: 7, unsure: ago(1000) } }],
    ['a call was lost long ago', { slept: true, sleeping: { slept: 7, unsure: ago(3 * MIN) } }],
  ];
  const cases = slept.flatMap(([name, more]) => lies.map(([lie, lease]): Case => ({ what: `${name}, ${lie}`, more, lease })));
  const it = await eachCase(cases);
  const { lease, paidAtLeast } = await shown(it, 2, { paidThrough: 1 }) as { lease: { paidThrough: number; state: string }; paidAtLeast: number };
  assert.ok(lease.paidThrough === paidAtLeast && paidAtLeast > Date.now(), 'two hours were paid, one and a half have passed');
});

test('a lease that paid nothing is shown as its host says it, and what is too large is told apart', { skip, timeout: 200_000 }, async () => {
  const cases: Case[] = [
    { what: 'no tick', ticks: 0, lease: { state: 'awaiting_first_tick', paidThrough: 1, sleep: ASLEEP } }, { what: 'no tick, asleep', ticks: 0, more: { slept: true }, lease: { sleep: ASLEEP } },
    { what: 'over what a number holds whole', more: { ticksPaidToHost: 2_600_000_001 }, lease: {} }, { what: 'the longest sleep', more: { sleeping: { slept: 9_007_199_254_740_000 } }, lease: {} }, { what: 'over 64 bits', more: { ticksPaidToHost: 9_000_000_000_000_000 }, lease: {} },
  ];
  await eachCase(cases);
  // With the rule in charge, a time that it can't give is not shown.
  const settings = { CHARTER_CORE_FLOOR: 'on' };
  const it = await both({ hosts: 1, settings, files: (t) => filesFor(t, cases) });
  says(it, cases);
  // The other door writes down what charter-core said, so the files are not compared.
  const read = async (n: number): Promise<unknown[]> => Promise.all(it.doors.map(async ({ url }) => { const r = await fetch(url + pathOf(n)); return [r.status, ((await r.json()) as { error?: string }).error]; }));
  for (const [n, wanted] of [[0, [200, undefined]], [2, [200, undefined]], [4, [503, 'retry_later']]] as const) assert.deepEqual(await read(n), [wanted, wanted], cases[n]!.what);
});

test('a home whose host says that it sleeps is counted as asleep from then on, if it was put to sleep and the door is not sure', { skip, timeout: 200_000 }, async () => {
  const unsure: SleepRecord = { slept: 7, unsure: ago(3 * MIN) };
  const sleeps: Record<string, unknown>[] = [
    {}, { wakeAt: soon() }, { wakeAt: ago(5) }, { wakeAt: Date.now() + 30_000 }, { wakeAt: 'soon' }, { wakeAt: null }, { wakeAt: Date.now() + HOUR, everyMinutes: 60, awakeMinutes: 10 }, { wakeAt: Date.now() + HOUR, everyMinutes: 60 },
    { wakeAt: Date.now() + HOUR, everyMinutes: 0, awakeMinutes: 10 }, { wakeAt: Date.now() + HOUR, everyMinutes: 60.5, awakeMinutes: 10 }, { phase: 'waking' }, { phase: 5 },
  ];
  const cases = sleeps.map((more, i): Case => ({ what: `asleep ${i}`, more: { slept: true, sleeping: unsure }, lease: { sleep: { ...ASLEEP, ...more } } }));
  cases.push({ what: 'not running', more: { slept: true, sleeping: unsure }, lease: { state: 'booting', sleep: ASLEEP } }, { what: 'never put to sleep', lease: { sleep: ASLEEP } }, { what: 'no record', more: { slept: true }, lease: { sleep: ASLEEP } });
  await eachCase(cases);
});

// ---- What a host says of a lease

test('only a way in that checks out is repeated', { skip, timeout: 300_000 }, async () => {
  const onion = `${'a2'.repeat(28)}.anyone`;
  const ssh = (host: unknown, port: unknown = 22_000, user: unknown = 'tenant'): unknown => ({ ssh: { host, port, user, more: 1 } });
  const accesses: unknown[] = [
    ssh('host0.example'), ssh('HOST0.Example'), ssh('8.8.8.8'), ssh('host0.example', 0), ssh('host0.example', 65_535), ssh('host0.example', 65_536), ssh('host0.example', 1.5), ssh('host0.example', '22'), ssh('host0.example', 22, 'root'), ssh('host0.example', 22, undefined),
    ...['0.1.2.3', '10.0.0.1', '127.0.0.1', '100.64.0.1', '100.128.0.1', '169.254.1.1', '172.16.0.1', '172.32.0.1', '192.168.1.1', '192.0.0.5', '192.0.2.5', '192.0.1.5', '198.18.0.1', '198.20.0.1', '198.51.100.1', '203.0.113.9', '224.0.0.1', '255.255.255.255', '256.1.1.1', '1.2.3', '01.2.3.4', '1.2.3.4.5'].map((host) => ssh(host)),
    ...['localhost', 'a.localhost', 'a.local', 'one', '127.1', '0x7f.1', '0x7f.example.com', '-a.example', 'a-.example', 'a..example', 'a.example.', '.example', 'a b.example', 'a.example;id', 'é.example', '', `${'a'.repeat(63)}.example`, `${'a'.repeat(64)}.example`, `${'a.'.repeat(126)}a`, `${'a.'.repeat(127)}a`, 'x.anyone', 'x.ANYONE'].map((host) => ssh(host)),
    ssh(5), ssh(null), ssh(onion, 22), ssh(onion, 23), ssh(onion.toUpperCase(), 22), ssh('a.example\n'),
    { onion: { host: onion, port: 22, user: 'tenant' } }, { onion: { host: onion, port: 23, user: 'tenant' } }, { onion: { host: 'a.example', port: 22, user: 'tenant' } }, { onion: 5 }, { ssh: 5 }, { ssh: null, http: null },
    ...['https://h1.host0.example', 'https://H1.host0.example', 'http://h1.host0.example', 'https://h1.host0.example/', 'https://h1.host0.example:80', 'https://a@h1.host0.example', 'https://one', 'https://10.0.0.1', 'https://8.8.8.8', 'https://a.anyone', 'https://a.localhost', 5].map((url) => ({ http: { url, port: 80, static: true, more: 1 } })),
    { http: { url: 'https://h1.host0.example' } }, { http: { url: 'https://h1.host0.example', port: 0, static: 1 } }, { http: { url: 'https://h1.host0.example', port: 70_000, static: false } },
    { http: { url: 'https://h1.host0.example', port: 81 }, onion: { user: 'tenant', port: 22, host: onion }, ssh: { user: 'tenant', port: 22, host: 'host0.example' }, more: 1 },
    {}, [], [1], 'ssh', 5, true, false, null, undefined,
  ];
  const it = await eachCase(accesses.map((access, i): Case => ({ what: `access ${i}: ${JSON.stringify(access)}`, lease: { access } })));
  assert.deepEqual((await shown(it, 0, { access: accesses[0] }) as { lease: { access: unknown } }).lease.access, { ssh: { host: 'host0.example', port: 22_000, user: 'tenant' } });
});

test('an answer that is no lease, a refusal and no answer are told alike', { skip, timeout: 300_000 }, async () => {
  const said = (status: number, raw: string): HostAnswer => ({ status, raw });
  const whole = (n: number, change: (text: string) => string): string => change(JSON.stringify({ lease: running(n) }));
  const cases: Case[] = [
    ...['', 'null', '5', '"a"', '[]', '{}', '<p>', '{"lease":null}', '{"lease":{}}', '{"lease":5}', '{"lease":true}'].map((raw): Case => ({ what: `it says ${raw}`, says: said(200, raw) })),
    { what: 'created', says: said(201, whole(11, (it) => it)) }, { what: 'nothing', says: said(204, '') },
    ...[400, 401, 403, 404, 409, 429, 500, 502, 503].flatMap((status) => ['{"error":"not_running"}', '{"error":5}', '<p>', 'null'].map((raw): Case => ({ what: `${status} ${raw}`, says: said(status, raw) }))),
    { what: 'a long error', says: said(404, JSON.stringify({ error: 'x'.repeat(100) })) }, { what: 'a long error that is not in ASCII', says: said(409, JSON.stringify({ error: 'é\u{1f600}'.repeat(40) })) },
    { what: 'it closes the connection', says: 'leave' },
    { what: '1 MB of access', says: { status: 200, body: { lease: running(0, { access: { ssh: 'x'.repeat(1_000_000) } }) } } }, { what: 'nearly 128 KiB', lease: { more: 'x'.repeat(130_000) } },
  ];
  // The text of each has its own id in it, which no door looks at.
  await eachCase([
    ...cases,
    { what: 'a byte order mark', says: said(200, `\ufeff${whole(0, (it) => it)}`) },
    { what: 'the same name twice', says: said(200, whole(0, (it) => it.replace('"access":null', '"access":{"ssh":{"host":"10.0.0.1"}},"state":"done","access":null,"access":{"ssh":{"host":"10.0.0.1","port":22,"user":"tenant"}},"state":"running"'))) },
    { what: 'more members than one would think, some of them odd', lease: { more: { 'a"b': [1.5, -0.25, 1e21, 'é\u2028'], 'é': null }, landing: { chain: 'base', tx: '0x1', shared: false }, outputParts: 'many' } },
  ]);
});

test('what a lease comes to is told of its host once, and a home that runs with a way in proves that its homes work', { skip, timeout: 200_000 }, async () => {
  const cases: Case[] = [
    { what: 'done', lease: { state: 'done', outputParts: 1 } }, { what: 'closed at its end', lease: { state: 'closed', closedReason: 'max_intervals' } }, { what: 'closed since nobody paid', lease: { state: 'closed', closedReason: 'unpaid' } },
    { what: 'done and never paid', ticks: 0, lease: { state: 'done' } }, { what: 'it did not boot', ticks: 0, lease: { state: 'closed', closedReason: 'boot_failed' } }, { what: 'it did not boot, but was paid', lease: { state: 'closed', closedReason: 'boot_failed' } },
    { what: 'known already', more: { outcome: 'finished' }, lease: { state: 'closed', closedReason: 'boot_failed' } },
    { what: 'a job with a way in', lease: { access: { ssh: 1 } } }, { what: 'a home without', more: { homeId: 'f'.repeat(64) } }, { what: 'a home with one that is empty text', more: { homeId: 'f'.repeat(64) }, lease: { access: '' } },
    { what: 'a home that was not paid', ticks: 0, more: { homeId: 'f'.repeat(64) }, lease: { access: {} } }, { what: 'a home with one', more: { homeId: 'f'.repeat(64) }, lease: { access: {} } },
  ];
  const it = await eachCase(cases);
  const { hosts } = JSON.parse(readFileSync(join(it.doors[1]!.dataDir, HOSTS_FILE), 'utf8')) as { hosts: HostRecord[] };
  assert.deepEqual([hosts[0]!.leases.finished, hosts[0]!.leases.hostFailed, hosts[0]!.homeTested], [2, 2, true]);
  // The newest leases say what the door knows of them.
  await sameAnswers(it, [get('/v1/recent')]);
});

test('each call to the API of a host is the one that the door in TypeScript sends, and its answer is read as there', { skip, timeout: 200_000 }, async (t) => {
  const it = await both({ hosts: 1, files: (t) => filesFor(t, [{ what: 'one' }]) });
  const [host, rattle] = [it.hosts[0]!, it.doors[1]!];
  const asker = new Asker(120_000, [], rattle.way);
  t.after(() => asker.stop());
  assert.equal(await asker.ask('k', [rattle.dataDir, rattle.keys!.socket, 50_000]), null);
  // It may ask the key program once it has booked what was left.
  assert.equal(await asker.ask('K', ['book']), 0);
  const offer = JSON.parse(offerToJson(host.offer)) as unknown;
  const id = idOf(0);
  /** What is asked, and what the host then gets and says. */
  const call = async (question: unknown[], answer: HostAnswer): Promise<{ sent: unknown; got: unknown }> => {
    const before = host.calls.length;
    host.next(answer, ({ path }) => path.startsWith('/v1/leases'));
    const got = await asker.ask('H', [question[0], offer, ...question.slice(1)]);
    const [sent, ...more] = host.calls.slice(before);
    assert.equal(more.length, 0, 'nothing is sent twice');
    host.dropped();
    return { sent: sent && [sent.method, sent.path, sent.body, sent.headers['content-type']], got };
  };
  const json = 'application/json';
  const lease = { id, state: 'running', a: 1 };
  const yes = (body: unknown): HostAnswer => ({ status: 200, body });
  const job = { image: 'charter-job-fetch', args: { URLS: 'https://a.example/\u00e9"' }, maxIntervals: 0 };
  assert.deepEqual(await call(['open', job], yes({ leaseId: id })), { sent: ['POST', '/v1/leases', JSON.stringify({ job }), json], got: { leaseId: id } });
  assert.deepEqual(await call(['status', id], yes({ lease })), { sent: ['GET', pathOf(0), '', undefined], got: lease });
  assert.deepEqual(await call(['output', id, 3], yes({ part: 3, parts: 4, data: 'YQ==' })), { sent: ['GET', `${pathOf(0)}/output/3`, '', undefined], got: { part: 3, parts: 4, data: 'YQ==' } });
  assert.deepEqual(await call(['output', id, 171], yes({})), { sent: undefined, got: { bad: 'BadAnswer' } });
  for (const web of [true, false, 'static']) assert.deepEqual(await call(['web', id, web], yes({ lease })), { sent: ['POST', `${pathOf(0)}/web`, JSON.stringify({ web }), json], got: null });
  const ask = { wakeAt: 1_900_000_000_000, everyMinutes: 60, awakeMinutes: 5, allowShort: true };
  assert.deepEqual(await call(['sleep', id, ask], yes({ lease })), { sent: ['POST', `${pathOf(0)}/sleep`, JSON.stringify(ask), json], got: lease });
  assert.deepEqual(await call(['wake', id], yes({ lease })), { sent: ['POST', `${pathOf(0)}/wake`, '{}', json], got: lease });
  // A read that may not be is not sent.
  assert.deepEqual(await call(['forbidden', id], yes({ lease })), { sent: undefined, got: { bad: 'Budget' } });
  // The answer to a sleep or a wake has to be that lease, with a state.
  for (const bad of [{ ...lease, id: idOf(1) }, { ...lease, state: 5 }, { id }, null, 5]) for (const which of [['sleep', id, {}], ['wake', id]]) assert.deepEqual((await call(which, yes({ lease: bad }))).got, { bad: 'BadAnswer' }, JSON.stringify(bad));
  for (const [answer, bad] of [
    [{ status: 409, body: { error: 'not_enough_paid', ticksNeeded: 3 } }, '409 not_enough_paid 3'], [{ status: 404, raw: '' }, '404 unknown'], [{ status: 500, body: { error: 'x'.repeat(80) } }, `500 ${'x'.repeat(64)}`], ['leave', 'Unreachable'], ['lost', 'Unreachable'],
    [{ status: 302, body: {} }, 'Unreachable'], [{ status: 200, raw: ' '.repeat(131_073) }, 'Unreachable'],
  ] as [HostAnswer, string][]) assert.deepEqual((await call(['wake', id], answer)).got, { bad }, bad);
  // A host that is no host any more.
  assert.deepEqual(await asker.ask('H', ['wake', { ...(offer as object), url: 'https://10.0.0.1' }, id]), { bad: 'Unreachable' });
  // And a silent one, for as long as the other door waits.
  assert.deepEqual((await call(['wake', id], 'hang')).got, { bad: 'Timeout' });
});

test('where a lease is answered otherwise than by the door in TypeScript', { skip, timeout: 200_000 }, async () => {
  const text = (n: number, member: string): HostAnswer => ({ status: 200, raw: JSON.stringify({ lease: running(n) }).replace('"access":null', `"access":null,${member}`) });
  /** What each door says to the first read: the status, with the error or with what `of` takes from the lease. */
  const cases: (Case & { of?: (body: any, raw: string) => unknown; wanted: [unknown, unknown] })[] = [
    { what: 'a lease that is text', ticks: 0, says: { status: 200, body: { lease: 'ab' } }, of: ({ lease }) => lease, wanted: [[200, { 0: 'a', 1: 'b' }], [200, {}]] },
    { what: 'a lease that is a list', ticks: 0, says: { status: 200, body: { lease: ['a'] } }, of: ({ lease }) => lease, wanted: [[200, { 0: 'a' }], [200, {}]] },
    { what: 'more values than it may have', lease: { more: Array.from({ length: 5000 }, () => 1) }, of: ({ lease }) => lease.more.length, wanted: [[200, 5000], [502, 'host_unreachable']] },
    { what: 'a number in another form', says: text(3, '"more":1e3'), of: (_, raw) => /"more":([^,}]*)/.exec(raw)![1], wanted: [[200, '1000'], [200, '1e3']] },
    { what: 'half of a pair', says: text(4, '"more":"\\ud83d"'), of: ({ lease }) => lease.more, wanted: [[200, '\ud83d'], [200, '\ufffd']] },
    { what: 'an error cut within a pair', says: { status: 404, body: { error: `a${'\u{1f600}'.repeat(40)}` } }, wanted: [[404, `a${'\u{1f600}'.repeat(31)}\ud83d`], [404, `a${'\u{1f600}'.repeat(31)}`]] },
    {
      what: 'a refusal that has only a reason of the payment', wanted: [[502, 'too_little'], [502, 'unknown']],
      says: { status: 402, raw: '{}', headers: { 'payment-response': Buffer.from('{"success":false,"errorReason":"too_little"}').toString('base64') } },
    },
    { what: 'a host that hangs', says: 'hang', wanted: [[502, 'host_timeout'], [502, 'host_timeout']] },
  ];
  const it = await both({ hosts: 1, files: (t) => {
    const { 'optin-codes.jsonl': _codes, ...files } = filesFor(t, [...cases, { what: 'from before hosts had an address' }]);
    const old = (files[LEDGER_FILE] as DoorLease[]).find(({ leaseId }) => leaseId === idOf(cases.length))!;
    const { hostId: _hostId, url: _url, payTo: _payTo, ...rest } = old.offer!;
    old.offer = { ...rest, hostPubkey: 'a'.repeat(64), ilpBase: 'g.toon.x', sealKey: 'b'.repeat(64) } as unknown as DoorLease['offer'];
    return files;
  } });
  says(it, cases);
  await Promise.all(cases.map(async ({ what, of, wanted }, n) => {
    const got = await Promise.all(it.doors.map(async ({ url }) => {
      const res = await fetch(url + pathOf(n));
      const raw = await res.text();
      const body = JSON.parse(raw);
      return [res.status, res.status === 200 && of ? of(body, raw) : body.error];
    }));
    assert.deepEqual(got, wanted, what);
  }));
  // Each made the file of the codes.
  assert.deepEqual(it.doors.map(({ dataDir }) => (statSync(join(dataDir, 'optin-codes.jsonl')).mode & 0o777).toString(8)), ['644', '600']);
  // Such a lease has no host to ask, and its read is counted all the same.
  const old = await Promise.all(it.doors.map(async ({ url }) => { const res = await fetch(url + pathOf(cases.length)); return [res.status, await res.json()]; }));
  assert.deepEqual(old, [[502, { error: 'host_unreachable' }], [502, { error: 'host_unreachable' }]]);

  // With no key program neither door can ask a host. Here that costs the lease no read.
  const reads = (): (number | undefined)[] => it.doors.map(({ dataDir }) => (JSON.parse(readFileSync(join(dataDir, LEDGER_FILE), 'utf8')) as DoorLease[]).find(({ leaseId }) => leaseId === idOf(5))!.hostReads);
  assert.deepEqual(reads(), [1, 1]);
  await it.doors[1]!.keys!.stop();
  const res = await fetch(it.doors[1]!.url + pathOf(5));
  assert.deepEqual([res.status, await res.json()], [502, { error: 'host_unreachable' }]);
  assert.deepEqual(reads(), [1, 1]);
});

test('an answer with too much in it is as good as none, and the next one counts', { skip, timeout: 120_000 }, async () => {
  let deep: unknown = 1;
  for (let i = 0; i < 70; i++) deep = [deep];
  const cases: Case[] = [{ what: 'many values', lease: { more: Array.from({ length: 5000 }, () => 1) } }, { what: 'many levels', lease: { more: deep } }];
  const it = await both({ hosts: 1, doors: ['rattle'], files: (t) => filesFor(t, cases) });
  says(it, cases);
  const read = async (n: number): Promise<unknown[]> => { const res = await fetch(it.doors[0]!.url + pathOf(n)); return [res.status, ((await res.json()) as { error?: string }).error]; };
  assert.deepEqual([await read(0), await read(1)], [[502, 'host_unreachable'], [502, 'host_unreachable']]);
  says(it, [{ what: 'as usual' }, { what: 'as usual' }]);
  assert.deepEqual([await read(0), await read(1)], [[200, undefined], [200, undefined]]);
});

// ---- Who may read, and how often

test('of the answers of hosts so much is kept, and the one that nobody has read for longest goes first', { skip }, async (t) => {
  const it = new Asker();
  t.after(() => it.stop());
  const lease = (n: number): unknown => ({ n, more: 'x'.repeat(100) });
  const size = JSON.stringify(lease(1)).length + 256;
  const kept = async (...steps: unknown[][]): Promise<unknown> => it.ask('B', ['kept', size * 3, steps]);
  const keep = (n: number): unknown[] => ['keep', `l${n}`, lease(n)];
  const read = (n: number): unknown[] => ['read', `l${n}`];
  // Three have room. The first is read again, so the second goes for the fourth.
  assert.deepEqual(await kept(keep(1), keep(2), keep(3), read(1), keep(4), read(1), read(2), read(3), read(4)), [null, null, null, lease(1), null, lease(1), null, lease(3), lease(4)]);
  // One that is kept anew takes no more room than once.
  assert.deepEqual(await kept(keep(1), keep(2), keep(2), keep(2), keep(3), read(1), read(2), read(3)), [null, null, null, null, null, lease(1), lease(2), lease(3)]);
});

test('the code of a lease is asked for once, and again after the key program has another key', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'over', lease: { state: 'done' } }];
  const it = await both({ hosts: 1, doors: ['rattle'], files: (t) => filesFor(t, cases) });
  says(it, cases);
  const door = it.doors[0]!;
  let [payer, isSilent] = ['', false];
  const asked = await keysInstead(door, ({ who, books }) => {
    payer = who.payer;
    return {
      '/v1/who': () => ({ ...who, payer }), '/v1/books': () => books, '/v1/sign': () => ({ headers: { 'x-a': 'b' } }),
      '/v1/optin': ({ id }: { id: string }) => (isSilent ? undefined : { code: `code-${payer.slice(-4)}-${id}` }),
    };
  });
  const read = async (): Promise<{ code: unknown; ms: number }> => {
    const from = performance.now();
    const res = await fetch(door.url + pathOf(0));
    const { social } = (await res.json()) as { social?: { optinCode: string } };
    assert.equal(res.status, 200);
    return { code: social?.optinCode, ms: performance.now() - from };
  };
  const wanted = `code-${payer.slice(-4)}-${idOf(0)}`;
  assert.equal((await read()).code, wanted);
  // It says nothing more to that question, and the lease comes from memory.
  isSilent = true;
  for (let i = 0; i < 3; i++) {
    const { code, ms } = await read();
    // The key program would have 10 seconds.
    assert.deepEqual([code, ms < SLACK], [wanted, true], `${ms} ms`);
  }
  assert.equal(asked['/v1/optin'], 1);
  isSilent = false;
  payer = `0x${'5'.repeat(40)}`;
  const before = asked['/v1/who'] ?? 0;
  // Once it asks for the second time, it has taken in what it was told at the first. Then no read gives the old code.
  await inTime(() => assert.ok((asked['/v1/who'] ?? 0) >= before + 2), 40_000);
  assert.equal((await read()).code, `code-5555-${idOf(0)}`);
});

test('an id that no lease has is not found, in any form of the path', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'one' }];
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  says(it, cases);
  await sameAnswers(it, [
    get('/v1/leases'), get('/v1/leases/'), get('/v1/leases/a'), get(`/v1/leases/${'0'.repeat(32)}`), get(pathOf(0).toUpperCase().replace('/V1/LEASES', '/V1/Leases')), get(`${pathOf(0)}/`), get(`${pathOf(0)}?a=1`), { method: 'HEAD', path: pathOf(0) }, get(`${pathOf(0)}/nothing`), get('/v1/leases/%zz'),
    get(`/v1/leases/${encodeURIComponent('é')}`), { method: 'DELETE', path: pathOf(0) }, { method: 'OPTIONS', path: pathOf(0) }, get(`${pathOf(0)}/output`), get(`/v1/leases/${'0'.repeat(32)}/output/0`),
  ]);
});

test('a status counts for 5 seconds, two who ask at once cause one call, and one that is over is never asked for again', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'runs' }, { what: 'over', lease: { state: 'done' } }];
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  says(it, cases);
  const read = (n: number): Promise<unknown[]> => Promise.all(it.doors.flatMap(({ url }) => Array.from({ length: 8 }, async () => (await fetch(`${url}${pathOf(n)}`)).status)));
  const calls = (n: number): number[] => it.doors.map((_, door) => it.hosts[0]!.calls.filter((call) => call.door === door && call.path === pathOf(n)).length);
  assert.deepEqual(new Set([...(await read(0)), ...(await read(1))]), new Set([200]));
  assert.deepEqual([calls(0), calls(1)], [[1, 1], [1, 1]]);
  await sleep(5_200);
  says(it, cases);
  await read(0);
  await read(1);
  assert.deepEqual([calls(0), calls(1)], [[2, 2], [1, 1]]);
});

test('a lease has its free reads, and then the last answer is shown again, however old', { skip, timeout: 120_000 }, async () => {
  const last = { hostReads: 0 };
  const cases: Case[] = [
    // 40, 8 for each hour paid, and one for each minute paid.
    { what: 'one left, no tick', ticks: 0, more: { ...last, hostReads: 39 }, lease: { state: 'awaiting_first_tick' } }, { what: 'none left, no tick', ticks: 0, more: { hostReads: 40 } },
    { what: 'one left', more: { hostReads: 40 + 16 + 120 - 1 } }, { what: 'none left', more: { hostReads: 40 + 16 + 120 } },
    { what: 'a sleeping home, one left', more: { hostReads: 40 + 16 + 120 - 1, slept: true }, lease: { sleep: ASLEEP } },
  ];
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  for (let i = 0; i < 3; i++) says(it, cases);
  const all = cases.map((_, n) => get(pathOf(n)));
  await sameAnswers(it, all);
  await sleep(5_200);
  // The sleeping one is asked each time.
  await sameAnswers(it, [...all, ...all]);
  const asked = it.hosts[0]!.calls.filter(({ door, path }) => door === 1 && path === pathOf(4)).length;
  assert.equal(asked, 3);
});

test('when the door has spent what it may of its own in a day, a lease that nobody has read is not read', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'one' }, { what: 'two' }];
  const spent = (micro: string): Record<string, unknown> => ({ [`${LEDGER_FILE}.unpaid`]: { day: new Date().toISOString().slice(0, 10), micro } });
  for (const micro of ['499999', '500000']) {
    const it = await both({ hosts: 1, files: (t) => ({ ...filesFor(t, cases), ...spent(micro) }) });
    says(it, cases);
    await sameAnswers(it, [get(pathOf(0)), get(`${pathOf(0)}/output/0`)]);
  }
});

test('one address reads 120 times a minute, whatever it reads under /v1/leases', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'one' }];
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  says(it, cases);
  const from = { 'x-forwarded-for': '198.51.100.9' };
  const four = [get('/v1/leases', from), get(`/v1/leases/${'0'.repeat(32)}`, from), get(`${pathOf(0)}/nothing`, from), get(`/v1/referrals/0x${'1'.repeat(40)}`, from)];
  // Each has its line in the request log before the next one is asked. The Rattle door answers first and writes then, so two that follow at once can change places there.
  const lines = (dataDir: string): number => { const file = join(dataDir, 'requests.jsonl'); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').length : 1; };
  await Promise.all(it.doors.map(async ({ url, dataDir }) => {
    for (let n = 0; n < 4 * 29; n++) {
      const before = lines(dataDir);
      await fetch(url + four[n % 4]!.path, { headers: from });
      for (const end = Date.now() + 10_000; lines(dataDir) === before; await sleep(1)) assert.ok(Date.now() < end, 'no line in the log');
    }
  }));
  await sameAnswers(it, [
    ...four, ...four, get(pathOf(0), from), get(`${pathOf(0)}/output/0`, from), get(`${pathOf(0)}/output/x`, from), get('/v1/leases/%zz', from),
    // None of these counts there.
    { method: 'HEAD', path: pathOf(0), headers: from }, { method: 'POST', path: `${pathOf(0)}/nothing`, headers: from, body: {} }, get('/v1/hosts', from), get(pathOf(0)),
  ]);
});

// ---- Who pays, and the output

test('a lease says who pays it beside its renter', { skip, timeout: 120_000 }, async () => {
  const home = (n: number): string => (n + 1).toString(16).repeat(64);
  const grant = (n: number, state: string, more: Record<string, unknown> = {}): string => JSON.stringify({
    grantId: `g${n}`.padEnd(32, '0'), state, name: 'a', image: 'charter-home', sshKeys: [], homeId: home(n), tokenHash: 'a'.repeat(64), createdAt: Date.now() - HOUR, paidHours: 0, renewedByGrantee: false, updatedAt: Date.now() - HOUR, ...more,
  });
  const allowance = (n: number, state: string, createdAt = Date.now() - HOUR): string => JSON.stringify({
    allowanceId: `a${n}${state}`.padEnd(32, '0').slice(0, 32), state, homeId: home(n), sshKeys: [], image: 'charter-home', tickMicro: '15000', tokenHash: 'a'.repeat(64), createdAt, updatedAt: createdAt, hoursPaid: 0,
  });
  const states = ['active', 'approved_waiting', 'queued'];
  const others = ['approved', 'active', 'short', 'waiting', 'stopping'];
  const cases: Case[] = [...states, ...others].map((what, n) => ({ what, more: { homeId: home(n) } }));
  cases.push({ what: 'by its id', more: {} }, { what: 'waiting for long', more: { homeId: home(9) } });
  const it = await both({ hosts: 1, files: (t) => ({
    ...filesFor(t, cases),
    'grants.jsonl': `${[...states.map((state, n) => grant(n, state)), grant(10, 'active', { leaseId: idOf(8) })].join('\n')}\n`,
    'allowances.jsonl': `${[...others.map((state, i) => allowance(states.length + i, state)), allowance(9, 'approved', Date.now() - 9 * 24 * HOUR), allowance(9, 'waiting', Date.now() - 8 * 24 * HOUR)].join('\n')}\n`,
  }) });
  says(it, cases);
  await sameAnswers(it, cases.map((_, n) => get(pathOf(n))));
  assert.deepEqual([(await shown(it, 0)).paidBy, (await shown(it, 8)).paidBy], ['grant', 'grant']);
  assert.equal((await shown(it, 3)).paidBy, 'allowance');
});

test('a part of an output is read once, and kept', { skip, timeout: 200_000 }, async () => {
  const data = (text: string): string => Buffer.from(text).toString('base64');
  const part = (n: number, parts: number, more: Record<string, unknown> = {}): Record<string, unknown> => ({ part: n, parts, data: data(`part ${n}`), ...more });
  const answers: [unknown, (Record<string, unknown> | HostAnswer)?][] = [
    [1, part(0, 1)], [1, part(0, 1, { more: 1, part: 0 })], [2, part(0, 1)], [1, part(1, 2)], [1, { ...part(0, 1), data: 'a' }], [1, { ...part(0, 1), data: 5 }], [1, { ...part(0, 1), data: '' }], [1, part(0, 1, { data: Buffer.alloc(48 * 1024, 7).toString('base64') })],
    [1, part(0, 1, { data: Buffer.alloc(48 * 1024 + 1, 7).toString('base64') })], [1, { status: 200, raw: 'null' }], [1, { status: 200, raw: '<p>' }], [1, { status: 404, body: { error: 'not_found' } }], [1, { status: 409, body: { error: 'not_done' } }], [1, { status: 500, body: { error: 'broken' } }], [1, 'leave'],
    [undefined], [0], [172], [1.5], ['1'], [null], [171, part(0, 171)],
  ];
  const cases = answers.map(([outputParts], i): Case => ({ what: `output ${i}`, lease: { state: 'done', outputParts } }));
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  says(it, cases);
  for (const [n, [, answer]] of answers.entries()) {
    if (answer !== undefined) it.hosts[0]!.next(typeof answer === 'string' || 'status' in answer ? (answer as HostAnswer) : { status: 200, body: answer }, ({ path }) => path === `${pathOf(n)}/output/0`);
    // After a bad answer the next one is the host's own: it knows no such lease.
    await sameAnswers(it, [get(`${pathOf(n)}/output/0`), get(`${pathOf(n)}/output/0`)]).catch((e: unknown) => { throw new Error(`output ${n}: ${(e as Error).message}`, { cause: e }); });
  }
  await sameAnswers(it, ['1', '00', '000', '-1', 'x', '0x0', '1e0', '170', '171', '99999999999999999999', '%30', ''].map((at) => get(`${pathOf(0)}/output/${at}`)));
  assert.ok(existsSync(join(it.doors[1]!.dataDir, 'output', idOf(0), '0.json')));
});

test('a part that is on the disk needs no host, and one that is damaged is read again', { skip, timeout: 120_000 }, async () => {
  const cases: Case[] = [{ what: 'one', lease: { state: 'done', outputParts: 2 } }];
  const it = await both({ hosts: 1, files: (t) => filesFor(t, cases) });
  says(it, cases);
  for (const { dataDir } of it.doors) {
    mkdirSync(join(dataDir, 'output', idOf(0)), { recursive: true });
    writeFileSync(join(dataDir, 'output', idOf(0), '1.json'), JSON.stringify({ part: 1, parts: 2, data: 'YQ==' }), { mode: 0o600 });
    writeFileSync(join(dataDir, 'output', idOf(0), '0.json'), '{"part":0', { mode: 0o600 });
  }
  await sameAnswers(it, [get(`${pathOf(0)}/output/1`)]);
  assert.equal(it.hosts[0]!.calls.length, 0);
  it.hosts[0]!.next({ status: 200, body: { part: 0, parts: 2, data: 'Yg==' } }, ({ path }) => path.endsWith('/output/0'));
  await sameAnswers(it, [get(`${pathOf(0)}/output/0`), get(`${pathOf(0)}/output/0`)]);
});

test('a referrer sees what it earned and was sent', { skip, timeout: 120_000 }, async () => {
  const at = (n: number): string => `0x${n.toString(16).repeat(40)}`;
  const mixed = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  const tx = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
  const payout = (to: string, n: number): string => [{ kind: 'intent', id: tx(n), to, amount: String(1000 + n), at: 1_790_000_000_000 + n }, { kind: 'sent', id: tx(n), tx: tx(n + 500), at: 1_790_000_000_000 + n }].map((line) => JSON.stringify(line)).join('\n');
  const it = await both({ hosts: 1, files: (t) => ({
    ...filesFor(t, []),
    [REFERRALS_FILE]: { referrers: {
      [at(1)]: { earned: '5000', paid: '1000', hours: 7 }, [at(2)]: { earned: '18446744073709551615', paid: '0', hours: 1, held: 'why' }, [at(3)]: { earned: '5', paid: '9', hours: 1 }, [mixed.toLowerCase()]: { earned: '1', paid: '1', hours: 1 },
    }, homes: {} },
    [PAYOUTS_FILE]: `${Array.from({ length: 60 }, (_, n) => payout(at(1), n)).join('\n')}\n`,
  }) });
  await sameAnswers(it, [
    ...[at(1), at(2), at(3), at(4), mixed, mixed.toLowerCase(), mixed.toUpperCase().replace('0X', '0x'), mixed.replace('a', 'A'), at(0), '0x1', 'a', `${at(1)}/`, `${at(1)}/a`, '%zz', at(1).replace('0x', '0X'), at(10).toUpperCase().replace('0X', '0x')].map((address) => get(`/v1/referrals/${address}`)),
    { method: 'HEAD', path: `/v1/referrals/${at(1)}` }, { method: 'POST', path: `/v1/referrals/${at(1)}`, body: {} },
  ]);
});

// ---- With all that may wait waiting

test('beside 32 who pay and 64 who read, all of whom wait for a name or for the key program, what waits for nobody is as fast as at an idle door', { skip, timeout: 180_000 }, async (t) => {
  // 20 wait for the names of hosts, as many as may (seats.rt), and the others for the key program.
  const [FREE, SILENT] = [64, 20];
  const made = (it: Town): Record<string, unknown> => {
    // Of the leases 20 are of hosts whose names nobody answers for, 8 of each at the most, and the others are of one whose answer is as large as may be.
    const files = filesFor(it, Array.from({ length: FREE }, (_, n) => ({ what: String(n) })));
    const leases = files[LEDGER_FILE] as DoorLease[];
    const silent = Array.from({ length: Math.ceil(SILENT / 8) }, (_, k) => `https://silent${k}.example`).map((url) => ({ ...recordOf(it, 0), hostId: hostIdOf(url), url }));
    for (const [n, { hostId, url }] of silent.flatMap((host) => Array.from({ length: 8 }, () => host)).slice(0, SILENT).entries()) {
      const lease = leases.find(({ leaseId }) => leaseId === idOf(n))!;
      Object.assign(lease, { offerId: `${hostId}:town`, offer: { ...lease.offer, hostId, url } });
    }
    return { ...files, [HOSTS_FILE]: hostsFile([recordOf(it, 0), ...silent]) };
  };
  const [it, idle] = await Promise.all([both({ hosts: 1, doors: ['rattle'], files: made }), both({ hosts: 1, doors: ['rattle'], files: made })]);
  const [door, other] = [it.doors[0]!, idle.doors[0]!];
  // The key program signs, and is silent when it is asked for a code: so a read holds its host's answer while it waits.
  await door.keys!.stop();
  rmSync(door.keys!.socket, { force: true });
  const keys = createServer((req, res) => {
    if (req.url === '/v1/sign') req.resume().on('end', () => res.setHeader('content-type', 'application/json').end('{"headers":{"x-a":"b"}}'));
  }).listen(door.keys!.socket);
  t.after(() => { keys.closeAllConnections(); keys.close(); });
  await once(keys, 'listening');
  // Many small values take the most memory.
  const large = { ...running(0), state: 'running', more: Array.from({ length: 4000 }, (_, i) => 'x'.repeat(28 + (i % 2))) };
  for (let i = 0; i < FREE; i++) it.hosts[0]!.next({ status: 200, body: { lease: large } });

  const paths = ['/', '/robots.txt', '/v1/door', '/v1/recent', '/v1/hosts', '/moltbook', `/v1/referrals/0x${'1'.repeat(40)}`];
  let asked = 0;
  /** What each path took at the two doors, asked in turn: the middle and the slowest but one of so many, in ms. */
  const times = async (rounds: number): Promise<Map<string, { here: number[]; there: number[] }>> => {
    const all = new Map(paths.map((path) => [path, { here: [] as number[], there: [] as number[] }]));
    for (let i = 0; i < rounds; i++) {
      for (const path of paths) {
        for (const [where, { url }] of [['here', door], ['there', other]] as const) {
          const from = performance.now();
          const res = await fetch(url + path, { redirect: 'manual', headers: { 'x-forwarded-for': `198.51.${100 + (asked >> 8)}.${asked & 255}` } });
          await res.arrayBuffer();
          assert.ok([200, 302].includes(res.status), `${path}: ${res.status}`);
          all.get(path)![where].push(performance.now() - from);
          asked++;
        }
      }
    }
    for (const { here, there } of all.values()) for (const some of [here, there]) some.sort((a, b) => a - b);
    return all;
  };
  await times(20);
  const kB = (what: string): number => Number(new RegExp(`^${what}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]);
  const before = kB('RssAnon');

  // All but the last byte of a body that is as large as may be.
  const { port, hostname } = new URL(door.url);
  const bodies = await Promise.all(Array.from({ length: 32 }, async () => {
    const socket = connect(Number(port), hostname);
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(`POST /v1/rent HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 163840\r\n\r\n{"a":"${'x'.repeat(163_840 - 8)}"`);
    return socket;
  }));
  let ended = 0;
  const reads: Array<Promise<[number, any]>> = [];
  const read = (n: number): void => { reads[n] = fetch(door.url + pathOf(n), { headers: { 'x-forwarded-for': `192.0.2.${n}` } }).then(async (res) => { ended++; return [res.status, await res.json()] as [number, any]; }); };
  // One after the other has its host's answer, since no more than 8 may wait for one host.
  for (let n = SILENT; n < FREE; n++) {
    read(n);
    for (const until = Date.now() + 5_000; it.hosts[0]!.calls.length <= n - SILENT && Date.now() < until; await sleep(5));
  }
  await sleep(100);
  for (let n = 0; n < SILENT; n++) read(n);
  await sleep(300);
  // Each place is taken.
  for (const [method, path] of [['GET', '/v1/offers'], ['POST', '/v1/rent']] as const) {
    await inTime(async () => {
      const res = await fetch(door.url + path, { method });
      assert.deepEqual([path, res.status, await res.json()], [path, 503, { error: 'capacity' }]);
    });
  }
  const all = await times(40);
  const held = kB('VmHWM');
  assert.equal(ended, 0, 'they all wait still');
  assert.ok(bodies.every((socket) => !socket.destroyed));
  for (const [path, { here, there }] of all) {
    const shown = `${path}: ${here[20]!.toFixed(2)} ms beside 96 that wait and ${there[20]!.toFixed(2)} ms at an idle door, the slowest but one of 40 ${here[38]!.toFixed(2)} and ${there[38]!.toFixed(2)} ms`;
    t.diagnostic(shown);
    assert.ok(here[20]! < there[20]! * 2 + 1, shown);
    // One that waited for a place, a name or the key program would take seconds.
    assert.ok(here[38]! < there[38]! + 500, shown);
  }
  const answers = await Promise.all(reads);
  assert.deepEqual(answers.map(([status, body]) => [status, body.error]), answers.map((_, n) => (n < SILENT ? [502, 'host_unreachable'] : [200, undefined])));
  // A door whose key program is silent shows the lease without a code.
  assert.equal(answers.at(-1)![1].social, undefined);
  const most = kB('VmHWM');
  t.diagnostic(`memory: ${before} kB with nobody there, at most ${held} kB while 96 wait, and ${most} kB after their answers`);
  assert.ok(most < 200 * 1024, `${most} kB`);
});
