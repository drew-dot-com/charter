// `charter-door door` (rattle/door/src/{door,api}.rt): its lock, its start and its end, its places, and its two logs. The bodies of requests are in bodies.test.ts, and the key program in keys.test.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { campaignSink, type CampaignRow } from '../door/campaign.js';
import type { RequestEntry } from '../door/reqlog.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { caddy, freePort } from '../rattle-base/serve.js';
import { askJson } from './ask.js';
import { ask, read, sent, written, type Asked } from './compare.js';
import { inTime, quickly } from './in-time.js';
import { DOOR_PROGRAM, folder, ran, REAL, stopFirst, testLimits, texts, website } from './programs.js';
import { town } from './town.js';
import { begin, DOOR_CONNECTIONS, least, saysIt, startWhole, type Process } from './whole.js';

const skip = coreRunsHere();
const noCaddy = skip || (caddy() ? false : 'there is no caddy in PATH or CADDY');
const inPath = (name: string): boolean => (process.env.PATH ?? '').split(':').some((at) => existsSync(join(at, name)));
const noFlock = skip || (inPath('flock') ? false : 'there is no flock in PATH');
const noStrace = skip || (inPath('strace') ? false : 'there is no strace in PATH');
const MIB = 1024 * 1024;

/** A website of two files. */
function small(t: TestContext): string {
  const dir = folder(t);
  for (const name of ['index.html', 'robots.txt']) writeFileSync(join(dir, name), 'a');
  return dir;
}
const robots: Asked = { method: 'GET', target: '/robots.txt' };
/** The connections that the door has taken. One that Linux still holds for it has no inode yet. */
const taken = (port: number): number => {
  const mine = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return readFileSync('/proc/net/tcp', 'utf8').split('\n').map((line) => line.trim().split(/\s+/)).filter((it) => it[1]?.endsWith(mine) && it[3] === '01' && it[9] !== '0').length;
};
const linesOf = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : []);
async function until(is: () => boolean, what: string, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !is(); await sleep(10)) assert.ok(Date.now() < end, what);
}

// ---- The lock

/** The command of the TypeScript door's image, with this data folder and another program in the place of the door. */
function imageCommand(dataDir: string, ...program: string[]): [string, string[]] {
  const file = readFileSync(fileURLToPath(new URL('../../deploy/door/Dockerfile', import.meta.url)), 'utf8');
  const all = JSON.parse(/^CMD (\[.*\])$/m.exec(file)![1]!) as string[];
  const at = all.indexOf('node');
  assert.ok(at > 0 && all.filter((it) => it === 'flock').length === 2);
  const [first, ...rest] = all.slice(0, at).map((it) => it.replace(/^\/data\//, `${dataDir}/`));
  return [first!, [...rest, ...program]];
}
const wholeOf = async (site: string, dataDir: string): Promise<Process> => begin(DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1'], least(await freePort(), dataDir));
/** What became of one that was started: its status, or that it runs. */
const became = async (it: Process, word: string): Promise<number | null | 'runs'> => Promise.race([it.ended, saysIt(it, word).then(() => 'runs' as const, () => it.ended)]);

test('a second door ends with 75, whichever comes first, of either kind', { skip: noFlock, timeout: 60_000 }, async (t) => {
  const site = small(t);
  const dataDir = folder(t);
  const [program, args] = imageCommand(dataDir, 'sh', '-c', 'echo it runs; exec sleep 60');
  const theirs = (): Process => begin(program, args, { PATH: process.env.PATH });

  const first = await wholeOf(site, dataDir);
  stopFirst(t, async () => void (await first.stop('SIGKILL')));
  await saysIt(first, 'listening on');
  const other = theirs();
  assert.equal(await other.ended, 75, other.said());
  const second = await wholeOf(site, dataDir);
  assert.equal(await second.ended, 75);
  assert.equal(second.said(), 'charter-door: another door runs on this data folder\n');
  // However it ends.
  await first.stop('SIGKILL');

  const it = theirs();
  stopFirst(t, async () => void (await it.stop('SIGKILL')));
  await saysIt(it, 'it runs');
  const late = await wholeOf(site, dataDir);
  assert.equal(await late.ended, 75);
  await it.stop('SIGKILL');
  const next = await wholeOf(site, dataDir);
  await saysIt(next, 'listening on');
  assert.equal(await next.stop(), 0);
});

test('of doors that start at once, one runs, and the key program has a lock of its own', { skip: noFlock, timeout: 120_000 }, async (t) => {
  const site = small(t);
  for (let round = 0; round < 8; round++) {
    const dataDir = folder(t);
    // Only the first of its two locks: the second is not the door's.
    const theirs = (): Process => begin('flock', ['--no-fork', '--nonblock', '--conflict-exit-code', '75', join(dataDir, 'door.lock'), 'sh', '-c', 'echo it runs; exec sleep 60'], { PATH: process.env.PATH });
    const all = await Promise.all([wholeOf(site, dataDir), theirs(), wholeOf(site, dataDir), theirs()]);
    const got = await Promise.all(all.map((it, i) => became(it, i % 2 ? 'it runs' : 'listening on')));
    await Promise.all(all.map((it) => it.stop('SIGKILL')));
    assert.deepEqual(got.map(String).sort(), ['75', '75', '75', 'runs'], String(round));
  }
  const dataDir = folder(t);
  const keys = begin('flock', ['--no-fork', join(dataDir, 'keys.lock'), 'sh', '-c', 'echo it runs; exec sleep 60'], { PATH: process.env.PATH });
  stopFirst(t, async () => void (await keys.stop('SIGKILL')));
  await saysIt(keys, 'it runs');
  const door = await wholeOf(site, dataDir);
  await saysIt(door, 'listening on');
  assert.equal(await door.stop(), 0);
});

test('the lock is let go by the end of the process, and by nothing before it', { skip: noStrace }, async (t) => {
  const log = join(folder(t), 'log');
  const it = await startWhole(t, small(t), { before: ['strace', '-f', '-e', 'trace=flock,close,exit_group', '-o', log] });
  await ask(`127.0.0.1:${it.port}`, robots);
  assert.equal(await it.end(), 0);
  const calls = readFileSync(log, 'utf8').split('\n').map((line) => line.replace(/^\d+ +/, ''));
  const taken = calls.findIndex((line) => /^flock\(\d+, LOCK_EX\|LOCK_NB\) += 0$/.test(line));
  // With another thread in between, strace writes a call in two parts: `exit_group(0 <unfinished ...>`.
  assert.ok(taken >= 0 && calls.some((line) => /^exit_group\(0\b/.test(line)), 'both are seen');
  const file = /^flock\((\d+)/.exec(calls[taken]!)![1]!;
  assert.deepEqual(calls.slice(taken + 1).filter((line) => line.startsWith('flock(') || new RegExp(`^close\\(${file}\\b`).test(line)), []);
});

// ---- Its start

test('the key files are named, and strace shows that none is opened', { skip: noStrace }, async (t) => {
  const dataDir = folder(t);
  const secrets = folder(t);
  const file = (name: string): string => {
    writeFileSync(join(secrets, name), 'a-word', { mode: 0o400 });
    return join(secrets, name);
  };
  const log = join(folder(t), 'log');
  const it = await startWhole(t, small(t), {
    dataDir, before: ['strace', '-f', '-e', 'trace=%file', '-o', log],
    env: {
      CHARTER_DOOR_PAYER_KEY_FILE: file('payer.key'), CHARTER_CLAIM_KEY_FILE: file('claim.key'), CHARTER_CDP_KEY_FILE: file('coinbase.json'), CHARTER_FUND_TOKEN_FILE: file('fund.token'), CHARTER_ALLOW_TOKEN_FILE: file('biller.token'),
    },
  });
  for (const target of ['/', '/v1/door', '/v1/offers']) await ask(`127.0.0.1:${it.port}`, { method: 'GET', target });
  await it.end();
  const calls = readFileSync(log, 'utf8');
  // So that it is seen at all.
  for (const name of ['fund.token', 'biller.token', 'door.lock']) assert.ok(calls.includes(name), name);
  for (const name of ['payer.key', 'claim.key', 'coinbase.json', 'keys.lock']) assert.ok(!calls.includes(name), name);
});

test('an option for tests is refused unless the door listens on this machine alone', { skip }, async (t) => {
  const site = small(t);
  const env = async (host?: string): Promise<Record<string, string>> => ({ ...least(await freePort(), folder(t)), ...(host ? { CHARTER_DOOR_HOST: host } : {}) });
  const options = [['--test-names', '127.0.0.1:53'], ['--test-hosts', '127.0.0.0/8'], testLimits({ connections: 10 }), ['--test-body', '100']];
  for (const host of ['0.0.0.0', '::', '10.0.0.1']) {
    for (const option of options) {
      assert.deepEqual(await ran(['door', site, await texts(), '1,1,1,1', ...option], await env(host)), { status: 1, output: '', error: 'charter-door: CHARTER_DOOR_HOST must be an address of this machine with an option for tests\n' });
    }
  }
  // Nor do they name another machine, or give a client more.
  for (const option of [['--test-names', '9.9.9.9:53'], ['--test-hosts', '10.0.0.0/8'], ['--test-hosts', '0.0.0.0/0'], ['--test-body', '30001'], testLimits({ connections: DOOR_CONNECTIONS + 1 })]) {
    assert.equal((await ran(['door', site, await texts(), '1,1,1,1', ...option], await env())).status, 1, option.join(' '));
  }
  for (const args of [[], [site], [site, 'texts'], [site, 'texts', '1,1,1'], [site, 'texts', '1,1,1,1', '--test-names'], [site, 'texts', '1,1,1,1', '--else', 'a']]) assert.equal((await ran(['door', ...args], await env())).status, 2);
  // Without one it listens where it is told.
  const door = begin(DOOR_PROGRAM, ['door', site, await texts(), '1,1,1,1'], await env('0.0.0.0'));
  await saysIt(door, 'charter-door listening on 0.0.0.0:');
  assert.equal(await door.stop(), 0);
});

test('a file of records that is over 8 MiB is told at the start, and the door runs', { skip }, async (t) => {
  const dataDir = folder(t);
  const names = ['grants.jsonl', 'allowances.jsonl', 'bounty-claims.jsonl'];
  // A line that is no record is passed over, and is as long as another.
  for (const name of names) writeFileSync(join(dataDir, name), `${'x'.repeat(9 << 20)}\n`);
  const it = await startWhole(t, small(t), { dataDir, env: { CHARTER_BOUNTIES_OPEN_AT: '2026-10-01' } });
  for (const name of names) assert.match(it.said(), new RegExp(`${name.replace('.', '\\.')} has 9437185 bytes`));
  assert.equal(await it.end(), 0);
  const next = await startWhole(t, small(t), { env: { CHARTER_BOUNTIES_OPEN_AT: '2026-10-01' } });
  assert.doesNotMatch(next.said(), / bytes/);
});

test('a door that can\'t start says why in one line, and ends with 1', { skip }, async (t) => {
  const site = small(t);
  const secrets = folder(t);
  writeFileSync(join(secrets, 'empty'), ' \n');
  writeFileSync(join(secrets, 'mark'), '\ufeff\n');
  const start = async (change: Record<string, string>, files: Record<string, string> = {}, at = site): Promise<string> => {
    const dataDir = folder(t);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dataDir, name), text);
    const { status, output, error } = await ran(['door', at, await texts(), '1,1,1,1'], { ...least(await freePort(), dataDir), ...change });
    assert.deepEqual([status, output.includes('listening')], [1, false], error);
    return error;
  };
  assert.match(await start({ CHARTER_DOOR_PORT: 'a' }), /^charter-door: CHARTER_DOOR_PORT /);
  assert.match(await start({ CHARTER_NOBODY: 'a' }), /^charter-door: CHARTER_NOBODY /);
  assert.match(await start({ CHARTER_DOOR_HOST: 'a.example' }), /^charter-door: CHARTER_DOOR_HOST /);
  assert.equal(await start({ CHARTER_FUND_TOKEN_FILE: join(secrets, 'empty') }), 'charter-door: CHARTER_FUND_TOKEN_FILE names an empty file\n');
  // A byte order mark is space, as for JavaScript.
  assert.equal(await start({ CHARTER_FUND_TOKEN_FILE: join(secrets, 'mark') }), 'charter-door: CHARTER_FUND_TOKEN_FILE names an empty file\n');
  // It is read after the events of the key program, which is not there, and that is told before it.
  assert.equal((await start({ CHARTER_ALLOW_TOKEN_FILE: join(secrets, 'nothing') })).replace(/^charter-door: the key program does not say .*\n/, ''), 'charter-door: CHARTER_ALLOW_TOKEN_FILE names a file that can\'t be read\n');
  assert.match(await start({}, { 'door-ledger.json': '{' }), /^charter-door: .*door-ledger\.json/);
  assert.match(await start({}, { 'key-events.at': 'a' }), /^charter-door: key-events\.at is no number\n$/);
  assert.match(await start({}, {}, join(secrets, 'nothing')), /^charter-door: the folder of the website/);
});

// ---- Its end

/** A connection that sends this, and what came of it. */
async function client(t: TestContext, port: number, bytes: string | Buffer = ''): Promise<{ socket: Socket; text: () => string; ended: Promise<void> }> {
  const socket = connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  let text = '';
  socket.setEncoding('latin1').on('data', (part: string) => { text += part; });
  socket.on('error', () => {});
  const ended = new Promise<void>((resolve) => void socket.once('close', () => resolve()));
  await once(socket, 'connect');
  socket.write(bytes);
  return { socket, text: () => text, ended };
}
const post = (target: string, length: number): string => `POST ${target} HTTP/1.1\r\nHost: a.example\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

test('on SIGTERM it takes no more, answers what came, writes its log, and ends with 0', { skip }, async (t) => {
  const it = await startWhole(t, small(t));
  const idle = await client(t, it.port, written(robots, false));
  const open = await client(t, it.port, `${post('/v1/nothing', 7)}{"a"`);
  await until(() => idle.text().includes('HTTP/1.1 200 '), 'an answer');
  const others = await Promise.all([written(robots, false), `${post('/v1/leases/' + 'a'.repeat(32) + '/ticks', 11)}{"index":0}`].map(async (bytes) => ({ bytes, one: await client(t, it.port) })));
  await until(() => taken(it.port) === 4, 'all four are taken');
  await sleep(100);
  const ended = it.end();
  await inTime(async () => {
    const socket = connect(it.port, '127.0.0.1');
    await assert.rejects(once(socket, 'connect'), 'it takes no more').finally(() => socket.destroy());
  });
  await assert.rejects(ask(`127.0.0.1:${it.port}`, robots), 'nobody listens');
  // On a connection that is there nothing more is begun either.
  for (const { bytes, one } of others) {
    one.socket.write(bytes);
    await one.ended;
    assert.match(one.text(), /^HTTP\/1\.1 503 [^]*\r\nConnection: close\r\n[^]*\{"error":"retry_later"\}$/i);
  }
  assert.equal(open.text(), '');
  open.socket.write(':1}');
  await open.ended;
  assert.match(open.text(), /^HTTP\/1\.1 404 [^]*\r\nConnection: close\r\n[^]*\{"error":"not_found"\}$/i);
  assert.equal(await ended, 0, it.said());
  const log = linesOf(join(it.dataDir, 'requests.jsonl')).map((line) => JSON.parse(line) as RequestEntry);
  assert.deepEqual(log.map(({ m, p, s }) => [m, p, s]), [['GET', '/robots.txt', 200], ['GET', '/robots.txt', 503], ['POST', '/v1/leases/:id/ticks', 503], ['POST', '/v1/nothing', 404]]);

  // One that only keeps its connection does not hold it up.
  const { ms } = await quickly(1_000, async () => {
    const next = await startWhole(t, small(t));
    await client(t, next.port, written(robots, false));
    await sleep(100);
    const begun = Date.now();
    assert.equal(await next.end(), 0);
    return { ms: Date.now() - begun };
  });
  assert.ok(ms < 1_000, String(ms));
});

// ---- Its places

const capacity = JSON.stringify({ error: 'capacity' });

test('each kind has its own places: with those of the API taken, the pages answer as fast as before', { skip, timeout: 60_000 }, async (t) => {
  const it = await startWhole(t, small(t));
  const at = `127.0.0.1:${it.port}`;
  const kB = (what: string): number => Number(new RegExp(`^${what}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${it.pid}/status`, 'utf8'))![1]);
  // Another door with nobody else, asked in turn with this one: whatever else this machine does meets both.
  const idleDoor = `127.0.0.1:${(await startWhole(t, small(t))).port}`;
  /** What a page took at this door and at that one: the middle and the fourth slowest of 300. */
  const times = async (): Promise<Record<'here' | 'there', { middle: number; late: number }>> => {
    const took: [number[], number[]] = [[], []];
    for (let i = 0; i < 300; i++) {
      for (const [k, to] of [at, idleDoor].entries()) {
        const begun = performance.now();
        assert.equal((await ask(to, robots)).status, 200);
        took[k]!.push(performance.now() - begun);
      }
    }
    const [here, there] = took.map((all) => all.sort((a, b) => a - b)).map((all) => ({ middle: all[150]!, late: all[296]! }));
    return { here: here!, there: there! };
  };
  await times();
  const before = kB('RssAnon');

  // All but the last byte of a full body: whoever sends that has a place, and all of its memory is used.
  const body = (bytes: number): string => `{"a":"${'x'.repeat(bytes - 8)}"`;
  const free = await Promise.all(Array.from({ length: 64 }, () => client(t, it.port, post('/v1/grants', 32_768) + body(32_768))));
  await sleep(300);
  await inTime(async () => {
    const more = await ask(at, { method: 'GET', target: '/v1/offers' });
    assert.deepEqual([more.status, more.body], [503, capacity]);
  });
  // Those that pay are not held up by those that don't.
  const probe = await ask(at, { method: 'POST', target: '/v1/rent' });
  assert.deepEqual([probe.status, probe.body], [404, JSON.stringify({ error: 'not_found' })]);
  const paid = await Promise.all(Array.from({ length: 32 }, () => client(t, it.port, post('/v1/leases', 163_840) + body(163_840))));
  await sleep(300);
  await inTime(async () => {
    const last = await ask(at, { method: 'POST', target: '/v1/rent' });
    assert.deepEqual([last.status, last.body], [503, capacity]);
  });

  const { here, there } = await times();
  const shown = `${here.middle.toFixed(2)} ms beside 96 that hang and ${there.middle.toFixed(2)} ms at an idle door, the fourth slowest of 300 ${here.late.toFixed(2)} and ${there.late.toFixed(2)} ms`;
  assert.ok(here.middle < there.middle * 2 + 1, shown);
  // A place that is waited for would take far longer.
  assert.ok(here.late < there.late + 500, shown);

  // And the rest of the connections. One over is told, and closed.
  const idle = await Promise.all(Array.from({ length: DOOR_CONNECTIONS - 96 }, () => client(t, it.port, written(robots, false))));
  await until(() => idle.every((one) => one.text().includes('HTTP/1.1 200 ')), 'an answer for each');
  const over = await client(t, it.port);
  await over.ended;
  assert.match(over.text(), /^HTTP\/1\.1 503 [^]*\{"error":"capacity"\}$/);
  // Nor is that lost on one who is still sending.
  for (let i = 0; i < 30; i++) {
    const busy = connect({ port: it.port, host: '127.0.0.1', allowHalfOpen: true });
    t.after(() => busy.destroy());
    let text = '';
    let failed = '';
    busy.setEncoding('latin1').on('data', (part: string) => { text += part; }).on('error', (e: NodeJS.ErrnoException) => { failed = e.code ?? ''; });
    const ended = once(busy, 'close').catch(() => undefined);
    await once(busy, 'connect');
    busy.write(post('/v1/leases', 160_000));
    for (let k = 0; k < 16; k++) {
      await sleep(1);
      if (!busy.destroyed) busy.write('x'.repeat(10_000));
    }
    busy.end();
    await ended;
    assert.deepEqual([i, failed], [i, '']);
    assert.match(text, /^HTTP\/1\.1 503 [^]*\{"error":"capacity"\}$/);
  }
  // One that only holds on does not hold up the others.
  const holding = await Promise.all(Array.from({ length: 40 }, () => client(t, it.port, 'GET')));
  // Each was refused by then. One that the door has not come to yet would get the place that is free next, as anybody would who comes first.
  await until(() => holding.every((one) => one.text() !== '' || one.socket.destroyed), 'each is told that there is no place');
  const begun = Date.now();
  idle[0]!.socket.destroy();
  // The door sees a moment later that it left, so it is asked until there is a place. If one of the 40 had that, it would keep it for the 10 seconds that a head may take (`LIMITS` in main.rt). Half of them tells the two apart, also on a
  // machine that stands still for some seconds.
  for (let status = 0; status !== 200;) {
    ({ status } = await ask(at, robots));
    assert.ok(status === 200 || status === 503, String(status));
    assert.ok(Date.now() - begun < 5_000, `${status} after ${Date.now() - begun} ms`);
    if (status !== 200) await sleep(50);
  }
  await Promise.all(holding.map((one) => one.ended));
  // They are read for a second more, and not for those 10.
  assert.ok(Date.now() - begun < 8_000, String(Date.now() - begun));

  for (const one of [...free, ...paid]) one.socket.write('}');
  // There is no fund here, and one address may send 5 pitches in an hour. What those that pay sent is no job, and one may open 10.
  await until(() => free.every((one) => /\{"error":"(fund_closed|rate_limited)"\}/.test(one.text())) && paid.every((one) => /\{"error":"(bad_request|rate_limited)"\}/.test(one.text())), 'an answer for each');
  // The door may use 256 MiB in all.
  const [most, after] = [kB('VmHWM'), kB('RssAnon')];
  t.diagnostic(`pages: ${shown}. Memory: ${before} kB with nobody there, at most ${most} kB, ${after} kB after`);
  assert.ok(most * 1024 < 128 * MIB, `${most} kB`);
  for (const one of [...free, ...paid, ...idle]) one.socket.destroy();
  for (let i = 0; i < 100; i++) assert.equal((await ask(at, { method: 'GET', target: '/v1/grants' })).status, 200);
});

test('bodies that take the most memory once they are read stay under the bound too', { skip, timeout: 60_000 }, async (t) => {
  const it = await startWhole(t, small(t));
  // As many values as may be, and space up to the limit.
  const many = `[${Array(2_000).fill('[]').join(',')}]`;
  const body = many + ' '.repeat(163_840 - many.length);
  const bytes = Buffer.from(post('/v1/leases', body.length) + body);
  const all = Buffer.concat(Array(5).fill(bytes) as Buffer[]);
  const clients = await Promise.all(Array.from({ length: 32 }, () => client(t, it.port, all)));
  await until(() => clients.every((one) => one.text().split(/"(?:bad_request|rate_limited)"/).length === 6), 'five answers for each', 30_000);
  const most = Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${it.pid}/status`, 'utf8'))![1]);
  t.diagnostic(`at most ${most} kB`);
  assert.ok(most * 1024 < 128 * MIB, `${most} kB`);
});

// ---- Its logs

test('the request log is one, requests.jsonl, with today\'s lines', { skip: noCaddy, timeout: 120_000 }, async () => {
  const it = await town({ doors: ['ts', 'rattle'] });
  try {
    const id = '0123456789abcdef0123456789abcdef';
    const post = (target: string, body: string, headers: [string, string][] = [['Content-Type', 'application/json']]): Asked => ({ method: 'POST', target, headers, body });
    const from: [string, string] = ['X-Forwarded-For', '198.51.100.7, 203.0.113.9'];
    const asked: Asked[] = [
      { method: 'GET', target: '/agents', headers: [from, ['User-Agent', 'curl/8'], ['Referer', 'https://b.example/x']] },
      { method: 'GET', target: '/robots.txt?a=b' },
      { method: 'HEAD', target: '/', headers: [from] },
      { method: 'GET', target: '/nothing' },
      post('/v1/nothing', '{}'),
      post(`/v1/${id}`, '{}', [['Content-Type', 'application/json'], ['PAYMENT-SIGNATURE', 'a'], from]),
      post(`/v1/%${'25'.repeat(12)}30${id.slice(1)}/x`, '{}'),
      post('/v1/nothing', '{'),
      post('/v1/nothing', 'a', [['Content-Type', 'text/plain']]),
      { method: 'OPTIONS', target: '/v1/rent', headers: [['Origin', 'https://b.example']] },
      { method: 'DELETE', target: '/agents' },
    ];
    for (const one of asked) await Promise.all(it.doors.map(({ url }) => ask(url.slice('http://'.length), one)));
    const logs = it.doors.map(({ dataDir }) => join(dataDir, 'requests.jsonl'));
    await until(() => logs.every((file) => linesOf(file).length >= asked.length), 'a line for each');
    const [a, b] = logs.map((file) => linesOf(file).map((line) => {
      const entry = JSON.parse(line) as RequestEntry;
      assert.equal(line, JSON.stringify(entry));
      assert.ok(Math.abs(Date.now() - Date.parse(entry.t)) < 60_000 && entry.ms >= 0 && entry.ms < 10_000);
      return JSON.stringify({ ...entry, t: '', ms: 0, v: entry.v?.length });
    }));
    assert.deepEqual(b, a);
    assert.equal(a!.length, asked.length);
    // The same visitor has the same code, whatever stood before the proxy.
    const codes = linesOf(logs[1]!).map((line) => (JSON.parse(line) as RequestEntry).v);
    assert.ok(codes[0] === codes[2] && codes[0] === codes[5] && codes[0] !== codes[1], codes.join(' '));
    assert.equal(statSync(logs[1]!).mode & 0o777, 0o600);
  } finally {
    await it.close();
  }
});

test('the rows of moltbook.jsonl are those of the TypeScript door, for 5,000 lines', { skip }, async () => {
  const below = seeded(5);
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  let at = Date.parse('2026-12-27T00:00:00Z');
  const entries = Array.from({ length: 5_000 }, (): RequestEntry => {
    at += below(60_000);
    const v = pick([undefined, ...'abcdefghijklmnopqrstuvwxyz']);
    return {
      t: new Date(at).toISOString(), m: pick(['GET', 'POST', 'POST', 'HEAD']), p: pick(['/moltbook', '/moltbook/', '/v1/rent', '/v1/rent', '/v1/grants', '/v1/grants', '/']), s: pick([200, 201, 202, 302, 402, 500]), ms: 1,
      ...(v ? { v } : {}), ...(below(2) ? { paid: true } : {}),
    } as RequestEntry;
  });
  const rows: CampaignRow[] = [];
  const sink = campaignSink(() => {}, (row) => rows.push(row));
  entries.forEach(sink);
  assert.ok((['visit', 'rent', 'grant'] as const).every((what) => rows.filter((it) => it.what === what).length > 5), JSON.stringify(rows.slice(0, 9)));
  assert.deepEqual(await askJson('C', entries), rows);
});

// rattle/README.md, "The whole door".
test('of more than 10,000 visitors a day by the link the others have no rows, where the TypeScript door has them', { skip }, async () => {
  const line = (n: number, day = 27): RequestEntry => ({ t: `2026-12-${day}T12:00:00.000Z`, m: 'GET', p: '/moltbook', s: 302, ms: 1, v: `v${n}` }) as RequestEntry;
  const rent = (n: number): RequestEntry => ({ ...line(n), m: 'POST', p: '/v1/rent', s: 200, paid: true }) as RequestEntry;
  const entries = [...Array.from({ length: 10_001 }, (_, n) => line(n)), rent(9_999), rent(10_000), line(10_000, 28)];
  const rows: CampaignRow[] = [];
  entries.forEach(campaignSink(() => {}, (row) => rows.push(row)));
  assert.equal(rows.length, 10_004);
  const got = (await askJson('C', entries)) as CampaignRow[];
  assert.equal(got.length, 10_002);
  assert.deepEqual(got, [...rows.slice(0, 10_000), rows[10_001], rows[10_003]]);
});

test('a visit by the link is a row of its own file, and CHARTER_REQUEST_LOG=off turns both off', { skip }, async (t) => {
  const visit: Asked = { method: 'GET', target: '/moltbook' };
  const on = await startWhole(t, small(t));
  for (const one of [visit, visit, robots]) await ask(`127.0.0.1:${on.port}`, one);
  assert.equal(await on.end(), 0);
  assert.equal(linesOf(join(on.dataDir, 'requests.jsonl')).length, 3);
  const rows = linesOf(join(on.dataDir, 'moltbook.jsonl')).map((line) => JSON.parse(line) as CampaignRow);
  assert.deepEqual(rows.map(({ what }) => what), ['visit'], 'the same visitor once');
  assert.equal(statSync(join(on.dataDir, 'moltbook.jsonl')).mode & 0o777, 0o600);

  const off = await startWhole(t, small(t), { env: { CHARTER_REQUEST_LOG: ' off ' } });
  for (const one of [visit, robots]) await ask(`127.0.0.1:${off.port}`, one);
  assert.equal(await off.end(), 0);
  for (const name of ['requests.jsonl', 'moltbook.jsonl']) assert.equal(existsSync(join(off.dataDir, name)), false, name);
});

test('the pages of the whole door are those of `charter-door pages`', { skip }, async (t) => {
  const it = await startWhole(t, await website(t), { env: { CHARTER_RATTLE_PAGE: 'on' } });
  for (const target of ['/', '/agents', '/rattle', '/v1/rattle-checks', '/llms.txt']) assert.equal(read(await sent(`127.0.0.1:${it.port}`, written({ method: 'GET', target }))).status, 200, target);
  assert.ok(REAL.connections < DOOR_CONNECTIONS);
});

// Else each test of a Rattle program would be skipped there, and the check be green.
test('in CI, on Linux x64, the Rattle programs run', () => {
  if (process.env.CI === 'true' && process.platform === 'linux' && process.arch === 'x64') assert.equal(coreRunsHere(), false);
});

// And some of them would be skipped there for want of strace, of the small disk, or of a small /dev/shm (disk.test.ts).
test('in CI, on Linux x64, there is strace, and there are small disks to fill', () => {
  if (process.env.CI !== 'true' || process.platform !== 'linux' || process.arch !== 'x64') return;
  assert.ok(inPath('strace'), 'there is no strace in PATH');
  assert.ok(process.env.RATTLE_SMALL_DISK, 'RATTLE_SMALL_DISK is not set');
  for (const [disk, most] of [[process.env.RATTLE_SMALL_DISK, 64 * 1024], ['/dev/shm', 128 * MIB]] as const) {
    const { blocks, bsize } = statfsSync(disk);
    assert.ok(blocks * bsize <= most, `${disk} is not small`);
  }
});
