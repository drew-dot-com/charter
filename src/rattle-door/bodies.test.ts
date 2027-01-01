// The bodies of requests to the whole door in Rattle (rattle/door/src/{api,bodies,routes}.rt), against the door in TypeScript in the same town. A path that nobody has shows what became of a body: with a good one it is a 404 at both.
// The answers that differ are in rattle/README.md, "Where the whole door answers otherwise".
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { caddy } from '../rattle-base/serve.js';
import { read, sent, type Answered } from './compare.js';
import { website } from './programs.js';
import { town, type Town } from './town.js';
import { startWhole } from './whole.js';

const skip = coreRunsHere() || (caddy() ? false : 'there is no caddy in PATH or CADDY');
const SMALL = 32 * 1024;
const LARGE = 160 * 1024;
const JSON_TYPE = 'Content-Type: application/json';

let it: Town | undefined;
let ts = '';
let rattle = '';
before(async () => {
  if (skip) return;
  it = await town({ doors: ['ts', 'rattle'] });
  [ts, rattle] = it.doors.map(({ url }) => url.slice('http://'.length)) as [string, string];
});
after(async () => it?.close());

const raw = (method: string, target: string, headers: string[], body: string | Buffer = ''): Buffer =>
  Buffer.concat([Buffer.from([`${method} ${target} HTTP/1.1`, 'Host: a.example', 'Connection: close', ...headers, '', ''].join('\r\n'), 'latin1'), Buffer.from(body)]);
const withLength = (body: string | Buffer, headers: string[] = [JSON_TYPE], method = 'POST', target = '/v1/nothing'): Buffer => raw(method, target, [...headers, `Content-Length: ${Buffer.byteLength(body)}`], body);
/** JSON of exactly so many bytes. */
const ofSize = (bytes: number): string => `{"a":"${'x'.repeat(bytes - 8)}"}`;
const inChunks = (body: string, size: number, headers: string[] = [JSON_TYPE], target = '/v1/nothing'): Buffer => {
  const parts: string[] = [];
  for (let at = 0; at < body.length; at += size) parts.push(`${body.slice(at, at + size).length.toString(16)}\r\n${body.slice(at, at + size)}\r\n`);
  return raw('POST', target, [...headers, 'Transfer-Encoding: chunked'], `${parts.join('')}0\r\n\r\n`);
};
const both = async (bytes: Buffer): Promise<[Answered, Answered]> => Promise.all([sent(ts, bytes).then(read), sent(rattle, bytes).then(read)]) as Promise<[Answered, Answered]>;
const error = (word: string): string => JSON.stringify({ error: word });

test('a body is taken or refused as the TypeScript door does it, with the same answer', { skip }, async () => {
  const cases: [what: string, bytes: Buffer, status: number, word: string][] = [
    ['small', withLength('{"a":1}'), 404, 'not_found'],
    ['a list', withLength('[1]'), 404, 'not_found'],
    ['at the limit', withLength(ofSize(SMALL)), 404, 'not_found'],
    ['one over', withLength(ofSize(SMALL + 1)), 413, 'bad_request'],
    ['one over on leases', withLength(ofSize(LARGE + 1), [JSON_TYPE], 'POST', '/v1/leases'), 413, 'bad_request'],
    ['one over on rent', withLength(ofSize(LARGE + 1), [JSON_TYPE], 'POST', '/v1/rent'), 413, 'bad_request'],
    ['over the small limit beside them', withLength(ofSize(SMALL + 1), [JSON_TYPE], 'POST', `/v1/leases/${'a'.repeat(32)}/ticks`), 413, 'bad_request'],
    ['in chunks', inChunks('{"a":"bcdefghij"}', 3), 404, 'not_found'],
    ['in chunks at the limit', inChunks(ofSize(SMALL), 1000), 404, 'not_found'],
    ['in chunks one over', inChunks(ofSize(SMALL + 1), 1000), 413, 'bad_request'],
    ['in chunks, no JSON', inChunks('{"a":', 2), 400, 'bad_request'],
    ['no JSON', withLength('{"a":'), 400, 'bad_request'],
    ['more after it', withLength('{"a":1} x'), 400, 'bad_request'],
    ['a word', withLength('"a"'), 400, 'bad_request'],
    ['a number', withLength('1'), 400, 'bad_request'],
    ['null', withLength('null'), 400, 'bad_request'],
    ['only space', withLength('  '), 400, 'bad_request'],
    ['a mark before it', withLength('\ufeff{"a":1}'), 404, 'not_found'],
    ['half of a pair', withLength('{"a":"\\ud800"}'), 404, 'not_found'],
    ['no bytes', withLength(''), 404, 'not_found'],
    ['PUT with no type', withLength('{"a":1}', [], 'PUT'), 404, 'not_found'],
    ['PUT, no JSON', withLength('{', [], 'PUT'), 400, 'bad_request'],
    ['DELETE with no body', raw('DELETE', '/v1/nothing', []), 404, 'not_found'],
    ['GET with a body', withLength('{"a":1}', [], 'GET'), 404, 'not_found'],
    ['GET with a bad body', withLength('{', [], 'GET'), 400, 'bad_request'],
    ['POST with no type', withLength('{"a":1}', []), 415, 'unsupported_media_type'],
    ['POST of text', withLength('{"a":1}', ['Content-Type: text/plain']), 415, 'unsupported_media_type'],
    ['POST of a form', withLength('a=1', ['Content-Type: application/x-www-form-urlencoded']), 415, 'unsupported_media_type'],
    ['POST with no body', raw('POST', '/v1/nothing', [JSON_TYPE]), 415, 'unsupported_media_type'],
    ['POST of a kind of JSON', withLength('{}', ['Content-Type: application/vnd.a+json']), 415, 'unsupported_media_type'],
    ['with a charset', withLength('{"a":1}', ['Content-Type: Application/JSON; Charset="UTF-8"']), 404, 'not_found'],
    ['identity', withLength('{"a":1}', [JSON_TYPE, 'Content-Encoding: identity']), 404, 'not_found'],
    ['an encoding that nobody has', withLength('{"a":1}', [JSON_TYPE, 'Content-Encoding: a']), 415, 'bad_request'],
    ['rent of text', withLength('{}', ['Content-Type: text/plain'], 'POST', '/v1/rent'), 415, 'unsupported_media_type'],
    ['rent with a payment and no type', withLength('{}', ['PAYMENT-SIGNATURE: a'], 'POST', '/v1/rent'), 415, 'unsupported_media_type'],
    ['another method on a page', withLength('{}', [JSON_TYPE], 'POST', '/agents'), 404, 'not_found'],
  ];
  for (const [what, bytes, status, word] of cases) {
    const [a, b] = await both(bytes);
    assert.deepEqual([what, a.status, a.body], [what, status, error(word)], 'as this test has it');
    assert.deepEqual([what, b], [what, a]);
  }
});

test('a large body gets to a handler on the two routes that bring a job, and a bare probe of rent gets there without a type', { skip }, async () => {
  for (const [what, bytes] of [
    ['leases', withLength(ofSize(LARGE), [JSON_TYPE], 'POST', '/v1/leases')],
    ['rent', withLength(ofSize(LARGE), [JSON_TYPE], 'POST', '/v1/rent')],
    ['with a slash', withLength(ofSize(LARGE), [JSON_TYPE], 'POST', '/v1/leases/')],
    ['with a query', withLength(ofSize(LARGE), [JSON_TYPE], 'POST', '/v1/rent?a=b')],
    ['a probe', raw('POST', '/v1/rent', [])],
    ['a probe with a length', raw('POST', '/v1/rent', ['Content-Length: 0'])],
    ['in chunks', inChunks(ofSize(LARGE), 10_000, [JSON_TYPE], '/v1/leases')],
  ] as const) {
    const [a, b] = await both(bytes);
    assert.ok(![413, 415, 500].includes(a.status), `${what}: ${a.status} ${a.body}`);
    assert.deepEqual([what, b.status, b.body], [what, a.status, a.body]);
  }
});

// rattle/README.md, "Where the whole door answers otherwise".
test('what no client sends is refused, where the TypeScript door takes it', { skip }, async () => {
  const good = '{"a":1}';
  const deep = `${'['.repeat(65)}${']'.repeat(65)}`;
  const cases: [what: string, bytes: Buffer, there: number, here: number, word: string][] = [
    ['the type twice', withLength(good, [JSON_TYPE, JSON_TYPE]), 404, 400, 'bad_request'],
    ['another type as the second', withLength(good, [JSON_TYPE, 'Content-Type: text/plain']), 404, 400, 'bad_request'],
    ['who asks, twice', withLength(good, [JSON_TYPE, 'Authorization: Bearer a', 'Authorization: Bearer b']), 404, 400, 'bad_request'],
    ['who asks, twice, without a body', raw('GET', '/v1/fund/queue', ['Authorization: Bearer a', 'Authorization: Bearer b']), 401, 400, 'bad_request'],
    ['bytes that are not UTF-8', withLength(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])), 404, 400, 'bad_request'],
    ['UTF-16', withLength(Buffer.from(good, 'utf16le'), [`${JSON_TYPE}; charset=utf-16le`]), 404, 415, 'bad_request'],
    ['packed', withLength((await import('node:zlib')).gzipSync(good), [JSON_TYPE, 'Content-Encoding: gzip']), 404, 415, 'bad_request'],
    ['over 64 levels', withLength(deep), 404, 400, 'bad_request'],
    ['over 4096 values', withLength(JSON.stringify(Array(4100).fill(1))), 404, 413, 'bad_request'],
    ['a large one with another method', withLength(ofSize(SMALL + 1), [JSON_TYPE], 'PUT', '/v1/leases'), 404, 413, 'bad_request'],
  ];
  for (const [what, bytes, there, here, word] of cases) {
    const [a, b] = await both(bytes);
    assert.deepEqual([what, a.status, b.status, b.body], [what, there, here, error(word)]);
  }
  // Node says this one itself, with an empty body in chunks.
  const [a, b] = await both(withLength(good, [JSON_TYPE, 'Expect: a-miracle']));
  assert.deepEqual([a.status, a.body, b.status, b.body], [417, '0\r\n\r\n', 417, error('expectation_failed')]);
});

/** A connection whose client writes as it likes. */
async function client(t: TestContext, address: string): Promise<{ socket: Socket; text: () => string; until: (what: string) => Promise<void>; ended: Promise<void> }> {
  const socket = connect(Number(address.split(':')[1]), '127.0.0.1');
  t.after(() => socket.destroy());
  let text = '';
  socket.setEncoding('latin1').on('data', (part: string) => { text += part; });
  socket.on('error', () => {});
  const ended = new Promise<void>((resolve) => void socket.once('close', () => resolve()));
  await once(socket, 'connect');
  return {
    socket, text: () => text, ended,
    async until(what) {
      for (const end = Date.now() + 10_000; !text.includes(what); await sleep(5)) assert.ok(Date.now() < end, `no ${what} in ${text}`);
    },
  };
}
const head = (length: number, more: string[] = []): string => ['POST /v1/nothing HTTP/1.1', 'Host: a.example', JSON_TYPE, `Content-Length: ${length}`, ...more, '', ''].join('\r\n');

test('a client that waits to be asked for its body is asked, unless the head says enough', { skip }, async (t) => {
  for (const address of [ts, rattle]) {
    const one = await client(t, address);
    one.socket.write(head(7, ['Expect: 100-continue']));
    await one.until('HTTP/1.1 100 Continue\r\n\r\n');
    one.socket.write('{"a":1}');
    await one.until(error('not_found'));
    // The connection goes on.
    one.socket.write(`GET /robots.txt HTTP/1.1\r\nHost: a.example\r\n\r\n`);
    await one.until('HTTP/1.1 200 ');
  }
  // Node asks for it all the same.
  const one = await client(t, rattle);
  one.socket.write(head(SMALL + 1, ['Expect: 100-continue']));
  await one.until(error('bad_request'));
  assert.match(one.text(), /^HTTP\/1\.1 413 /);
  await one.ended;
});

test('requests in one write are answered in their order, each with its body, and one that is refused with a body ends the connection', { skip }, async (t) => {
  for (const address of [ts, rattle]) {
    const one = await client(t, address);
    const second = 'POST /v1/nothing HTTP/1.1\r\nHost: a.example\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{"b":2}\r\n0\r\n\r\n';
    one.socket.write(`${head(7)}{"a":1}${second}${head(1)}{GET /robots.txt HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n`);
    await one.ended;
    assert.deepEqual([...one.text().matchAll(/HTTP\/1\.1 (\d+)/g)].map((m) => m[1]), ['404', '404', '400', '200'], address);
  }
  const one = await client(t, rattle);
  one.socket.write(`${head(SMALL + 1)}GET /robots.txt HTTP/1.1\r\nHost: a.example\r\n\r\n`);
  await one.ended;
  assert.deepEqual([...one.text().matchAll(/HTTP\/1\.1 (\d+)/g)].map((m) => m[1]), ['413']);
});

test('a body that comes slowly is waited for, one that is cut short gets no answer, and one that is too slow neither', { skip }, async (t) => {
  const slow = await client(t, rattle);
  slow.socket.write(head(7));
  for (const byte of '{"a":1}') {
    await sleep(30);
    slow.socket.write(byte);
  }
  await slow.until(error('not_found'));
  const cut = await client(t, rattle);
  cut.socket.write(`${head(7)}{"a"`);
  cut.socket.end();
  await cut.ended;
  assert.equal(cut.text(), '');

  const { port } = await startWhole(t, await website(t), { args: ['--test-body', '400'] });
  const late = await client(t, `127.0.0.1:${port}`);
  const begun = Date.now();
  late.socket.write(head(7));
  const drip = setInterval(() => late.socket.write(' '), 150);
  await late.ended;
  clearInterval(drip);
  assert.equal(late.text(), '');
  assert.ok(Date.now() - begun > 300 && Date.now() - begun < 3_000, String(Date.now() - begun));
});

test('what a browser of another origin asks and gets is the same at both, and each answer has its tag', { skip }, async () => {
  const cases = [
    raw('OPTIONS', '/v1/rent', ['Origin: https://b.example', 'Access-Control-Request-Method: POST']),
    raw('OPTIONS', '/v1/leases/abc/ticks', []),
    raw('OPTIONS', '/v1/nothing', []),
    raw('OPTIONS', '/v1/leases', []),
    raw('OPTIONS', '/nothing', []),
    raw('GET', '/v1/nothing', []),
    raw('HEAD', '/v1/nothing', []),
    raw('GET', '/nothing', []),
    raw('GET', '/v1/leases', []),
    raw('GET', '/agents', []),
    raw('GET', '/', ['If-None-Match: *']),
    raw('GET', '/v1/rattle-checks', []),
    raw('DELETE', '/v1/rattle-checks', []),
    raw('GET', '/v1/residents', []),
    raw('GET', '/V1/Residents/', []),
    raw('GET', '/v1/bounties?a', []),
    raw('GET', '/mcp', []),
    raw('OPTIONS', '/mcp', []),
  ];
  for (const bytes of cases) {
    const [a, b] = await both(bytes);
    assert.deepEqual([bytes.toString().split('\r\n')[0], b], [bytes.toString().split('\r\n')[0], a]);
  }
});

// Express looks at the parts of a path before it looks at the method.
test('a part of a path that can\'t be decoded is a 400 for any method, wherever a route has one', { skip }, async () => {
  const paths = [
    'grants/%zz', 'leases/%zz', 'leases/%zz/ticks', 'leases/%zz/receipt', 'leases/%zz/listing', 'leases/%zz/sleep', 'leases/%zz/wake', 'leases/%zz/output/a', 'leases/a/output/%ff', 'referrals/%zz', 'bounties/%zz/claims', 'bounty-claims/%zz',
    'fund/grants/%zz', 'allowances/%zz', 'allowances/%zz/permission', 'allowances/%zz/stop', 'biller/allowances/%zz', 'biller/homes/%zz', 'Leases/%zz/',
    // No route has these.
    'leases/%zz/else', 'nothing/%zz', 'hosts/%zz', 'leases/%zz/output',
  ];
  let bad = 0;
  for (const path of paths) {
    for (const method of ['GET', 'HEAD', 'DELETE', 'PUT', 'POST', 'OPTIONS']) {
      const [a, b] = await both(raw(method, `/v1/${path}`, method === 'POST' ? [JSON_TYPE, 'Content-Length: 0'] : []));
      if (a.status === 400) bad++;
      assert.deepEqual([method, path, b], [method, path, a]);
    }
  }
  assert.ok(bad >= 60, String(bad));
});

test('the routes of the fund, the biller, the allowances and the bounties are there only with their settings', { skip }, async () => {
  const off = await town({ doors: ['ts', 'rattle'], hosts: 0, settings: Object.fromEntries(['CHARTER_FUND_TOKEN_FILE', 'CHARTER_FUND_ADDRESS', 'CHARTER_ALLOW_TOKEN_FILE', 'CHARTER_BOUNTIES_OPEN_AT', 'CHARTER_RECURRING_BOUNTIES', 'CHARTER_REFERRAL_BPS', 'CHARTER_REFERRAL_HOSTS'].map((name) => [name, ''])) });
  try {
    const [a, b] = off.doors.map(({ url }) => url.slice('http://'.length)) as [string, string];
    const ask = async (at: string, method: string, path: string): Promise<Answered> => read(await sent(at, raw(method, `/v1/${path}`, method === 'POST' ? [JSON_TYPE, 'Content-Length: 0'] : [])));
    for (const part of ['%zz', 'a']) {
      const paths = [`fund/grants/${part}`, `allowances/${part}`, `allowances/${part}/permission`, `allowances/${part}/stop`, `biller/allowances/${part}`, `biller/homes/${part}`, `bounties/${part}/claims`, `bounty-claims/${part}`, 'fund/queue', 'fund/grants', 'fund/public', 'allowances', 'biller/allowances', 'bounties'];
      for (const path of paths) {
        for (const method of ['GET', 'HEAD', 'DELETE', 'PUT', 'POST']) {
          const [there, here] = await Promise.all([ask(a, method, path), ask(b, method, path)]);
          assert.equal(there.status, 404, `${method} ${path}`);
          assert.deepEqual([method, path, here], [method, path, there]);
        }
      }
    }
    // Those of the grants are there without the fund.
    assert.equal((await ask(b, 'GET', 'grants/%zz')).status, 400);
  } finally {
    await off.close();
  }
});

test('of two If-Modified-Since the first counts, as with Node', { skip }, async () => {
  const [now, long] = [new Date(Date.now() + 86_400_000).toUTCString(), new Date(0).toUTCString()];
  for (const [first, second, status] of [[now, long, 304], [long, now, 200]] as const) {
    // With a body the whole door answers a page itself.
    const [a, b] = await both(withLength('{}', [`If-Modified-Since: ${first}`, `If-Modified-Since: ${second}`], 'GET', '/robots.txt'));
    assert.deepEqual([a.status, b.status], [status, status]);
  }
});
