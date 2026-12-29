// Where a Rattle host could judge a request from the door in another way than the host in TypeScript, though both read the same bytes
// (rattle/README.md, "Requests from the door"). Each test shows what the TypeScript host does and what rattle/base gives.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { privateKeyToAccount } from 'viem/accounts';
import { rawJson, requireDoor, signDoorRequest } from '../door-auth.js';
import { coreRunsHere } from '../door/test-core.js';
import { finish } from '../host/server.js';
import { ask } from './check.js';
import { PROGRAM } from './serve.js';

const skip = coreRunsHere();
const NOW = 1_766_000_000_000;
const ORIGIN = 'https://a.example';
/** A key for tests only, which holds nothing. */
const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The host's parser and its look at the signature (src/host/http.ts). `/door` needs the signature. Both give what was read. */
async function host(t: TestContext): Promise<number> {
  const app = express();
  const show: express.RequestHandler = (req, res) => void res.json({ body: req.body, hashed: sha256((req as unknown as { rawBody?: string }).rawBody ?? '') });
  app.post('/echo', rawJson, show);
  app.post('/door', rawJson, requireDoor(() => account.address, () => ORIGIN, () => NOW), show);
  const server = finish(app).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}
async function rattle(t: TestContext): Promise<number> {
  const child = spawn(PROGRAM, ['0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const [line] = (await once(child.stdout, 'data')) as [Buffer];
  return Number(line.toString());
}

const headOf = (path: string, headers: string[], body: Uint8Array): string =>
  [`POST ${path} HTTP/1.1`, 'Host: a', 'Connection: close', ...headers, `Content-Length: ${body.length}`, '', ''].join('\r\n');
/** The status and the JSON that a server gives for one request, sent as these bytes. */
async function send(port: number, path: string, headers: string[], body: Uint8Array): Promise<{ status: number; json: unknown }> {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8').on('data', (part: string) => { text += part; });
  socket.write(Buffer.concat([Buffer.from(headOf(path, headers, body)), body]));
  await once(socket, 'close');
  const [head, json] = text.split('\r\n\r\n');
  return { status: Number(head!.split(' ')[1]), json: JSON.parse(json!) };
}
/** The headers that rattle/base reads from the same head, but for those of every request here. */
async function read(headers: string[], body: Uint8Array): Promise<unknown> {
  const [got] = await ask([{ op: 'q', bytes: Buffer.from(headOf('/door', headers, body)) }]);
  assert.ok(got!.ok, got!.bytes.toString());
  return (JSON.parse(got!.bytes.toString()) as { headers: Array<[string, string]> }).headers.filter(([name]) => !['host', 'connection', 'content-length'].includes(name));
}

test('a header that comes twice: Node joins the door\'s, so they are refused, and takes the first Content-Type, where Rattle gives each', { skip }, async (t) => {
  const port = await host(t);
  const body = Buffer.from('{"a":1}');
  const signed = await signDoorRequest(account, ORIGIN, 'POST', '/door', body.toString(), NOW);
  const [sig, ts] = [signed['x-charter-door-sig']!, signed['x-charter-door-ts']!];
  const type = 'Content-Type: application/json';
  const right = [type, `X-Charter-Door-Sig: ${sig}`, `X-Charter-Door-Ts: ${ts}`];
  assert.deepEqual(await send(port, '/door', right, body), { status: 200, json: { body: { a: 1 }, hashed: sha256(body) } });
  for (const [again, name, value] of [[right[1]!, 'x-charter-door-sig', sig], [right[2]!, 'x-charter-door-ts', ts]] as const) {
    assert.deepEqual(await send(port, '/door', [...right, again], body), { status: 401, json: { error: 'not_door' } }, name);
    assert.deepEqual(await read([...right, again], body), [['content-type', 'application/json'], ['x-charter-door-sig', sig], ['x-charter-door-ts', ts], [name, value]]);
  }
  // With another type first, the body is not read, and what is hashed is the empty text.
  const other = 'Content-Type: text/plain';
  assert.deepEqual(await send(port, '/echo', [type, other], body), { status: 200, json: { body: { a: 1 }, hashed: sha256(body) } });
  assert.deepEqual(await send(port, '/echo', [other, type], body), { status: 200, json: { hashed: sha256('') } });
  assert.deepEqual(await read([other, type], body), [['content-type', 'text/plain'], ['content-type', 'application/json']]);
});

test('bodies that the TypeScript host reads as JSON and Rattle does not, and what each hashes', { skip }, async (t) => {
  const [theirs, ours] = await Promise.all([host(t), rattle(t)]);
  const json = 'Content-Type: application/json';
  const plain = Buffer.from('{"a":1}');
  const zipped = gzipSync(plain);
  const wide = Buffer.from('{"a":"\u00e9"}', 'utf16le');
  const cases: Array<{ name: string; headers: string[]; body: Buffer; value: unknown; hashed: string | Uint8Array; same: boolean }> = [
    // Hashed as it is once it is unpacked.
    { name: 'gzip', headers: [json, 'Content-Encoding: gzip'], body: zipped, value: { a: 1 }, hashed: plain, same: false },
    { name: 'a byte order mark', headers: [json], body: Buffer.from('\ufeff{"a":1}'), value: { a: 1 }, hashed: '\ufeff{"a":1}', same: true },
    // Hashed as UTF-8 all the same, so with U+FFFD in place of a byte that is not.
    { name: 'UTF-16', headers: [`${json}; charset=utf-16le`], body: wide, value: { a: '\u00e9' }, hashed: wide.toString('utf8'), same: false },
    { name: 'an empty body', headers: [json], body: Buffer.alloc(0), value: {}, hashed: '', same: true },
  ];
  for (const { name, headers, body, value, hashed, same } of cases) {
    assert.deepEqual(await send(theirs, '/echo', headers, body), { status: 200, json: { body: value, hashed: sha256(hashed) } }, name);
    assert.deepEqual(await send(ours, '/echo', headers, body), { status: 400, json: { error: 'bad_request' } }, name);
    const [digest, value2] = await ask([{ op: 's', bytes: body }, { op: 'j', bytes: body }]);
    assert.equal(digest!.bytes.toString(), sha256(body), name);
    assert.equal(sha256(body) === sha256(hashed), same, name);
    assert.equal(value2!.ok, false, name);
  }
});
