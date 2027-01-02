import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { METHODS, createServer, get as fetch, type IncomingMessage } from 'node:http';
import { connect, createServer as listen, type AddressInfo } from 'node:net';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { BAD_CHUNKS } from './bad-chunks.js';
import { ask } from './check.js';

const skip = coreRunsHere();

type Header = [name: string, value: string];
type Head = { method: string; target: string; headers: Header[]; length: number | 'chunked' | null };
type Below = (n: number) => number;

const bytes = (text: string): Buffer => Buffer.from(text, 'latin1');
const pick = <T>(below: Below, from: ArrayLike<T>): T => from[below(from.length)]!;
const many = (below: Below, count: number, one: () => string): string => Array.from({ length: count }, one).join('');

/** What Rattle makes of each question, as text, or the name of its refusal after a `!`. */
async function asked(op: string, questions: Uint8Array[]): Promise<string[]> {
  const answers = await ask(questions.map((q) => ({ op, bytes: q })));
  return answers.map((a) => (a.ok ? '' : '!') + a.bytes.toString('latin1'));
}
const readsRequests = (heads: string[]): Promise<string[]> => asked('q', heads.map(bytes));
const readsResponses = (heads: string[]): Promise<string[]> => asked('p', heads.map(bytes));
const writes = (heads: unknown[]): Promise<string[]> => asked('w', heads.map((head) => Buffer.from(JSON.stringify(head))));

/** A request of these header lines. */
const get = (...lines: string[]): string => ['GET / HTTP/1.1', ...lines, '', ''].join('\r\n');

const chunksQuestion = (body: Uint8Array, limit: number): Buffer => {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(limit);
  return Buffer.concat([head, body]);
};
/** What `unchunk` makes of each: the body and how many bytes it took, null if it has not all come, or a refusal's name. */
async function unchunks(bodies: Array<[body: Uint8Array | string, limit: number]>): Promise<Array<{ body: string; used: number } | null | string>> {
  const answers = await ask(bodies.map(([body, limit]) => ({ op: 'c', bytes: chunksQuestion(typeof body === 'string' ? bytes(body) : body, limit) })));
  return answers.map(({ ok, bytes: b }) => (!ok ? b.toString() : b.length === 0 ? null : { body: b.toString('latin1', 4), used: b.readUInt32LE(0) }));
}

/** `whole` once the body has ended. */
type Seen = Omit<Head, 'length'> & { body: string; whole: boolean };
/**
 * What a `node:http` server on loopback reads in each stream, one connection for each: its requests, and whether it refused
 * what came next. It is asked for its parser's view alone, so a request with no Host is taken.
 */
async function nodeReads(streams: string[]): Promise<Array<{ seen: Seen[]; refused: boolean }>> {
  const byPort = new Map<number, { seen: Seen[]; refused: boolean }>();
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    const headers = Array.from({ length: req.rawHeaders.length / 2 }, (_, i): Header => [req.rawHeaders[2 * i]!.toLowerCase(), req.rawHeaders[2 * i + 1]!]);
    const it: Seen = { method: req.method!, target: req.url!, headers, body: '', whole: false };
    byPort.get(req.socket.remotePort!)!.seen.push(it);
    req.setEncoding('latin1').on('data', (part: string) => { it.body += part; });
    req.on('end', () => { it.whole = true; res.end(); });
  });
  server.on('clientError', (_, socket) => {
    const it = byPort.get((socket as unknown as { remotePort: number }).remotePort);
    if (it) it.refused = true;
    socket.destroy();
  });
  server.on('connection', (socket) => byPort.set(socket.remotePort!, { seen: [], refused: false }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const results: Array<{ seen: Seen[]; refused: boolean }> = [];
  const one = async (i: number): Promise<void> => {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    const mine = socket.localPort!;
    socket.on('error', () => {});
    socket.resume().end(bytes(streams[i]!));
    if (!socket.closed) await new Promise((done) => socket.once('close', done));
    results[i] = byPort.get(mine)!;
  };
  let next = 0;
  await Promise.all(Array.from({ length: 50 }, async () => { while (next < streams.length) await one(next++); }));
  server.close();
  return results;
}

type SeenResponse = { status: number; headers: Header[]; body: string; whole: boolean };
/** What the client of `node:http` reads in each stream, which ends with its connection. Undefined if it refuses the head. */
async function nodeReadsResponses(streams: string[]): Promise<Array<SeenResponse | undefined>> {
  const server = listen((socket) => {
    socket.on('error', () => {});
    socket.once('data', (asks: Buffer) => socket.end(bytes(streams[Number(/^GET \/(\d+) /.exec(asks.toString())![1])]!)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const one = (i: number): Promise<SeenResponse | undefined> => new Promise((resolve) => {
    let it: SeenResponse | undefined;
    const see = ({ statusCode, rawHeaders }: Pick<IncomingMessage, 'statusCode' | 'rawHeaders'>): SeenResponse => ({
      status: statusCode!, headers: Array.from({ length: rawHeaders.length / 2 }, (_, k): Header => [rawHeaders[2 * k]!.toLowerCase(), rawHeaders[2 * k + 1]!]), body: '', whole: false,
    });
    const request = fetch({ port, host: '127.0.0.1', path: `/${i}`, agent: false }, (res) => {
      const seen = it = see(res);
      res.setEncoding('latin1').on('data', (part: string) => { seen.body += part; });
      res.on('error', () => {}).on('close', () => { seen.whole = res.complete; resolve(seen); });
    });
    // A status under 200 comes before the response, which never comes here.
    request.on('information', (info) => { it = { ...see(info as unknown as IncomingMessage), whole: true }; });
    request.on('upgrade', (res, socket) => { socket.destroy(); resolve({ ...see(res), whole: true }); });
    request.on('error', () => resolve(it));
  });
  const results: Array<SeenResponse | undefined> = [];
  let next = 0;
  await Promise.all(Array.from({ length: 50 }, async () => { while (next < streams.length) { const i = next++; results[i] = await one(i); } }));
  server.close();
  return results;
}

/** Some body of the length that a head says, as it is sent. */
const sentFor = (length: Head['length']): string => (length === null ? '' : length === 'chunked' ? '1\r\nz\r\n0\r\n\r\n' : 'z'.repeat(length));
/** What comes next on a connection. */
const NEXT = 'GET /next HTTP/1.1\r\n\r\n';

const TOKEN = "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** Those of `CONNECT` have another target and no body. */
const OUR_METHODS = METHODS.filter((m) => m !== 'CONNECT');

const anyCase = (below: Below, text: string): string => text.replace(/[a-z]/gi, (c) => (below(2) ? c.toLowerCase() : c.toUpperCase()));
const visible = (below: Below): string => String.fromCharCode(0x21 + below(0x5e));

/** A head, how it is written, and the body that follows it. */
function randomHead(below: Below, version: string): { text: string; head: Head; body: string; sent: string } {
  const method = pick(below, OUR_METHODS);
  const target = `/${many(below, below(30), () => visible(below).replace('#', '?'))}`;
  const space = (): string => many(below, below(3), () => pick(below, ' \t'));
  const names = (): string => (below(3) ? anyCase(below, pick(below, ['host', 'accept', 'cookie', 'content-type', 'x-ts', 'set-cookie'])) : many(below, 1 + below(12), () => pick(below, TOKEN)));
  const value = (): string => many(below, below(30), () => (below(8) ? visible(below) : pick(below, ' \t'))).replace(/^[ \t]+|[ \t]+$/g, '');
  const headers = Array.from({ length: below(12) }, (): Header => [names(), value()]);
  const body = many(below, below(40), () => String.fromCharCode(below(256)));
  let length: Head['length'] = null;
  let sent = '';
  const said = below(3);
  if (said === 1) {
    length = body.length;
    sent = body;
    headers.splice(below(headers.length + 1), 0, [anyCase(below, 'content-length'), '0'.repeat(below(3)) + body.length]);
  } else if (said === 2 && version === 'HTTP/1.1') {
    length = 'chunked';
    sent = body.length ? `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n` : '0\r\n\r\n';
    headers.splice(below(headers.length + 1), 0, [anyCase(below, 'transfer-encoding'), anyCase(below, 'chunked')]);
  }
  const text = `${method} ${target} ${version}\r\n${headers.map(([n, v]) => `${n}:${space()}${v}${space()}\r\n`).join('')}\r\n`;
  return { text, head: { method, target, headers: headers.map(([n, v]) => [n.toLowerCase(), v]), length }, body: length === null ? '' : body, sent };
}

test('refused: what a reader could take for another head, or another length', { skip }, async () => {
  const long = (total: number): string => get(`a: ${'x'.repeat(total - get('a: ').length)}`);
  assert.equal(long(16_385).length, 16_385);
  const refusals: Array<[head: string, name: string]> = [
    [get('Content-Length: 5', 'Transfer-Encoding: chunked'), 'Conflict'],
    [get('Transfer-Encoding: chunked', 'Content-Length: 5'), 'Conflict'],
    [get('Content-Length: 5', 'Content-Length: 5'), 'Conflict'],
    [get('Content-Length: 5', 'content-length: 6'), 'Conflict'],
    [get('Transfer-Encoding: chunked', 'Transfer-Encoding: chunked'), 'Conflict'],
    [get('Content-Length: +5'), 'Syntax'],
    [get('Content-Length: -1'), 'Syntax'],
    [get('Content-Length: 5 5'), 'Syntax'],
    [get('Content-Length: 5, 5'), 'Syntax'],
    [get('Content-Length: 0x5'), 'Syntax'],
    [get('Content-Length:'), 'Syntax'],
    [get(`Content-Length: ${'9'.repeat(20)}`), 'TooLong'],
    [get(`Content-Length: ${'0'.repeat(19)}5`), 'TooLong'],
    [get(`Content-Length: ${'9'.repeat(19)}`), 'TooLong'],
    [get('Content-Length: 163841'), 'TooLong'],
    [get('Transfer-Encoding: gzip, chunked'), 'Syntax'],
    [get('Transfer-Encoding: chunked, chunked'), 'Syntax'],
    [get('Transfer-Encoding: identity'), 'Syntax'],
    [get('Transfer-Encoding:'), 'Syntax'],
    [get('Transfer-Encoding: \x0bchunked'), 'Syntax'],
    [get('Content-Length : 5'), 'Syntax'],
    [get('a: b', ' c: d'), 'Syntax'],
    [get('a: b', '\tc'), 'Syntax'],
    [get(' a: b'), 'Syntax'],
    [get(': b'), 'Syntax'],
    [get('a'), 'Syntax'],
    ['GET / HTTP/1.1\r\na: b\nc: d\r\n\r\n', 'Syntax'],
    ['GET / HTTP/1.1\r\na: b\rc: d\r\n\r\n', 'Syntax'],
    ['GET / HTTP/1.1\na: b\r\n\r\n', 'Syntax'],
    ['GET / HTTP/1.1\n\n', 'Syntax'],
    ['GET / HTTP/1.1\r\na: b\r\n\n', 'Syntax'],
    [get('a: b\0'), 'Syntax'],
    [get('a\0: b'), 'Syntax'],
    ['GET /\0 HTTP/1.1\r\n\r\n', 'Syntax'],
    [get('a: b\x7f'), 'Syntax'],
    ['G(T / HTTP/1.1\r\n\r\n', 'Syntax'],
    [' / HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET  HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET /\r\n\r\n', 'Syntax'],
    ['GET / HTTP/1.1 \r\n\r\n', 'Syntax'],
    ['GET / http/1.1\r\n\r\n', 'Syntax'],
    ['GET / HTTP/11\r\n\r\n', 'Syntax'],
    ['GET / HTTP/2.0\r\n\r\n', 'Version'],
    ['GET / HTTP/1.2\r\n\r\n', 'Version'],
    ['GET / HTTP/0.9\r\n\r\n', 'Version'],
    [long(16_385), 'TooLong'],
    // The head has to end, and nothing may follow it.
    ['', 'Syntax'],
    ['GET / HTTP/1.1\r\n', 'Syntax'],
    ['GET / HTTP/1.1\r\na: b\r\n', 'Syntax'],
    [`${get('a: b')}x`, 'Syntax'],
  ];
  assert.deepEqual(await readsRequests(refusals.map(([head]) => head)), refusals.map(([, name]) => `!${name}`));
});

test('accepted: HTTP/1.0, an empty value, a repeated header, `Chunked`, and a head of 16,384 bytes', { skip }, async () => {
  const x = 'x'.repeat(16_384 - get('a: ').length);
  const heads: Array<[string, Head]> = [
    ['GET / HTTP/1.0\r\n\r\n', { method: 'GET', target: '/', headers: [], length: null }],
    ['POST /a?b=c|d HTTP/1.0\r\nContent-Length: 5\r\n\r\n', { method: 'POST', target: '/a?b=c|d', headers: [['content-length', '5']], length: 5 }],
    [get('A:', 'b: \t '), { method: 'GET', target: '/', headers: [['a', ''], ['b', '']], length: null }],
    [get('Cookie: a', 'cookie:b'), { method: 'GET', target: '/', headers: [['cookie', 'a'], ['cookie', 'b']], length: null }],
    [get('Transfer-Encoding: Chunked'), { method: 'GET', target: '/', headers: [['transfer-encoding', 'Chunked']], length: 'chunked' }],
    [get('a: b: \tc \t'), { method: 'GET', target: '/', headers: [['a', 'b: \tc']], length: null }],
    [get('Content-Length: 163840'), { method: 'GET', target: '/', headers: [['content-length', '163840']], length: 163_840 }],
    [get('Content-Length: 0000000000000000005'), { method: 'GET', target: '/', headers: [['content-length', '0000000000000000005']], length: 5 }],
    [get(`a: ${x}`), { method: 'GET', target: '/', headers: [['a', x]], length: null }],
  ];
  assert.deepEqual((await readsRequests(heads.map(([head]) => head))).map((a) => (a.startsWith('!') ? a : JSON.parse(a))), heads.map(([, head]) => head));
});

test('50,000 random heads that node:http accepts are read the same', { skip }, async () => {
  const below = seeded(20261225);
  // Node closes after HTTP/1.0, so only the last of each connection is that.
  const streams = Array.from({ length: 1_000 }, () => Array.from({ length: 50 }, (_, i) => randomHead(below, i === 49 && below(2) ? 'HTTP/1.0' : 'HTTP/1.1')));
  const [ours, theirs] = await Promise.all([
    readsRequests(streams.flat().map(({ text }) => text)),
    nodeReads(streams.map((stream) => stream.map(({ text, sent }) => text + sent).join(''))),
  ]);
  streams.forEach((stream, s) => {
    assert.deepEqual([theirs[s]!.refused, theirs[s]!.seen.length], [false, 50], `Node takes all of connection ${s}`);
    stream.forEach(({ text, head, body }, i) => {
      const it = theirs[s]!.seen[i]!;
      const got = ours[s * 50 + i]!;
      assert.ok(!got.startsWith('!'), `${got}: ${JSON.stringify(text)}`);
      const { length, ...rest } = JSON.parse(got) as Head;
      assert.deepEqual(rest, { method: it.method, target: it.target, headers: it.headers }, JSON.stringify(text));
      // And both are what was meant, the body and its length too.
      assert.deepEqual({ ...rest, length }, head, JSON.stringify(text));
      assert.deepEqual([it.body, it.whole], [body, true]);
    });
  });
});

/** Why Rattle refuses a head that node:http takes: each row of rattle/README.md. Undefined for a reason that is not there. */
function listed(head: string): string | undefined {
  const end = head.indexOf('\r\n\r\n');
  const [first = '', ...lines] = head.slice(0, end < 0 ? undefined : end).split('\r\n');
  if (/^[\r\n]/.test(head)) return 'a blank line before the first';
  if (/[\x80-\xff]/.test(head)) return 'a byte over 0x7e';
  if (!/^[^ ]+ [^ ]+ HTTP\/\d\.\d$/.test(first)) return 'a first line in another form';
  if (!/ \/[^#]* /.test(first)) return 'a target that is no path';
  if (!/1\.[01]$/.test(first)) return 'another version';
  const codings = lines.filter((line) => /^transfer-encoding:/i.test(line));
  if (codings.length && first.endsWith('1.0')) return 'a coding in HTTP/1.0';
  if (codings.some((line) => !/^[^:]*:[ \t]*chunked[ \t]*$/i.test(line))) return 'a coding but `chunked`';
  // Not a difference: the server cuts the head there, and never asks about both.
  if (end >= 0 && end + 4 < head.length) return 'something after the head';
  return undefined;
}

test('10,000 damaged heads: what Rattle takes, node:http reads the same, and what only one takes is listed', { skip }, async () => {
  const below = seeded(20261226);
  const bad = [' ', '\t', '\r', '\n', '\0', ':', '#', '\x7f', '\x80', '\xff', ',', '/', '1', '\r\n', '  ', '\x0b', '\x0c', '"'];
  const heads = Array.from({ length: 10_000 }, () => {
    const { text } = randomHead(below, below(4) ? 'HTTP/1.1' : 'HTTP/1.0');
    const at = below(text.length);
    return text.slice(0, at) + (below(2) ? pick(below, bad) : String.fromCharCode(below(256))) + text.slice(at + below(2));
  });
  const ours = await readsRequests(heads);
  const lengths = ours.map((got) => (got.startsWith('!') ? null : (JSON.parse(got) as Head).length));
  // With a body of the length that Rattle reads, and one byte short of it. Node takes nothing more after HTTP/1.0.
  const isOld = (head: string): boolean => head.includes(' HTTP/1.0\r\n');
  const [theirs, short] = await Promise.all([
    nodeReads(heads.map((head, i) => (ours[i]!.startsWith('!') ? head : head + sentFor(lengths[i]!) + (isOld(head) ? '' : NEXT)))),
    nodeReads(heads.map((head, i) => head + sentFor(lengths[i]!).slice(0, -1))),
  ]);
  const counts = { same: 0, refused: 0, onlyNode: 0, onlyRattle: 0, ended: 0 };
  heads.forEach((head, i) => {
    const got = ours[i]!;
    const it = theirs[i]!.seen[0];
    if (got.startsWith('!')) {
      if (it) assert.ok(listed(head), `${got}, but node:http takes ${JSON.stringify(head)}`);
      counts[it ? 'onlyNode' : 'refused'] += 1;
    } else if (it) {
      const { length: _, ...rest } = JSON.parse(got) as Head;
      assert.deepEqual(rest, { method: it.method, target: it.target, headers: it.headers }, JSON.stringify(head));
      counts.same += 1;
      // The next message starts where Rattle says that this one ends.
      assert.ok(it.whole && !theirs[i]!.refused, JSON.stringify(head));
      assert.deepEqual(theirs[i]!.seen.slice(1).map(({ target }) => target), isOld(head) ? [] : ['/next'], JSON.stringify(head));
      if (sentFor(lengths[i]!) !== '') {
        assert.equal(short[i]!.seen[0]!.whole, false, JSON.stringify(head));
        counts.ended += 1;
      }
    } else {
      // Node knows its own methods only, and answers 400 to any other.
      assert.ok(!METHODS.includes(head.split(' ')[0]!), `node:http refuses ${JSON.stringify(head)}`);
      counts.onlyRattle += 1;
    }
  });
  assert.ok(Object.values(counts).every((n) => n > 50), JSON.stringify(counts));
});

test('each listed difference in a head: node:http takes it, and Rattle refuses it', { skip }, async () => {
  const refusals: Array<[head: string, name: string]> = [
    [get('a: caf\xe9'), 'Syntax'],
    ['GET /a#b HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET http://a.example/ HTTP/1.1\r\n\r\n', 'Syntax'],
    ['OPTIONS * HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET  / HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET /  HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET /\r\n\r\n', 'Syntax'],
    ['\r\nGET / HTTP/1.1\r\n\r\n', 'Syntax'],
    ['GET / HTTP/2.0\r\n\r\n', 'Version'],
    ['GET / HTTP/0.9\r\n\r\n', 'Version'],
    [get('Transfer-Encoding: gzip, chunked'), 'Syntax'],
    ['GET / HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n', 'Syntax'],
    [get(`Content-Length: ${'0'.repeat(19)}5`), 'TooLong'],
  ];
  const [ours, theirs] = await Promise.all([readsRequests(refusals.map(([head]) => head)), nodeReads(refusals.map(([head]) => head))]);
  assert.deepEqual(ours, refusals.map(([, name]) => `!${name}`));
  refusals.forEach(([head], i) => assert.equal(theirs[i]!.seen.length, 1, `node:http takes ${JSON.stringify(head.slice(0, 80))}`));
});

test('a method that node:http does not know is taken, for the service to refuse', { skip }, async () => {
  const heads = ['get / HTTP/1.1\r\n\r\n', 'BREW / HTTP/1.1\r\n\r\n', 'CONNECT / HTTP/1.1\r\n\r\n'];
  assert.deepEqual((await readsRequests(heads)).map((a) => (JSON.parse(a) as Head).method), ['get', 'BREW', 'CONNECT']);
  assert.deepEqual((await nodeReads(heads)).map(({ seen }) => seen.length), [0, 0, 0]);
});

test('1,000 headers are taken, and one more is refused, as node:http does', { skip }, async () => {
  const heads = [1_000, 1_001].map((n) => get(...Array.from({ length: n }, () => 'a:')));
  const [ours, theirs] = await Promise.all([readsRequests(heads), nodeReads(heads)]);
  assert.equal((JSON.parse(ours[0]!) as Head).headers.length, 1_000);
  assert.equal(ours[1], '!TooLong');
  assert.deepEqual(theirs.map(({ seen }) => seen.map(({ headers }) => headers.length)), [[1_000], []]);
});

test('the head of a response', { skip }, async () => {
  const heads: Array<[head: string, reads: string]> = [
    ['HTTP/1.1 200 OK\r\n\r\n', '{"status":200,"headers":[],"length":null}'],
    ['HTTP/1.0 404 Not Found\r\nContent-Length: 5\r\n\r\n', '{"status":404,"headers":[["content-length","5"]],"length":5}'],
    ['HTTP/1.1 599 \r\nTransfer-Encoding: chunked\r\n\r\n', '{"status":599,"headers":[["transfer-encoding","chunked"]],"length":"chunked"}'],
    ['HTTP/1.1 100\r\n\r\n', '{"status":100,"headers":[],"length":null}'],
    ['HTTP/1.1  200 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 20 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 2000 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 099 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 600 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 2x0 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 200 O\nK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 200 O\xe9\r\n\r\n', '!Syntax'],
    ['HTTP/1.1\r\n\r\n', '!Syntax'],
    ['HTTP/2.0 200 OK\r\n\r\n', '!Version'],
    ['ICY 200 OK\r\n\r\n', '!Syntax'],
    ['HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n', '!Conflict'],
    ['HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', '!Syntax'],
    [`HTTP/1.1 200 OK\r\na: ${'x'.repeat(16_384)}\r\n\r\n`, '!TooLong'],
  ];
  assert.deepEqual(await readsResponses(heads.map(([head]) => head)), heads.map(([, reads]) => reads));
});

/** Why Rattle refuses the head of a response that node:http takes: each row of rattle/README.md. */
function listedResponse(head: string): string | undefined {
  const [first = '', ...lines] = head.split('\r\n\r\n')[0]!.split('\r\n');
  if (/^[\r\n]/.test(head)) return 'a blank line before the first';
  if (!/^HTTP\/1\.[01] [1-5]\d\d/.test(first)) return 'another version, or a status that is not from 100 to 599';
  if (/[^\t\x20-\x7e]/.test(first)) return 'a phrase with a byte that is no text';
  // The headers are those of a request.
  return listed(['GET / HTTP/1.1', ...lines].join('\r\n').replace('1.1', first.slice(5, 8)) + head.slice(head.indexOf('\r\n\r\n')));
}

test('10,000 damaged heads of responses: what Rattle takes, node:http reads the same, and what only node:http takes is listed', { skip }, async () => {
  const below = seeded(20261230);
  const bad = [' ', '\t', '\r', '\n', '\0', ':', '\x01', '\x7f', '\x80', '\xff', ',', '0', '1', '9', '\r\n', '  '];
  const heads = Array.from({ length: 10_000 }, () => {
    const version = below(4) ? 'HTTP/1.1' : 'HTTP/1.0';
    const { text } = randomHead(below, version);
    const whole = `${version} ${200 + below(400)}${below(4) ? ` ${many(below, below(12), () => pick(below, 'OK not\t'))}` : ''}${text.slice(text.indexOf('\r\n'))}`;
    // Half of them in the first line.
    const at = below(below(2) ? whole.indexOf('\r\n') : whole.length);
    return whole.slice(0, at) + (below(2) ? pick(below, bad) : String.fromCharCode(below(256))) + whole.slice(at + below(2));
  });
  const ours = await readsResponses(heads);
  // Where no length is said the body ends with the connection.
  const sent = ours.map((got) => (got.startsWith('!') ? '' : sentFor((JSON.parse(got) as Head).length) || 'z'));
  const [theirs, short] = await Promise.all([nodeReadsResponses(heads.map((head, i) => head + sent[i]!)), nodeReadsResponses(heads.map((head, i) => head + sent[i]!.slice(0, -1)))]);
  const counts = { same: 0, refused: 0, onlyNode: 0, ended: 0 };
  heads.forEach((head, i) => {
    const got = ours[i]!;
    const it = theirs[i];
    if (got.startsWith('!')) {
      if (it) assert.ok(listedResponse(head), `${got}, but node:http takes ${JSON.stringify(head)}`);
      counts[it ? 'onlyNode' : 'refused'] += 1;
      return;
    }
    assert.ok(it, `node:http refuses ${JSON.stringify(head)}`);
    const { status, headers, length } = JSON.parse(got) as Omit<SeenResponse, 'body' | 'whole'> & Pick<Head, 'length'>;
    assert.deepEqual([status, headers], [it.status, it.headers], JSON.stringify(head));
    counts.same += 1;
    // No body follows these, whatever the headers say.
    if (status < 200 || status === 204 || status === 304) return;
    assert.deepEqual([it.body, it.whole], [length === 'chunked' || length === null ? 'z' : sent[i]!.slice(0, length), true], JSON.stringify(head));
    if (length === null || length === 0) return;
    assert.equal(short[i]!.whole, false, JSON.stringify(head));
    counts.ended += 1;
  });
  assert.ok(Object.values(counts).every((n) => n > 50), JSON.stringify(counts));
});

test('each listed difference in the head of a response: node:http takes it, and Rattle refuses it', { skip }, async () => {
  const refusals: Array<[head: string, name: string, status: number]> = [
    ['HTTP/1.1 600 OK\r\n\r\n', 'Syntax', 600],
    ['HTTP/1.1 999 OK\r\n\r\n', 'Syntax', 999],
    ['HTTP/1.1 099 OK\r\n\r\n', 'Syntax', 99],
    ['HTTP/1.1 000 OK\r\n\r\n', 'Syntax', 0],
    ['HTTP/1.1 200 caf\xe9\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.1 200 a\x01b\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.1 200 a\0b\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.1 200 a\x7fb\r\n\r\n', 'Syntax', 200],
    ['\r\nHTTP/1.1 200 OK\r\n\r\n', 'Syntax', 200],
    ['HTTP/2.0 200 OK\r\n\r\n', 'Version', 200],
    ['HTTP/0.9 200 OK\r\n\r\n', 'Version', 200],
    ['HTTP/1.1 200 OK\r\na: caf\xe9\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', 'Syntax', 200],
    ['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n', 'Conflict', 200],
    [`HTTP/1.1 200 OK\r\nContent-Length: ${'0'.repeat(19)}5\r\n\r\n`, 'TooLong', 200],
  ];
  assert.deepEqual(await readsResponses(refusals.map(([head]) => head)), refusals.map(([, name]) => `!${name}`));
  assert.deepEqual((await nodeReadsResponses(refusals.map(([head]) => head))).map((it) => it?.status), refusals.map(([, , status]) => status));
});

test('10,000 random heads are written as they are given, with one length, or not at all', { skip }, async () => {
  const below = seeded(20261227);
  // One in 40 characters is one that a head may not have there.
  const text = (longest: number, from: string): string => many(below, below(longest + 1), () => (below(40) ? pick(below, from) : pick(below, '\r\n\0\t :#/\x7f\u00e9\u010a')));
  const ascii = String.fromCharCode(...Array.from({ length: 0x5f }, (_, i) => 0x20 + i));
  const isToken = (s: string): boolean => s !== '' && [...s].every((c) => TOKEN.includes(c));
  const heads = Array.from({ length: 10_000 }, () => {
    const headers = Array.from({ length: below(6) }, (): Header => [below(30) ? text(8, TOKEN) || 'a' : anyCase(below, pick(below, ['content-length', 'transfer-encoding'])), text(20, ascii)]);
    const bodyLen = pick(below, [0, below(1_000), below(2 ** 31)]);
    const fine = headers.every(([n, v]) => isToken(n) && /^[\t\x20-\x7e]*$/.test(v) && !/^(content-length|transfer-encoding)$/i.test(n));
    const rest = `${headers.map(([n, v]) => `${n}: ${v}\r\n`).join('')}Content-Length: ${bodyLen}\r\n\r\n`;
    if (below(2)) {
      const status = pick(below, [200, 204, 304, 404, 599, 100, 199, 600, 65_535, 200 + below(400)]);
      const ok = fine && status >= 200 && status <= 599 && !((status === 204 || status === 304) && bodyLen > 0);
      return { asks: [status, headers, bodyLen], text: ok ? `HTTP/1.1 ${status} \r\n${rest}` : '!None' };
    }
    const method = pick(below, ['GET', 'POST', text(5, TOKEN)]);
    const target = pick(below, ['/', `/${text(20, ascii.replace(/[ #]/g, ''))}`, text(3, ascii)]);
    const ok = fine && isToken(method) && /^\/[\x21-\x7e]*$/.test(target) && !target.includes('#');
    return { asks: [method, target, headers, bodyLen], text: ok ? `${method} ${target} HTTP/1.1\r\n${rest}` : '!None' };
  });
  const got = await writes(heads.map(({ asks }) => asks));
  heads.forEach(({ asks, text }, i) => assert.equal(got[i], text, JSON.stringify(asks)));
  // `q` and `p` give a refusal for a length over 160 KiB, so only the others are read back.
  const written = heads.filter(({ text, asks }) => text !== '!None' && (asks.at(-1) as number) <= 163_840);
  assert.ok(written.length > 2_000);
  for (const [op, count] of [['q', 4], ['p', 3]] as const) {
    const these = written.filter(({ asks }) => asks.length === count);
    const read = await asked(op, these.map(({ text }) => bytes(text)));
    these.forEach(({ asks }, i) => {
      const { headers, length } = JSON.parse(read[i]!) as Head;
      const given = (asks.at(-2) as Header[]).map(([n, v]) => [n.toLowerCase(), v.replace(/^[ \t]+|[ \t]+$/g, '')]);
      assert.deepEqual([headers, length], [[...given, ['content-length', String(asks.at(-1))]], asks.at(-1)]);
    });
  }
});

/** A body in random chunks, with extensions and trailers. */
function randomChunks(below: Below): { body: string; sent: string } {
  const token = (): string => many(below, 1 + below(6), () => pick(below, TOKEN));
  const extension = (): string => (below(3) ? '' : many(below, 1 + below(2), () => `;${token()}${below(2) ? `=${token()}` : ''}`));
  const parts = Array.from({ length: below(6) }, () => many(below, 1 + below(pick(below, [3, 40])), () => String.fromCharCode(below(256))));
  const chunks = parts.map((part) => `${'0'.repeat(below(3))}${anyCase(below, part.length.toString(16))}${extension()}\r\n${part}\r\n`);
  const trailers = Array.from({ length: below(3) }, () => `${token()}:${many(below, below(9), () => visible(below))}\r\n`);
  return { body: parts.join(''), sent: `${chunks.join('')}${'0'.repeat(1 + below(3))}${extension()}\r\n${trailers.join('')}\r\n` };
}
const POST = 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n';

test('10,000 bodies in random chunks, with extensions and trailers, come back whole', { skip }, async () => {
  const below = seeded(20261228);
  const bodies = Array.from({ length: 10_000 }, () => randomChunks(below));
  const streams = Array.from({ length: 200 }, (_, s) => bodies.slice(s * 50, s * 50 + 50));
  const [whole, cut, theirs] = await Promise.all([
    // The limit is the body's own length, and what follows is left alone.
    unchunks(bodies.map(({ body, sent }) => [sent + many(below, below(9), () => pick(below, '0\r\nG')), body.length])),
    unchunks(bodies.map(({ body, sent }) => [sent.slice(0, below(sent.length)), body.length])),
    nodeReads(streams.map((stream) => stream.map(({ sent }) => POST + sent).join(''))),
  ]);
  bodies.forEach(({ body, sent }, i) => {
    assert.deepEqual(whole[i], { body, used: sent.length }, JSON.stringify(sent));
    assert.equal(cut[i], null, JSON.stringify(sent));
    const it = theirs[Math.floor(i / 50)]!.seen[i % 50]!;
    assert.deepEqual([it.body, it.whole], [body, true], JSON.stringify(sent));
  });
  const { body, sent } = bodies.find((b) => b.sent.length > 100)!;
  const cuts = await unchunks(Array.from({ length: sent.length }, (_, n) => [sent.slice(0, n), body.length]));
  assert.ok(cuts.every((it) => it === null));
});

test('a chunk size over the limit is refused before its bytes arrive', { skip }, async () => {
  assert.deepEqual(await unchunks([
    ['b', 10],
    ['a', 10],
    ['a\r\n', 10],
    ['5\r\nhello\r\n6', 10],
    ['5\r\nhello\r\n5\r\n', 10],
    ['1', 0],
    ['0\r\n\r\n', 0],
    ['ffffffff', 4_294_967_295],
    ['fffffffff', 4_294_967_295],
    [`${'f'.repeat(40)}`, 4_294_967_295],
  ]), ['TooLong', null, null, 'TooLong', null, 'TooLong', { body: '', used: 5 }, null, 'TooLong', 'TooLong']);
});

test('chunks in another form are refused, and so are extensions and trailers without end', { skip }, async () => {
  assert.deepEqual(await unchunks(BAD_CHUNKS.map(([sent]) => [sent, 100])), BAD_CHUNKS.map(([, name]) => name));
});

/** The same for a body in chunks, which is read as node:http would up to the first thing that Rattle does not take. */
function listedInChunks(sent: string): string | undefined {
  let at = 0;
  for (;;) {
    const [line, digits = '', extension = ''] = /^([0-9a-f]+)(;[^\r\n]*)?\r\n/i.exec(sent.slice(at)) ?? [];
    if (line === undefined) return undefined;
    if (digits.length > 8) return 'a size of more than 8 digits';
    if (!/^(;[!#-'*+.^-z|~0-9A-Z-]+(=[!#-'*+.^-z|~0-9A-Z-]+)?)*$/.test(extension)) return 'an extension in another form';
    at += line.length;
    const size = parseInt(digits, 16);
    if (size === 0) return /[\x80-\xff]/.test(sent.slice(at)) ? 'a byte over 0x7e' : undefined;
    at += size + 2;
  }
}

test('10,000 damaged bodies: what Rattle takes, node:http reads the same, and what only node:http takes is listed', { skip }, async () => {
  const below = seeded(20261229);
  const bad = [' ', '\t', '\r', '\n', '\0', ':', ';', '=', '"', '0', '1', 'a', '\r\n', '\x80'];
  const bodies = Array.from({ length: 10_000 }, () => {
    const { sent } = randomChunks(below);
    const at = below(sent.length);
    return sent.slice(0, at) + (below(2) ? pick(below, bad) : String.fromCharCode(below(256))) + sent.slice(at + below(2));
  });
  const ours = await unchunks(bodies.map((sent) => [sent, 1_000]));
  const end = (i: number): number => { const got = ours[i]!; return got === null || typeof got === 'string' ? 0 : got.used; };
  const [theirs, cut, short] = await Promise.all([
    nodeReads(bodies.map((sent) => POST + sent)),
    nodeReads(bodies.map((sent, i) => POST + sent.slice(0, end(i)) + NEXT)),
    nodeReads(bodies.map((sent, i) => POST + sent.slice(0, Math.max(0, end(i) - 1)))),
  ]);
  const counts = { same: 0, neither: 0, onlyNode: 0 };
  bodies.forEach((sent, i) => {
    const got = ours[i]!;
    const it = theirs[i]!.seen[0]!;
    if (got !== null && typeof got !== 'string') {
      assert.deepEqual([it.body, it.whole], [got.body, true], JSON.stringify(sent));
      // The next message starts at `used`, and the body has not ended one byte before.
      assert.deepEqual([cut[i]!.refused, cut[i]!.seen.map(({ target }) => target)], [false, ['/', '/next']], JSON.stringify(sent));
      assert.equal(short[i]!.seen[0]!.whole, false, JSON.stringify(sent));
      counts.same += 1;
    } else {
      if (it.whole) assert.ok(listedInChunks(sent), `${got}, but node:http takes ${JSON.stringify(sent)}`);
      counts[it.whole ? 'onlyNode' : 'neither'] += 1;
    }
  });
  assert.ok(Object.values(counts).every((n) => n > 50), JSON.stringify(counts));
});

test('each listed difference in chunks: node:http takes it, and Rattle refuses it', { skip }, async () => {
  const x = 'x'.repeat(8_192);
  const refusals: Array<[sent: string, name: string]> = [
    ['000000000\r\n\r\n', 'TooLong'],
    ['0;a="b"\r\n\r\n', 'Syntax'],
    ['0;a=\r\n\r\n', 'Syntax'],
    ['0;;a\r\n\r\n', 'Syntax'],
    ['0\r\na: caf\xe9\r\n\r\n', 'Syntax'],
    [`0;${x}\r\n\r\n`, 'TooLong'],
    [`0\r\na:${x}\r\n\r\n`, 'TooLong'],
  ];
  assert.deepEqual(await unchunks(refusals.map(([sent]) => [sent, 100])), refusals.map(([, name]) => name));
  assert.deepEqual((await nodeReads(refusals.map(([sent]) => POST + sent))).map(({ seen }) => seen[0]!.whole), refusals.map(() => true));
});
