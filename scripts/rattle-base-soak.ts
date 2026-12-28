// A long run of base-serve (rattle/serve) under load. Fifty clients call it without a pause: nine calls in ten are right, and the
// tenth is one that a hostile client could make. Beside them, each second one file is replaced, one record is added to another,
// and one client stalls. base-serve has to run already, and nothing else of that name:
//
//   base-serve keep <folder> <port>
//   node --import tsx scripts/rattle-base-soak.ts <folder> <port> <seconds> [seed]
//
// What is compared byte for byte: the answer to each right call, to each save and record, and to those hostile calls that have one
// right answer, which are the refusals, the large body and the body with a byte in each chunk. Half of the hostile calls have none:
//   - a damaged call (35 in 100) may be right all the same. Each of its answers has to be whole and one that base-serve can give,
//     nothing may follow a refusal, and the connection has to close. Whether it is the answer to what was sent is not looked at.
//   - a client that leaves while it is answered (5 in 200) has to have got the start of the right answers.
//   - a client that leaves in the middle of a request (25 in 200) gets no answer, and nothing is looked at.
//
// It writes a line of JSON for each minute, and a last one that says whether the run passed and why not. For that, no answer was
// wrong, the process is the one it was, each record whose call was answered is in the file once, the saved file is the last one
// sent, memory, threads and open files in the last minute are within 10% of the sixth, and no minute had less than half of the right
// calls of the sixth. A run of less than seven minutes has no last minute after the sixth, so it does not look at these four, and
// says so. It takes whole minutes only. It ends with 1 if it did not pass.
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { seeded } from '../src/door/test-core.js';
import { BAD_CHUNKS } from '../src/rattle-base/bad-chunks.js';

const CLIENTS = 50;
const WARM_UP = 5;
/** The limits that base-serve has when it is given none, and how much later than these it may close. */
const [HEAD_MS, BODY_MS, SLACK] = [10_000, 30_000, 4_000];
const BODY = 163_840;
/** After so many requests it closes a connection, and says so in the last answer. */
const REQUESTS = 1_000;

const [folder, port, seconds, seed = Date.now() % 1_000_000] = [process.argv[2]!, ...process.argv.slice(3).map(Number)] as [string, number, number, number?];
if (!folder || !port || !(seconds > 0) || seconds % 60 !== 0) throw new Error('rattle-base-soak <folder> <port> <seconds, in whole minutes> [seed]');
const below = seeded(seed);
const pick = <T>(from: T[]): T => from[below(from.length)]!;
const x = (n: number): string => 'x'.repeat(n);

// ---- What is sent, and what has to come back. Bytes are held as latin1.

const bytes = (text: string): string => Buffer.from(text).toString('latin1');
function answer(status: number, body: string, { closes = false, isHead = false } = {}): string {
  return `HTTP/1.1 ${status} \r\nContent-Type: application/json; charset=utf-8\r\n${closes ? 'Connection: close\r\n' : ''}Content-Length: ${body.length}\r\n\r\n${isHead ? '' : body}`;
}
/** The same answer, on a connection that then closes. */
const closing = (wanted: string): string => wanted.replace('\r\nContent-Length: ', '\r\nConnection: close\r\nContent-Length: ');
const refusal = (status: number): string => answer(status, '{"error":"bad_request"}', { closes: true });
const head = (...lines: string[]): string => [...lines, '', ''].join('\r\n');
const HEALTH = head('GET /v1/health HTTP/1.1', 'Host: a');
const post = (path: string, body: string): string => head(`POST ${path} HTTP/1.1`, 'Host: a', `Content-Length: ${body.length}`) + body;
const CHUNKED = head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: chunked');
const chunked = (parts: string[]): string => CHUNKED + [...parts, ''].map((it) => `${it.length.toString(16)}\r\n${it}\r\n`).join('');

let next = 0;
/** JSON that no other call has, so that an answer meant for another client is seen. */
function json(): string {
  const length = below(100) ? below(2_000) : below(150_000);
  return bytes(JSON.stringify({ n: next++, list: [below(1_000), null, true, -1], text: x(length), more: { 'a "key"': 'caf\u00e9 \u{1f980}\n' } }));
}
/** A right call, and its answer. */
function right(): [sent: string, wanted: string] {
  const kind = below(10);
  if (kind < 3) return [HEALTH, answer(200, '{"ok":true}')];
  if (kind === 3) return [head('HEAD /v1/health?a=b HTTP/1.1', 'Host: a'), answer(200, '{"ok":true}', { isHead: true })];
  if (kind === 4) return [head(`GET /no/${below(1_000)} HTTP/1.1`, 'Host: a'), answer(404, '{"error":"not_found"}')];
  const body = json();
  if (kind > 5) return [post('/echo', body), answer(200, body)];
  const at = 1 + below(body.length - 1);
  return [chunked([body.slice(0, at), body.slice(at)]), answer(200, body)];
}

const REFUSED: Array<[sent: string, status: number]> = [
  [head('GET /v1/health HTTP/1.1'), 400],
  [head('GET /v1/health HTTP/1.1', 'Host: a', 'host: a'), 400],
  [head('GET /v1/health HTTP/2.0', 'Host: a'), 400],
  [head('GET /v1/health HTTP/1.1', 'Host: a', 'a : b'), 400],
  [head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: 1', 'Content-Length: 1'), 400],
  [head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: 5', 'Transfer-Encoding: chunked'), 400],
  [head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: gzip, chunked'), 400],
  [`GET /v1/health HTTP/1.1\r\nHost: a\r\na: ${x(16_384)}`, 400],
  [head('POST /echo HTTP/1.1', 'Host: a', `Content-Length: ${BODY + 1}`), 413],
  [`${CHUNKED}${(BODY + 1).toString(16)}\r\n`, 413],
  ...BAD_CHUNKS.flatMap(([sent, name]): Array<[string, number]> => (name === null ? [] : [[CHUNKED + sent, name === 'TooLong' ? 413 : 400]])),
];
/** So long that some of it is not read when the answer is sent. */
const LARGE = post('/echo', x(900_000));
const CONTINUE = 'HTTP/1.1 100 Continue\r\n\r\n';
const PARTS = ['\r\n', '\r\n\r\n', '\n', '\r', '\0', ' ', ':', ',', '0', 'fffffff', 'HTTP/1.0', 'Host: a\r\n', 'Content-Length: 5\r\n', 'Transfer-Encoding: chunked\r\n', 'Connection: close\r\n', 'Expect: 100-continue\r\n'];
const noise = (length: number): string => Array.from({ length }, () => String.fromCharCode(below(256))).join('');
/** Some right calls with a few bytes changed, or nothing but noise. */
function damaged(): string {
  if (!below(4)) return noise(1 + below(600));
  let text = Array.from({ length: 1 + below(4) }, () => pick([() => HEALTH, () => post('/echo', `[${below(1_000)}]`), () => chunked(['[1', ',2]']), () => post('/echo', noise(below(50)))])()).join('');
  for (let n = 1 + below(4); n > 0; n--) {
    const at = below(text.length);
    text = text.slice(0, at) + pick([() => noise(1 + below(3)), () => pick(PARTS), () => ''])() + text.slice(at + below(4));
  }
  return text;
}

// ---- The clients

class Client {
  text = '';
  isClosed = false;
  /** How many right calls it has made. */
  calls = 0;
  private wake: () => void = () => {};
  private constructor(readonly socket: Socket) {
    socket.setNoDelay(true).setEncoding('latin1');
    socket.on('data', (part: string) => { this.text += part; this.wake(); });
    socket.on('error', () => {});
    socket.on('close', () => { this.isClosed = true; this.wake(); });
  }
  /** From one of many addresses, since one runs out of ports. */
  static async open(): Promise<Client> {
    const socket = connect({ port, host: '127.0.0.1', localAddress: `127.0.${1 + below(200)}.${1 + below(250)}` });
    await once(socket, 'connect');
    return new Client(socket);
  }
  send(text: string): this {
    this.socket.write(text, 'latin1');
    return this;
  }
  /** Waits for so many bytes, or for the close, and says whether they came in time. */
  async until(length: number, ms: number): Promise<boolean> {
    const end = performance.now() + ms;
    const timer = setTimeout(() => this.wake(), ms + 1);
    while (this.text.length < length && !this.isClosed && performance.now() < end) await new Promise<void>((done) => { this.wake = done; });
    clearTimeout(timer);
    return this.text.length >= length;
  }
}

const total = { calls: 0, hostile: 0, wrong: 0, records: 0, saves: 0, stalls: 0, closes: 0 };
const examples: string[] = [];
function wrong(what: string, sent: string, got: string): void {
  total.wrong++;
  if (examples.length < 20) examples.push(JSON.stringify({ at: new Date().toISOString(), what, sent: sent.slice(0, 600), sentLength: sent.length, got: got.slice(0, 600), gotLength: got.length }));
}
/** The time of each right call of this minute, in hundredths of a millisecond, by how many took it. The last place is for longer ones. */
const times = new Uint32Array(100_001);
let longest = 0;

async function hostile(): Promise<void> {
  const client = await Client.open();
  const kind = below(40);
  if (kind === 0) {
    // It leaves while it is being answered.
    const body = `["${x(150_000)}"]`;
    const sent = post('/echo', body).repeat(5);
    client.send(sent);
    await client.until(1, SLACK);
    client.socket.resetAndDestroy();
    if (client.text === '' || !answer(200, body).repeat(5).startsWith(client.text)) wrong('a client that left while it was answered', sent, client.text);
  } else if (kind < 6) {
    // It leaves in the middle of a request.
    const [sent] = right();
    client.send(sent.slice(0, below(sent.length)));
    await new Promise((done) => setImmediate(done));
    if (below(2)) client.socket.resetAndDestroy(); else client.socket.destroy();
  } else if (kind < 20) {
    const sent = damaged();
    client.socket.end(Buffer.from(sent, 'latin1'));
    if (!(await closed(client))) return wrong('a damaged call was not closed', sent, client.text);
    if (!areAnswers(client.text)) wrong('a damaged call', sent, client.text);
  } else if (kind === 20) {
    client.send(LARGE);
    if (!(await closed(client)) || client.text !== refusal(413)) wrong('a large body', LARGE, client.text);
  } else if (kind < 24) {
    // A byte in each chunk, which is right.
    const body = `[${below(1_000_000)}${',1'.repeat(below(1_000))}]`;
    const sent = chunked([...body]);
    client.send(sent);
    const wanted = answer(200, body);
    if (!(await client.until(wanted.length, SLACK)) || client.text !== wanted) wrong('a byte in each chunk', sent, client.text);
    client.socket.destroy();
  } else {
    // A right call first, on the same connection.
    const [sent, status] = pick(REFUSED);
    const cut = below(sent.length + 1);
    client.send(HEALTH + sent.slice(0, cut));
    if (below(2)) await new Promise((done) => setImmediate(done));
    client.send(sent.slice(cut));
    if (!(await closed(client)) || client.text !== answer(200, '{"ok":true}') + refusal(status)) wrong(`a refusal, ${status}`, sent, client.text);
  }
}
/** Whether this is nothing but answers that base-serve gives to calls that are no `HEAD`, each whole, and none after one that closes. */
function areAnswers(text: string): boolean {
  while (text !== '') {
    if (text.startsWith(CONTINUE)) { text = text.slice(CONTINUE.length); continue; }
    const [first, status, closes, length] = /^HTTP\/1\.1 (200|400|404|413) \r\nContent-Type: application\/json; charset=utf-8\r\n(Connection: close\r\n)?Content-Length: (\d+)\r\n\r\n/.exec(text) ?? [];
    if (first === undefined) return false;
    const body = text.slice(first.length, first.length + Number(length));
    if (body.length !== Number(length) || (status === '200' ? !isJson(body) : body !== (status === '404' ? '{"error":"not_found"}' : '{"error":"bad_request"}'))) return false;
    text = text.slice(first.length + body.length);
    if (closes ? text !== '' : status === '413') return false;
  }
  return true;
}
async function closed(client: Client): Promise<boolean> {
  await client.until(Infinity, SLACK);
  client.socket.destroy();
  return client.isClosed;
}
function isJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

let isOver = false;
async function client(): Promise<void> {
  let kept: Client | undefined;
  while (!isOver) {
    try {
      if (!below(10)) {
        total.hostile++;
        await hostile();
        continue;
      }
      kept ??= await Client.open();
      const isLast = ++kept.calls === REQUESTS;
      const [sent, usual] = right();
      const wanted = isLast ? closing(usual) : usual;
      const started = performance.now();
      const isWhole = await kept.send(sent).until(wanted.length, SLACK);
      const ms = performance.now() - started;
      total.calls++;
      times[Math.min(times.length - 1, Math.round(ms * 100))]!++;
      longest = Math.max(longest, ms);
      if (isWhole && kept.text === wanted && (!isLast || (await closed(kept)))) {
        kept.text = '';
        if (isLast) { total.closes++; kept = undefined; }
      } else {
        wrong('a right call', sent, kept.text);
        kept.socket.destroy();
        kept = undefined;
      }
    } catch (error) {
      wrong(`a client failed: ${String(error)}`, '', '');
      await sleep(100);
    }
  }
  kept?.socket.destroy();
}

/** It says a part of a head, or of a body a byte a second, and has to be closed with no answer when the limit is met. */
async function stall(isBody: boolean): Promise<void> {
  const started = performance.now();
  const it = await Client.open();
  it.send(isBody ? head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: 1000') : 'GET /v1');
  const timer = isBody ? setInterval(() => it.send('1'), 1_000) : undefined;
  const limit = isBody ? BODY_MS : HEAD_MS;
  await it.until(Infinity, limit + SLACK);
  clearInterval(timer);
  const ms = performance.now() - started;
  total.stalls++;
  if (!it.isClosed || it.text !== '' || ms < limit) wrong(`a stalled ${isBody ? 'body' : 'head'}, after ${Math.round(ms)} ms`, '', it.text);
  it.socket.destroy();
}

// ---- The files

const SAVED = join(folder, 'saved.json');
const RECORDS = join(folder, 'records.jsonl');
const OK = answer(200, '{"ok":true}');
/** What each run calls its records, as the file may have those of others. */
const run = `${seed}-${Date.now()}`;
const done: number[] = [];
let saved = '';

/** Sends one value to save and one record, at once, and looks at the file that was saved. */
async function keep(id: number): Promise<void> {
  const value = JSON.stringify({ run, id, text: x(below(5_000)) });
  const record = JSON.stringify({ run, id, text: x(200 + below(800)) });
  const [first, second] = [await Client.open(), await Client.open()];
  first.send(post('/saved', value));
  second.send(post('/records', record));
  await Promise.all([first.until(OK.length, SLACK), second.until(OK.length, SLACK)]);
  if (first.text === OK) { saved = value; total.saves++; } else wrong('a save', value, first.text);
  if (second.text === OK) { done.push(id); total.records++; } else wrong('a record', record, second.text);
  const file = readFileSync(SAVED, 'utf8');
  if (first.text === OK && file !== value) wrong('the saved file is another', value, file);
  first.socket.destroy();
  second.socket.destroy();
}

/** What is wrong with the files, at the end. */
function lookAtFiles(): string[] {
  const bad: string[] = [];
  if (readFileSync(SAVED, 'utf8') !== saved) bad.push('the saved file is not the last one that was sent');
  const lines = readFileSync(RECORDS, 'utf8').split('\n');
  if (lines.pop() !== '') bad.push('the last record is torn');
  const seen = new Map<number, number>();
  for (const line of lines) {
    if (!isJson(line)) { bad.push(`a line is not JSON: ${line.slice(0, 200)}`); continue; }
    const it = JSON.parse(line) as { run: string; id: number };
    if (it.run === run) seen.set(it.id, (seen.get(it.id) ?? 0) + 1);
  }
  const lost = done.filter((id) => seen.get(id) !== 1);
  if (lost.length) bad.push(`${lost.length} records that were answered are not in the file once: ${lost.slice(0, 20).join()}`);
  return bad;
}

// ---- The process

type Process = { pid: number; started: string };
/** The one process that is called base-serve, and when Linux started it, which no other with its number has. */
function find(): Process {
  const found = readdirSync('/proc').filter((it) => /^\d+$/.test(it)).flatMap((pid) => {
    try { return readFileSync(`/proc/${pid}/comm`, 'utf8') === 'base-serve\n' ? [Number(pid)] : []; } catch { return []; }
  });
  if (found.length !== 1) throw new Error(`${found.length} processes are called base-serve`);
  return { pid: found[0]!, started: stat(found[0]!)[19]! };
}
const stat = (pid: number): string[] => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' ');
type Use = { kib: number; threads: number; files: number };
function use(pid: number): Use {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const field = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
  return { kib: field('VmRSS'), threads: field('Threads'), files: readdirSync(`/proc/${pid}/fd`).length };
}
/** Of user and system together, in seconds. */
const cpu = (pid: number): number => (Number(stat(pid)[11]) + Number(stat(pid)[12])) / 100;

const KEYS = ['kib', 'threads', 'files'] as const;
const median = (of: number[]): number => [...of].sort((a, b) => a - b)[of.length >> 1]!;
const perKey = (of: (key: (typeof KEYS)[number]) => number): Use => Object.fromEntries(KEYS.map((key) => [key, of(key)])) as Use;

const server = find();
const before = use(server.pid);
console.log(JSON.stringify({ started: new Date().toISOString(), seed, seconds, clients: CLIENTS, pid: server.pid, before }));

const clients = Array.from({ length: CLIENTS }, () => client());
const beside: Array<Promise<void>> = [];
const minutes: Array<{ calls: number; median: Use }> = [];
let samples: Use[] = [];
let last = { ...total, cpu: cpu(server.pid), at: performance.now() };
let isSame = true;
const start = performance.now();
/** A `keep` that is slow makes the next wait, so that the last one to be answered is the last one that was sent. */
let keeping = Promise.resolve();

for (let second = 1; second <= seconds; second++) {
  const failed = (error: unknown): void => wrong(`beside the clients: ${String(error)}`, '', '');
  keeping = keeping.then(() => keep(second)).catch(failed);
  // They go on to the end, so that the last minute has as many as the others, and are waited for after it.
  beside.push(stall(second % 2 === 0).catch(failed));
  await sleep(Math.max(0, start + second * 1_000 - performance.now()));
  try {
    const now = find();
    if (now.pid !== server.pid || now.started !== server.started) throw new Error('it is another process');
    samples.push(use(server.pid));
  } catch (error) {
    wrong(`the process: ${String(error)}`, '', '');
    isSame = false;
    break;
  }
  if (second % 60) continue;
  const count = times.reduce((sum, it) => sum + it, 0);
  let [left, p99] = [Math.floor(count / 100), times.length - 1];
  while (p99 > 0 && (left -= times[p99]!) >= 0) p99--;
  const minute = { median: perKey((key) => median(samples.map((it) => it[key]))), most: perKey((key) => Math.max(...samples.map((it) => it[key]))) };
  const took = (performance.now() - last.at) / 1_000;
  console.log(JSON.stringify({
    second, calls: total.calls - last.calls, hostile: total.hostile - last.hostile, wrong: total.wrong - last.wrong, records: total.records - last.records,
    p99ms: p99 / 100, longestMs: Math.round(longest * 100) / 100, cpus: Math.round(((cpu(server.pid) - last.cpu) / took) * 100) / 100, ...minute,
  }));
  minutes.push({ calls: total.calls - last.calls, ...minute });
  samples = [];
  times.fill(0);
  longest = 0;
  last = { ...total, cpu: cpu(server.pid), at: performance.now() };
}

isOver = true;
await Promise.all([...clients, ...beside, keeping]);
const reasons = isSame ? lookAtFiles() : ['the process ended or changed'];
if (total.wrong) reasons.push(`${total.wrong} were wrong`);
let flat: Record<string, unknown> | string = 'not looked at, since the run was too short';
if (isSame) {
  // Once nobody is connected there is one thread, and the files are those of the start.
  for (const until = performance.now() + 5_000; use(server.pid).threads > 1 && performance.now() < until;) await sleep(50);
  const after = use(server.pid);
  if (after.threads !== before.threads || after.files !== before.files) reasons.push('threads or files are left when nobody is connected');
  const [then, end] = [minutes[WARM_UP], minutes.at(-1)!];
  if (then && minutes.length > WARM_UP + 1) {
    const ratio = Object.fromEntries(KEYS.map((key) => [key, Math.round((end.median[key] / then.median[key]) * 1_000) / 1_000]));
    flat = { sixthMinute: then.median, lastMinute: end.median, ratio };
    for (const [key, it] of Object.entries(ratio)) if (it < 0.9 || it > 1.1) reasons.push(`${key} is ${it} times what it was in the sixth minute`);
    const slow = minutes.flatMap((it, i) => (it.calls < then.calls / 2 ? [i + 1] : []));
    if (slow.length) reasons.push(`fewer than half of the sixth minute's right calls were made in minute ${slow.slice(0, 20).join()}`);
  }
  console.log(JSON.stringify({ nobodyConnected: after, before }));
}
for (const it of examples) console.log(it);
console.log(JSON.stringify({ ended: new Date().toISOString(), passed: reasons.length === 0, reasons, ...total, pid: server.pid, sameProcess: isSame, flat }));
process.exit(reasons.length === 0 ? 0 : 1);
