import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { asks as hourOf, exact, idOf, sendTo, type Opened } from './hours.js';
import { inTime } from './in-time.js';
import { both, skip } from './made.js';
import { GRANTS, homes } from './papers.js';
import { testLimits } from './programs.js';
import { homeOf, keyOf } from './rents.js';
import type { Town } from './town.js';

/** The memory that the answers of `/mcp` take (room.rt), and that a paid hour goes through beside them. */

const PART = 49_152;
/** What the answers to a post with several requests, and those to all under way, may have. */
const [POST, ALL] = [2 * 1024 * 1024, 32 * 1024 * 1024];
/** The places that such posts have (api.rt). */
const PLACES = 16;
/** The most that the door may grow by here, in MiB. The rest of the 256 is for what README.md counts. */
const MOST_MIB = 64;

const PAID = 1;
const town = async (doors: ('ts' | 'rattle')[] = ['rattle']): Promise<Town> => {
  const leases: Opened[] = [{ ticks: 1, more: { homeId: undefined }, host: { homeId: undefined, state: 'done', outputParts: 16 } }, {}, {}, {}];
  const it = await both({ doors, files: (it) => homes(it, leases.map((lease, n) => (n === 0 ? lease : { ...lease, host: { homeId: homeOf(n) } })), { 'asked.jsonl': '', 'settling.jsonl': '' }) });
  outputs(it, units);
  return it;
};
/** The output of the first lease, or another one in its place, at each door. */
const outputs = (it: Town, bytes: Buffer): void => {
  for (const { dataDir } of it.doors) {
    const dir = join(dataDir, 'output', idOf(0));
    mkdirSync(dir, { recursive: true });
    for (let part = 0; part < 16; part++) writeFileSync(join(dir, `${part}.json`), JSON.stringify({ part, parts: 16, data: bytes.subarray(part * PART, (part + 1) * PART).toString('base64') }), { mode: 0o600 });
  }
};
/** Two outputs of 768 KiB. Neither is cut, since no job of today has such a member. Each unit of the first is six bytes here and seven in the answer, and each byte of the second is no UTF-8, and three in the answer. */
const units = Buffer.from(`{"exitCode":0,"more":"${'\\u0001'.repeat(131_060)}"}`.padEnd(16 * PART));
const noText = Buffer.concat([Buffer.from('{"exitCode":0,"more":"'), Buffer.alloc(16 * PART - 24, 0xff), Buffer.from('"}')]);
const mib = (it: Town, name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${it.doors[0]!.pid()}/status`, 'utf8'))![1]) / 1024;
const list = (id: number): object => ({ jsonrpc: '2.0', id, method: 'tools/list' });
const whole = (id: number): object => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'charter_lease', arguments: { leaseId: idOf(0) } } });

/** A post whose client reads nothing until it is told to. */
class Slow {
  readonly socket: Socket;
  constructor(it: Town, body: unknown, from: string, door = 0) {
    const { hostname, port } = new URL(it.doors[door]!.url);
    const bytes = JSON.stringify(body);
    this.socket = connect(Number(port), hostname);
    this.socket.pause();
    this.socket.on('error', () => {});
    this.socket.write(`POST /mcp HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nX-Forwarded-For: ${from}\r\nContent-Length: ${bytes.length}\r\n\r\n${bytes}`);
  }
  async read(): Promise<{ status: number; body: string }> {
    const parts: Buffer[] = [];
    for await (const part of this.socket) parts.push(part as Buffer);
    const said = Buffer.concat(parts).toString('latin1');
    const at = said.indexOf('\r\n\r\n');
    return { status: Number(said.slice(9, 12)), body: said.slice(at + 4) };
  }
}
const say = async (it: Town, body: unknown, from: string, door = 0): Promise<{ status: number; body: string }> => new Slow(it, body, from, door).read();

/** Those of `bodies` at once, with a paid hour beside them, and what the door had at the highest. */
async function atOnce(t: { diagnostic(it: string): void }, it: Town, bodies: unknown[], from: (n: number) => string, n: number, most = MOST_MIB): Promise<Array<{ status: number; body: string }>> {
  const payment = await exact(await hourOf(it, n));
  const before = mib(it, 'VmRSS');
  const all = bodies.map((body, n) => new Slow(it, body, from(n)));
  await sleep(300);
  const hour = await sendTo(it, 0, n, 0, payment);
  assert.deepEqual([hour.status, hour.body.error], [200, undefined]);
  // They take what they are given, but not at once.
  await sleep(4000);
  const said = await Promise.all(all.map((one) => one.read()));
  const highest = mib(it, 'VmHWM');
  t.diagnostic(`${before.toFixed(1)} MiB before, ${highest.toFixed(1)} at the highest; the hour took ${Math.round(hour.ms)} ms; ${said.reduce((sum, { body }) => sum + body.length, 0)} bytes`);
  assert.ok(highest - before < most, `${highest - before} MiB more`);
  return said;
}
/** What each request of a post got: its result, or the words of its error. */
const answersOf = ({ status, body }: { status: number; body: string }): Array<string | number> => {
  assert.equal(status, 200, body.slice(0, 200));
  return (JSON.parse(body) as Array<{ result?: object; error?: { code: number; message: string } }>).map(({ result, error }) => (result ? 1 : (assert.equal(error!.code, -32000), error!.message)));
};
const TOO_LARGE = 'answer_too_large: a post with several requests is answered with at most 2097152 bytes. Send fewer requests in a post.';
const BUSY = 'busy: too many answers are under way. Wait a minute and ask again.';

test('as many posts as have a place, of one client with 100 lists of the tools each, which it is slow to read; one more is told that there is none', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  const one = JSON.parse((await say(it, list(1), '10.1.0.1')).body).result;
  const said = await atOnce(t, it, Array.from({ length: PLACES }, () => Array.from({ length: 100 }, (_, id) => list(id))), () => '10.1.0.2', PAID, 32);
  for (const answer of said) {
    assert.deepEqual(answersOf(answer), Array(100).fill(1));
    assert.deepEqual((JSON.parse(answer.body) as Array<{ id: number; result?: object }>).filter(({ id, result }, n) => id !== n || JSON.stringify(result) !== JSON.stringify(one)), []);
  }
  const held = Array.from({ length: PLACES }, () => new Slow(it, Array.from({ length: 100 }, (_, id) => list(id)), '10.1.0.3'));
  await sleep(2000);
  await inTime(async () => {
    const over = await say(it, list(1), '10.1.0.4');
    assert.deepEqual([over.status, over.body], [503, '{"error":"capacity"}']);
  }, 5_000);
  for (const one of held) assert.equal((await one.read()).status, 200);
});

test('several whole outputs in one post: as many as have room, and a short error for each of the others, at both doors', { skip, timeout: 300_000 }, async (t) => {
  const it = await town(['ts', 'rattle']);
  const parsed = ({ body }: { body: string }): any => JSON.parse(body.replace(/^[0-9a-f]+\r\n|\r\n0\r\n\r\n$/g, ''));
  const atBoth = async (body: unknown, from: string): Promise<{ body: string; status: number }[]> => Promise.all(it.doors.map((_, door) => say(it, body, from, door)));
  const alone = await atBoth(whole(1), '10.2.0.1');
  for (const one of alone) assert.ok(one.body.length > 900_000 && !one.body.includes('isError'));
  assert.deepEqual(parsed(alone[1]!), parsed(alone[0]!));
  const asked = [list(0), ...Array.from({ length: 5 }, (_, id) => whole(id + 1)), list(6), { jsonrpc: '2.0', id: 7, method: 'ping' }];
  const several = await atBoth(asked, '10.2.0.2');
  // The three that are no outputs, as either door answers them alone.
  const short = await Promise.all([0, 6, 7].map(async (id, n) => {
    const [theirs, mine] = (await atBoth(asked[id], `10.2.1.${n}`)).map((one) => parsed(one));
    assert.deepEqual(mine, theirs);
    assert.ok(mine.result !== undefined, String(id));
    return [id, mine.result as object] as const;
  }));
  for (const [door, said] of several.entries()) {
    const { kind } = it.doors[door]!;
    assert.equal(said.status, 200, kind);
    assert.ok(said.body.length <= POST + 6 * 300, `${kind}: ${said.body.length}`);
    // Which of them have no room is another matter: here the later ones, and there those that end last.
    const all = (parsed(said) as { id: number; result?: object; error?: object }[]).sort((a, b) => a.id - b.id);
    assert.deepEqual(all.map(({ id }) => id), asked.map((_, n) => n), kind);
    assert.deepEqual(all.filter(({ error }) => error).map(({ error }) => error), Array(3).fill({ code: -32000, message: TOO_LARGE }), kind);
    // As long as they are alone, and in the same words.
    for (const { id, result } of all) if (id >= 1 && id <= 5 && result) assert.deepEqual(result, parsed(alone[0]!).result, kind);
    for (const [id, one] of short) assert.deepEqual(all[id]!.result, one, `${kind}: ${id}`);
  }
  assert.deepEqual(answersOf(several[1]!), [1, 1, 1, ...Array(3).fill(TOO_LARGE), 1, 1]);

  // This one is over the bound, and the only request of a post is answered all the same.
  outputs(it, noText);
  const longest = await atBoth(whole(1), '10.2.0.3');
  t.diagnostic(`an output of ${16 * PART} bytes: ${alone[1]!.body.length} bytes in the answer, and ${longest[1]!.body.length} if none of it is UTF-8`);
  assert.ok(longest[1]!.body.length > POST && parsed(longest[1]!).result.isError === undefined);
  assert.deepEqual(parsed(longest[1]!), parsed(longest[0]!));
  const single = await atBoth([whole(1)], '10.2.0.6');
  for (const one of single) assert.deepEqual([one.status, [parsed(one)].flat()], [200, [parsed(longest[0]!)]]);
  for (const one of await atBoth([whole(1), list(2)], '10.2.0.4')) {
    const all = (parsed(one) as { id: number; result?: object; error?: object }[]).sort((a, b) => a.id - b.id);
    assert.deepEqual([all.map(({ id }) => id), all[0]!.error, all[1]!.result !== undefined], [[1, 2], { code: -32000, message: TOO_LARGE }, true]);
  }
  // It is alone by its messages, also those that get no answer.
  for (const one of await atBoth([whole(1), { jsonrpc: '2.0', method: 'notifications/a' }], '10.2.0.5')) assert.deepEqual([parsed(one)].flat().map(({ error }) => error), [{ code: -32000, message: TOO_LARGE }]);
});

test('no grant is made for a pitch whose token would have no room in the answer', { skip, timeout: 300_000 }, async () => {
  const it = await town();
  const pitch = (id: number, name: string): object => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'charter_grant_pitch', arguments: { name, pitch: 'A small shop.', sshKeys: [keyOf(id)] } } });
  // Two outputs and some lists leave less than 41 KB of the 2 MiB.
  const said = await say(it, [whole(0), whole(1), ...Array.from({ length: 25 }, (_, n) => list(n + 2)), pitch(50, 'late'), pitch(51, 'later')], '10.8.0.1');
  assert.deepEqual(answersOf(said).slice(-2), [TOO_LARGE, TOO_LARGE]);
  assert.deepEqual(answersOf(await say(it, [pitch(52, 'soon'), whole(1)], '10.8.0.2')), [1, 1]);
  assert.deepEqual(['late', 'soon'].map((name) => readFileSync(join(it.doors[0]!.dataDir, GRANTS), 'utf8').includes(`"${name}`)), [false, true]);
});

test('as many clients at once as have a place, who each ask for two whole outputs, and are slow to read: what is given is bounded, and there is room again after it', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  assert.equal((await say(it, whole(1), '10.3.0.1')).status, 200);
  const two = [1, 2].map(whole);
  assert.deepEqual((await atOnce(t, it, Array(PLACES).fill(two), (n) => `10.4.0.${n}`, PAID)).flatMap(answersOf), Array(2 * PLACES).fill(1));
  // One for each, and then clients who leave with nothing read.
  for (const { body } of await atOnce(t, it, Array(PLACES).fill(whole(1)), (n) => `10.5.0.${n}`, PAID + 1)) assert.ok(body.length > 900_000, body.slice(0, 200));
  // The same with the longest that was made. Together they would have more than all may.
  outputs(it, noText);
  const longest = await atOnce(t, it, Array(PLACES).fill(whole(1)), (n) => `10.5.1.${n}`, PAID + 2);
  for (const { body } of longest) assert.ok(body.length > POST || JSON.parse(body).error.message === BUSY, body.slice(0, 200));
  const given = longest.filter(({ body }) => body.length > POST).length;
  t.diagnostic(`${given} of ${PLACES} were given`);
  assert.ok(given >= 5 && given <= ALL / POST && given < PLACES, String(given));
  outputs(it, units);
  const gone = Array.from({ length: PLACES }, (_, n) => new Slow(it, two, `10.6.0.${n}`));
  await sleep(1500);
  for (const { socket } of gone) socket.destroy();
  await sleep(3000);
  assert.deepEqual(answersOf(await say(it, two, '10.7.0.1')), [1, 1]);
});

/** Reads so many bytes in a second, with a small buffer of Linux, which Node can't ask for: until the connection ends, or 60 seconds. Says how many bytes came, and after how many seconds it ended. */
const DRIPS = `
import socket, sys, threading, time
host, port, body, count, rate = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
def one(n):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 16384)
    s.connect((host, port))
    s.sendall(f'POST /mcp HTTP/1.1\\r\\nHost: a\\r\\nConnection: close\\r\\nContent-Type: application/json\\r\\nAccept: application/json, text/event-stream\\r\\nX-Forwarded-For: 10.9.0.{n}\\r\\nContent-Length: {len(body)}\\r\\n\\r\\n{body}'.encode())
    began, got = time.time(), 0
    while time.time() - began < 60:
        try: part = s.recv(rate // 4)
        except OSError: break
        if not part: break
        got += len(part)
        time.sleep(max(0, began + got / rate - time.time()))
    print(got, round(time.time() - began), flush=True)
for n in range(count):
    threading.Thread(target=one, args=(n,)).start(); time.sleep(0.05)
`;

test('a client has 30 seconds for the whole answer, also one that goes on reading, and its room is free then', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  const two = [1, 2].map(whole);
  const { hostname, port } = new URL(it.doors[0]!.url);
  const child = spawn('python3', ['-c', DRIPS, hostname, port, JSON.stringify(two), '30', '32768'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  let said = '';
  child.stdout.on('data', (part) => { said += part; });
  await sleep(6000);
  // They still have every place.
  assert.equal((await say(it, two, '10.9.1.1')).status, 503);
  await sleep(28_000);
  assert.deepEqual(answersOf(await say(it, two, '10.9.1.2')), [1, 1], 'there is room again');
  await closed;
  const all = said.trim().split('\n').map((line) => line.split(' ').map(Number) as [number, number]);
  t.diagnostic(all.map(([got, after]) => `${got} in ${after} s`).join(', '));
  const cut = all.filter(([got]) => got > 100_000);
  assert.ok(cut.length >= 15 && cut.every(([got, after]) => got < 1_500_000 && after >= 28 && after < 45), JSON.stringify(all));
});

test('the time for the whole answer ends also for one who takes each piece of it at once', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  const door = it.doors[0]!;
  // 4 seconds in the place of the 30. At that rate a piece of 64 KB takes a fifth of a second, and all of them 7 seconds.
  door.args = testLimits({ takenMs: 4000 });
  await door.stop();
  await door.start();
  outputs(it, noText);
  const { hostname, port } = new URL(it.doors[0]!.url);
  const child = spawn('python3', ['-c', DRIPS, hostname, port, JSON.stringify(whole(1)), '3', '320000'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let said = '';
  child.stdout.on('data', (part) => { said += part; });
  await once(child, 'close');
  const all = said.trim().split('\n').map((line) => line.split(' ').map(Number) as [number, number]);
  t.diagnostic(all.map(([got, after]) => `${got} in ${after} s`).join(', '));
  // The last that Linux had taken by then still comes.
  assert.ok(all.length === 3 && all.every(([got, after]) => got > 1_000_000 && got < 1_900_000 && after >= 3 && after < 7), JSON.stringify(all));
});

/** A first request with so many capabilities of another form. */
const begins = (id: unknown, names: string[]): object => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '1', capabilities: { experimental: Object.fromEntries(names.map((name) => [name, 0])) }, clientInfo: { name: 'a', version: '1' } } });
const short = (count: number): string[] => Array.from({ length: count }, (_, n) => n.toString(36));

test('a request with 4,080 things wrong gets a short error, also as many at once as have a place, who are slow to read', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  const body = begins(1, short(4080));
  const alone = await say(it, body, '10.10.0.1');
  t.diagnostic(`${JSON.stringify(body).length} bytes, answered with ${alone.body.length}`);
  assert.match(JSON.parse(alone.body).error.message, /\n\[cut: 4060 more issues\]$/);
  assert.ok(alone.body.length < 5000, String(alone.body.length));
  // What such a post takes in any case: its values, read. Each has 4,096 of them at the most.
  const same = { ...(body as object), method: 'ping' };
  const other = await town();
  for (const said of await atOnce(t, other, Array(PLACES).fill(same), (n) => `10.10.2.${n}`, PAID)) assert.equal(said.body, '{"result":{},"jsonrpc":"2.0","id":1}');
  for (const said of await atOnce(t, it, Array(PLACES).fill(body), (n) => `10.10.1.${n}`, PAID)) assert.equal(said.body, alone.body);
  assert.ok(mib(it, 'VmHWM') - mib(other, 'VmHWM') < 24, `${mib(it, 'VmHWM') - mib(other, 'VmHWM')} MiB more than for a ping`);
});

test('errors take room as results do: in a post, and in all at once', { skip, timeout: 300_000 }, async (t) => {
  const it = await town();
  // The longest error that a post can get: each of these characters is two bytes of the post, and four of the answer.
  const longest = await say(it, begins(1, ['\\'.repeat(16_200)]), '10.11.0.1');
  t.diagnostic(`the longest error: ${longest.body.length} bytes`);
  assert.ok(longest.body.length > 64_000 && longest.body.length < 70_000, String(longest.body.length));
  const errors = (from: number, count: number): object[] => Array.from({ length: count }, (_, n) => begins(from + n, short(20)));
  const all = JSON.parse((await say(it, errors(0, 80), '10.11.0.2')).body) as Array<{ error: { code: number } }>;
  assert.deepEqual(all.map(({ error }) => error.code), Array(80).fill(-32603));
  // Two outputs and some lists leave room for a few of them.
  const said = JSON.parse((await say(it, [whole(0), whole(1), ...Array.from({ length: 10 }, (_, n) => list(n + 2)), ...errors(20, 60)], '10.11.0.3')).body) as Array<{ id: number; error?: { code: number; message: string } }>;
  const codes = said.slice(12).map(({ error }) => error!.code);
  const given = codes.indexOf(-32000);
  assert.ok(given > 0 && given < 60, JSON.stringify(codes));
  assert.deepEqual(codes, [...Array(given).fill(-32603), ...Array(60 - given).fill(-32000)]);
  assert.ok(said.slice(12 + given).every(({ error }) => error!.message === TOO_LARGE));
  // 14 of the longest outputs leave room for a part of those of two posts.
  outputs(it, noText);
  const held = Array.from({ length: 14 }, (_, n) => new Slow(it, whole(1), `10.11.2.${n}`));
  await sleep(4000);
  const others = await atOnce(t, it, Array(2).fill(errors(0, 95)), (n) => `10.11.1.${n}`, PAID);
  const words = others.flatMap(({ body }) => (JSON.parse(body) as Array<{ error: { code: number; message: string } }>).map(({ error }) => error)).filter(({ code }) => code === -32000);
  t.diagnostic(`${words.length} of ${2 * 95} had no room`);
  assert.ok(words.length > 10 && words.length < 180 && words.every(({ message }) => message === BUSY));
  for (const one of held) { const { body } = await one.read(); assert.ok(body.length > POST, body.slice(0, 300)); }
});

test('a post that is past its own bound is told so, also when there is little room for all', { skip, timeout: 300_000 }, async () => {
  const it = await town();
  assert.equal((await say(it, whole(1), '10.12.0.2')).status, 200);
  outputs(it, noText);
  const held = Array.from({ length: 13 }, (_, n) => new Slow(it, whole(1), `10.12.1.${n}`));
  held.push(new Slow(it, Array.from({ length: 50 }, (_, id) => list(id)), '10.12.2.1'));
  await sleep(4000);
  outputs(it, units);
  assert.deepEqual(answersOf(await say(it, [1, 2, 3].map(whole), '10.12.0.1')), [1, 1, TOO_LARGE]);
  for (const one of held) { const { body } = await one.read(); assert.ok(body.length > 400_000, body.slice(0, 300)); }
});

test('what waits for a host holds no room', { skip, timeout: 300_000 }, async () => {
  const jobs = Array.from({ length: 3 }, (): Opened => ({ ticks: 1, more: { homeId: undefined }, host: { homeId: undefined, state: 'done', outputParts: 16 } }));
  const it = await both({ doors: ['rattle'], files: (it) => homes(it, [jobs[0]!, ...jobs]) });
  outputs(it, noText);
  // Its lease is over, so nobody asks its host again.
  assert.ok((await say(it, whole(1), '10.13.2.1')).body.length > 900_000);
  for (let n = 0; n < 3; n++) it.hosts[0]!.next('hang', ({ path }) => path.includes('/output/'));
  const waits = Array.from({ length: 3 }, (_, n) => new Slow(it, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'charter_lease', arguments: { leaseId: idOf(n + 1) } } }, `10.13.0.${n}`));
  await sleep(1500);
  await inTime(() => assert.equal(it.hosts[0]!.calls.filter(({ path }) => path.includes('/output/')).length, 3));
  // With the room of three more there would be none for the last of these.
  const held = Array.from({ length: 13 }, (_, n) => new Slow(it, whole(1), `10.13.1.${n}`));
  await sleep(4000);
  for (const one of held) { const { body } = await one.read(); assert.ok(body.length > POST, body.slice(0, 300)); }
  for (const { socket } of waits) socket.destroy();
});
