import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { MCP_TOOLS, mountMcp } from '../door/mcp.js';
import { RESIDENTS_FILE } from '../door/residents.js';
import { seeded } from '../door/test-core.js';
import type { Lease } from '../types.js';
import { askDoor } from './ask.js';
import { sameAnswers, type Difference, type Sent } from './both.js';
import { HOUR, idOf, type Files, type Opened } from './hours.js';
import { inTime } from './in-time.js';
import { both, get, skip } from './made.js';
import { GRANTS, grantOf, homes, lines, madeId, tell, tokenOf } from './papers.js';
import { homeOf, keyOf } from './rents.js';
import { RENTER, type Town } from './town.js';

/** `/mcp` (mcp.rt, view.rt and routes/mcp.rt) beside the door in TypeScript, whose messages are those of `@modelcontextprotocol/sdk`. */

let clients = 0;
/** Each from another address, so that no limit is met. */
const from = (): Record<string, string> => ({ 'x-forwarded-for': `10.66.${++clients >> 8}.${clients & 255}` });
const ACCEPT = { accept: 'application/json, text/event-stream' };
const post = (body: unknown, headers: Record<string, string> = {}): Sent => ({ method: 'POST', path: '/mcp', body, headers: { ...ACCEPT, ...from(), ...headers } });
const asks = (method: string, params?: unknown, id: unknown = 1): object => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const uses = (name: string, args: unknown = {}, id: unknown = 1): object => asks('tools/call', { name, arguments: args }, id);
const tool = (name: string, args?: unknown, headers?: Record<string, string>): Sent => post(uses(name, args), headers);
const START = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '1' } };
/** The other door says that a 202 comes in parts, and then sends none. */
const QUIET: Difference[] = [{ where: 'header transfer-encoding', a: 'chunked', b: 'none' }, { where: 'header content-length', a: 'none', b: '0' }, { where: 'body', a: '0\r\n\r\n', b: '' }];
/** What a tool said, and whether that is an error. */
const saidBy = async (it: Town, door: number, sent: Sent): Promise<{ text: string; isError: boolean }> => { const { result } = JSON.parse(Buffer.from((await tell(it, door, sent)).body, 'latin1').toString()); return { text: result.content[0].text, isError: result.isError === true }; };

const job = (outputParts: unknown, more: Opened = {}): Opened => ({ ticks: 1, ...more, more: { homeId: undefined, ...more.more }, host: { homeId: undefined, state: 'done', outputParts, ...more.host } as Partial<Lease> });
const withHomes = (leases: Opened[], files: Files = {}, o: Omit<NonNullable<Parameters<typeof both>[0]>, 'files'> = {}): Promise<Town> =>
  both({ ...o, files: (it) => homes(it, leases.map((lease, n) => ({ ...lease, host: { homeId: lease.more && 'homeId' in lease.more ? lease.more.homeId : homeOf(n), ...lease.host } as Partial<Lease> })), files) });
/** Both doors read this output, a part of 48 KiB at a time. */
function gives(it: Town, n: number, output: string | Buffer, parts = Math.max(1, Math.ceil(Buffer.byteLength(output) / 49_152))): void {
  const bytes = Buffer.from(output as string);
  for (let part = 0; part < parts; part++) {
    for (const _ of it.doors) it.hosts[0]!.next({ status: 200, body: { part, parts, data: bytes.subarray(part * 49_152, (part + 1) * 49_152).toString('base64') } }, ({ path }) => path === `/v1/leases/${idOf(n)}/output/${part}`);
  }
}
const rattleJob = (more: object = {}): object => ({ kind: 'rattle', status: 'proved', prove: true, built: true, proved: true, seconds: 12.5, log: 'all done', logTruncated: false, axioms: [], programBytes: 1234, program: 'AAAA', run: { exitCode: 0, signal: null, timedOut: false, stdout: 'hi\n', stderr: '', stdoutTruncated: false, stderrTruncated: false }, ...more });

test('a client of the protocol\'s own package begins, reads the tools and calls each of the nine', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }, job(1)]);
  gives(it, 1, JSON.stringify({ exitCode: 0, stdout: '4\n', stderr: '' }));
  const said = await Promise.all(it.doors.map(async ({ url }) => {
    const client = new Client({ name: 'a-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: from() } }));
    const { tools } = await client.listTools();
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => { const { content, isError } = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }; return { text: content[0]!.text, isError: isError === true }; };
    const pitched = await call('charter_grant_pitch', { name: 'Ada', pitch: 'I would keep a small shop open.', sshKeys: [keyOf(70)] });
    const { grantId, grantToken } = JSON.parse(pitched.text) as Record<string, string>;
    const all = [
      pitched, await call('charter_grant_status', { grantId, grantToken: ` ${grantToken} ` }), await call('charter_offers'), await call('charter_residents'), await call('charter_bounties'), await call('charter_lease', { leaseId: idOf(0) }), await call('charter_lease', { leaseId: idOf(1) }),
      await call('charter_receipt', { leaseId: idOf(1) }), await call('charter_referral_status', { address: RENTER.address }), await call('charter_how_to_rent'),
    ];
    await client.close();
    return { who: [client.getServerVersion(), client.getServerCapabilities(), client.getInstructions()], tools, all };
  }));
  assert.deepEqual(said[1]!.who, said[0]!.who);
  assert.deepEqual(said[1]!.tools, said[0]!.tools);
  assert.deepEqual(said[1]!.tools.map(({ name }) => name).sort(), [...MCP_TOOLS].sort());
  for (const { all } of said) assert.deepEqual(all.map(({ isError }) => isError), Array(10).fill(false));
  // What differs is what each door makes by itself; the next test compares that by its form.
  assert.deepEqual(said[1]!.all.map(({ text }) => text.split('\n').length), said[0]!.all.map(({ text }) => text.split('\n').length));
  assert.deepEqual(JSON.parse(said[1]!.all[6]!.text).output, { exitCode: 0, stdout: '4\n', stderr: '' });
});

test('each tool, with a line in the log for what it asks and none for whom', { skip, timeout: 600_000 }, async () => {
  const at = Date.now() - HOUR;
  const it = await withHomes([{ ticks: 1 }, job(1), job(0), job(17), job(2), job(1), { ticks: 1, more: {}, host: { state: 'closed' } }], {
    [GRANTS]: lines([grantOf(1), grantOf(2, { state: 'declined', reason: 'no "room"\n' })]),
    [RESIDENTS_FILE]: JSON.stringify([{ homeId: homeOf(0), leaseId: idOf(0), web: 'https://a.example', category: 'data', wallet: RENTER.address.toLowerCase(), listedAt: at, selfPaidHours: 1, cardSeenAt: at }]),
  });
  gives(it, 1, JSON.stringify({ stdout: 'x'.repeat(20_001), 7: 1, stderr: null, exitCode: 0, more: { b: [], a: {} } }));
  gives(it, 4, `${JSON.stringify({ pages: [{ url: 'https://a.example', text: 'é'.repeat(30_000), jpegBase64: 'AAAA' }, { error: 'gone', url: null }, 5, null] })}`, 2);
  it.hosts[0]!.next({ status: 404, body: { error: 'gone' } }, ({ path }) => path.endsWith(`${idOf(5)}/output/0`));
  it.hosts[0]!.next({ status: 404, body: { error: 'gone' } }, ({ path }) => path.endsWith(`${idOf(5)}/output/0`));
  await sameAnswers(it, [
    tool('charter_offers'), tool('charter_residents'), tool('charter_bounties'), tool('charter_how_to_rent'), post(asks('tools/call', { name: 'charter_offers' })),
    ...[0, 1, 2, 3, 4, 5, 6, 9].map((n) => tool('charter_lease', { leaseId: idOf(n) })), ...[0, 1, 2, 9].map((n) => tool('charter_receipt', { leaseId: idOf(n) })),
    tool('charter_grant_status', { grantId: madeId(1), grantToken: tokenOf(1) }), tool('charter_grant_status', { grantId: madeId(2), grantToken: `\u00a0${tokenOf(2)}\n` }), tool('charter_grant_status', { grantId: madeId(1), grantToken: 'x' }), tool('charter_grant_status', { grantId: 'x', grantToken: 'x' }),
    ...['a\nb', 'a\rb', 'a\0b', '\u3042', 'aé\u{1f600}', 'é', ' ', 'a\tb', 'a\u0001b', '\u007f'].map((grantToken) => tool('charter_grant_status', { grantId: madeId(1), grantToken })),
    tool('charter_referral_status', { address: RENTER.address }), tool('charter_referral_status', { address: RENTER.address.toLowerCase() }), tool('charter_referral_status', { address: `0x${'0'.repeat(40)}` }), tool('charter_referral_status', { address: RENTER.address.replace(/[a-f]/, (c) => c.toUpperCase()).replace(/[A-F]$/, 'a') }),
  ]);
  const token = tokenOf(1);
  const logs = it.doors.map(({ dataDir }) => readFileSync(join(dataDir, 'requests.jsonl'), 'utf8'));
  assert.equal(logs[1]!.split('\n').filter((line) => line.includes('"ua":"charter-door-mcp"')).length, logs[0]!.split('\n').filter((line) => line.includes('"ua":"charter-door-mcp"')).length);
  const said = it.doors[1]!.said!() + logs[1]!;
  assert.deepEqual([idOf(0), idOf(1), token, madeId(1), '10.66.'].filter((word) => said.includes(word)), []);
});

test('a pitch: what it brings, what the door says of it, and a private key that goes nowhere', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([]);
  const pitches = (more: object = {}, headers?: Record<string, string>): Sent => tool('charter_grant_pitch', { name: 'Ada', pitch: 'A small shop.', sshKeys: [keyOf(1)], ...more }, headers);
  const raw = (args: string): Sent => post(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"charter_grant_pitch","arguments":${args}}}`);
  const key = JSON.stringify(keyOf(30));
  await sameAnswers(it, [
    pitches(), pitches(), pitches({ sshKeys: [keyOf(2)], image: 'charter-hermes', link: 'https://a.example/x', foundVia: 'a "friend"', more: 1 }), pitches({ sshKeys: [keyOf(3)], link: 'https://', foundVia: '' }), pitches({ sshKeys: ['ssh-ed25519 nope'] }), pitches({ sshKeys: [keyOf(4), '-----BEGIN OPENSSH PRIVATE KEY-----'] }),
    pitches({ name: ' ' }), pitches({ sshKeys: [keyOf(5)], name: '\u{1f600}'.repeat(40) }), pitches({ sshKeys: [keyOf(6)], name: `${'\u{1f600}'.repeat(40)}a` }),
    ...['name', 'pitch', 'link', 'foundVia'].map((member) => raw(`{"name":"a","pitch":"b","sshKeys":[${key}],"${member}":"${member === 'link' ? 'https://' : ''}\\ud800"}`)), raw(`{"name":"\\ud800","name":"a \\ufffd","pitch":"b","sshKeys":[${key}]}`),
  ]);
  // Five in an hour, for the client that asks and not for the door.
  const same = from();
  await sameAnswers(it, Array.from({ length: 6 }, (_, n) => pitches({ sshKeys: [keyOf(10 + n)] }, same)));
  await sameAnswers(it, [pitches({ sshKeys: [keyOf(16)] })]);
});

test('the first request of a client, by each version of the protocol and by one that nobody speaks', { skip, timeout: 300_000 }, async () => {
  const it = await both();
  const begins = (more: object = {}, headers?: Record<string, string>): Sent => post(asks('initialize', { ...START, ...more }), headers);
  const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07', '1999-01-01', ''];
  await sameAnswers(it, [
    ...versions.map((protocolVersion) => begins({ protocolVersion })), ...versions.map((version) => begins({}, { 'mcp-protocol-version': version })), ...versions.map((version) => post(asks('ping'), { 'mcp-protocol-version': version })), post(asks('ping'), { 'mcp-session-id': 'a' }),
    begins({ capabilities: { experimental: { a: {}, b: [] }, sampling: { context: {}, tools: {} }, elicitation: {}, roots: { listChanged: true }, tasks: { list: {}, cancel: {}, requests: { sampling: { createMessage: {} }, elicitation: { create: {} }, more: 1 } }, extensions: { a: {} }, more: 5 } }),
    begins({ capabilities: { elicitation: { form: { applyDefaults: true, a: 1 }, url: {} } }, clientInfo: { name: '', version: '', title: 'a', websiteUrl: 'b', description: 'c', icons: [{ src: 'a', mimeType: 'b', sizes: ['c'], theme: 'dark' }], more: 1 }, more: 1 }),
    ...[undefined, {}, { ...START, protocolVersion: 5 }, { ...START, clientInfo: { name: 'a' } }, { ...START, clientInfo: { name: 'a', version: '1', title: 5 } }, { ...START, clientInfo: null }, { ...START, capabilities: [] }, { ...START, capabilities: { roots: 5 } }].map((params) => post(asks('initialize', params))),
    post([asks('initialize', START), asks('ping', undefined, 2)]), post([asks('initialize', START)]), post([asks('initialize', {}), asks('ping', undefined, 2)]), post({ jsonrpc: '2.0', method: 'initialize', params: START }),
    // One without an id gets no answer, and is a first request all the same.
    post([asks('ping'), { jsonrpc: '2.0', method: 'initialize', params: START }]), post([asks('ping'), { jsonrpc: '2.0', method: 'initialize', params: {} }]),
    ...[START, {}].map((params) => post({ jsonrpc: '2.0', method: 'initialize', params }, { 'mcp-protocol-version': 'x' })),
  ], QUIET);
});

test('what is wrong with the first request of a client, in the same words: up to 20 issues all of them, and of more the first 20 and how many are left', { skip, timeout: 600_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  const it = await both();
  const wrong = (count: number): object => ({ ...START, capabilities: { experimental: Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}`, 1])) } });
  const icons = (count: number): object => ({ ...START, clientInfo: { name: 'a', version: '1', icons: Array(count).fill(5) } });
  /** Both answers to one that is wrong. */
  const compare = async (params: unknown): Promise<string> => {
    const body = typeof params === 'string' ? `{"jsonrpc":"2.0","id":1,"method":"initialize","params":${params}}` : asks('initialize', params);
    const [theirs, ours] = await Promise.all([0, 1].map(async (door) => { const { status, body: said } = await tell(it, door, post(body)); return [status, JSON.parse(Buffer.from(said, 'latin1').toString())] as const; }));
    assert.deepEqual(ours, theirs, String(JSON.stringify(params)).slice(0, 2000));
    return ours![1].error?.message ?? '';
  };
  for (const make of [wrong, icons]) {
    for (const count of [1, 19, 20]) assert.equal(JSON.parse(await compare(make(count))).length, count);
    assert.match(await compare(make(21)), /\n\[cut: 1 more issues\]$/);
    assert.match(await compare(make(300)), /\n\[cut: 280 more issues\]$/);
  }
  // The cut may be anywhere in the list, also between the two issues of one member.
  await compare({ ...START, capabilities: { experimental: Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`m${i}`, 1])), elicitation: 5, extensions: { a: 1 } }, clientInfo: 5 });
  await compare('{"protocolVersion":"1","capabilities":{"experimental":{"b":5,"__proto__":5,"constructor":5,"01":5,"-1":5,"10":5,"2":5,"b":6,"c":5,"c":{},"\\"\\n\\u0001\u00e9":5}},"clientInfo":{"name":"a","version":"1"}}');
  const values = [undefined, null, 0, 1.5, 'a', '', true, [], {}, ['a', 5], { a: 1 }];
  const some = (make: Record<string, () => unknown>): unknown => (n(8) === 0 ? pick(values) : Object.fromEntries(Object.entries(make).filter(() => n(2)).map(([name, value]) => [name, n(3) ? value() : pick(values)])));
  const record = (): unknown => (n(6) === 0 ? pick(values) : Object.fromEntries(Array.from({ length: n(9) }, () => [pick(['a', 'b', '7', '12', '01', 'c d', 'toString']), pick(values)])));
  const icon = (): unknown => some({ theme: () => pick(['light', 'dark', 'x']), src: () => 'a', sizes: () => pick([['a'], [5, 'a', null]]), mimeType: () => 'a' });
  let wrongs = 0;
  for (let i = 0; i < 1500; i++) {
    const said = await compare(some({
      clientInfo: () => some({ version: () => '1', description: () => 'a', websiteUrl: () => 'a', icons: () => Array.from({ length: n(5) }, icon), title: () => 'a', name: () => 'a' }),
      protocolVersion: () => '1',
      capabilities: () => some({
        extensions: record, experimental: record,
        tasks: () => some({ requests: () => some({ elicitation: () => some({ create: () => ({}) }), sampling: () => some({ createMessage: () => ({}) }) }), cancel: () => ({}), list: () => ({}) }),
        roots: () => some({ listChanged: () => true }), elicitation: () => some({ url: () => ({}), form: () => some({ applyDefaults: () => true }) }), sampling: () => some({ tools: () => ({}), context: () => ({}) }),
      }),
    }));
    if (said) wrongs++;
  }
  assert.ok(wrongs > 500, String(wrongs));
});

test('what is a message, what is none, and which gets an answer', { skip, timeout: 600_000 }, async () => {
  const it = await both();
  const META = 'io.modelcontextprotocol/related-task';
  const bodies: unknown[] = [
    ...['{}', '[]', '[1]', '[null]', '[[]]', '', 'x', '5', 'null', '{"jsonrpc":"2.0","id":-0,"method":"ping"}', '{"jsonrpc":"2.0","id":1e3,"method":"ping"}', '{"jsonrpc":"2.0","id":-9007199254740991.0,"method":"ping"}', '{"jsonrpc":"2.0","id":1e400,"method":"ping"}', '{"jsonrpc":"2.0","id":1,"id":2,"method":"x","method":"ping"}'],
    ...[1, 'a', '', -1, 0, 1.5, 2 ** 53, null, true, [], {}].map((id) => asks('ping', undefined, id)),
    asks('ping', {}), asks('ping', []), asks('ping', null), asks('ping', 5), asks('ping', { a: 1 }), asks('PING'), asks(''), asks('nope'), asks('resources/list', {}), asks('constructor'), { ...asks('ping'), more: 1 }, { ...asks('ping'), jsonrpc: '1.0' }, { ...asks('ping'), jsonrpc: 2 }, { id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: 1, method: 5 },
    ...[5, null, {}, [], { progressToken: 1 }, { progressToken: 'a' }, { progressToken: 1.5 }, { progressToken: null }, { [META]: {} }, { [META]: { taskId: 5 } }, { [META]: { taskId: 'a', more: 1 } }, { more: 1 }].flatMap((_meta) => [asks('ping', { _meta }), { jsonrpc: '2.0', method: 'a', params: { _meta } }]),
    ...['ping', 'tools/list', 'tools/call', 'initialize', 'nope'].flatMap((method) => [{}, { ttl: 5 }, { ttl: 'a' }, { ttl: null }, 5, null, []].map((task) => asks(method, { ...START, name: 'charter_how_to_rent', task }))),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, { jsonrpc: '2.0', method: 'ping', params: null }, [{ jsonrpc: '2.0', method: 'a' }, { jsonrpc: '2.0', method: 'b' }], [{ jsonrpc: '2.0', method: 'a' }, asks('ping')],
    { jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 1, result: [] }, { jsonrpc: '2.0', result: {} }, { jsonrpc: '2.0', id: 1, result: { _meta: 5 } }, { jsonrpc: '2.0', id: 1, result: {}, error: {} }, { ...asks('ping'), result: {} },
    ...[{ code: 1, message: 'a' }, { code: 1.5, message: 'a' }, { code: 1, message: 5 }, { code: 1, message: 'a', data: 1, more: 1 }, [], 5, null].flatMap((error) => [{ jsonrpc: '2.0', id: 1, error }, { jsonrpc: '2.0', error }]), { jsonrpc: '2.0', id: null, error: { code: 1, message: 'a' } },
    asks('tools/list'), asks('tools/list', { cursor: 'a' }), asks('tools/list', { cursor: 5 }), asks('tools/list', { cursor: null }), asks('tools/call'), asks('tools/call', {}), asks('tools/call', { name: 5 }), asks('tools/call', { name: 5, arguments: 5 }),
    [asks('ping'), asks('nope', undefined, '1'), asks('ping', undefined, 'b'), uses('charter_how_to_rent', {}, 4)], [asks('ping', undefined, 1), asks('ping', undefined, 1)], [asks('ping'), {}],
    Array.from({ length: 100 }, (_, i) => asks('ping', undefined, i)), Array.from({ length: 101 }, (_, i) => asks('ping', undefined, i)), Array.from({ length: 101 }, () => 1),
  ];
  await sameAnswers(it, bodies.map((body) => post(body)), QUIET);
});

test('what is asked for in the head: the types, the method and the path, and what a browser is told', { skip, timeout: 300_000 }, async () => {
  const it = await both();
  const ping = asks('ping');
  await sameAnswers(it, [
    ...['', '*/*', 'application/json', 'text/event-stream', 'text/event-stream,application/json', 'APPLICATION/JSON, TEXT/EVENT-STREAM', 'application/json;q=0, text/event-stream;q=0'].map((accept) => post(ping, { accept })), { ...post(ping), headers: from() }, { ...post('{}'), headers: from() },
    ...['text/plain', 'application/json; charset=utf-8', 'Application/JSON', 'application/jsonx', 'text/plain; a=application/json', 'application/json;', ''].map((type) => post(ping, { 'content-type': type })), { ...post(undefined) }, { ...post(undefined, { 'content-type': 'application/json' }) }, post(undefined, { 'content-type': 'application/json', 'content-length': '0' }),
    ...['GET', 'DELETE', 'PUT', 'OPTIONS', 'HEAD', 'PATCH'].map((method) => ({ method, path: '/mcp', headers: { ...ACCEPT, ...from() } })), { method: 'OPTIONS', path: '/mcp', headers: { origin: 'https://a.example', 'access-control-request-method': 'POST' } }, { method: 'DELETE', path: '/mcp', body: ping }, { method: 'GET', path: '/mcp', headers: { 'last-event-id': '1', accept: 'text/event-stream' } },
    { ...post(ping), path: '/MCP/' }, { ...post(ping), path: '/mcp?a=b' }, { ...post(ping), path: '/mcp/x' }, { ...post(ping), path: '/v1/mcp' }, post(ping, { origin: 'https://a.example' }), post(ping, { 'if-none-match': '*' }), post('{"a":1'), post(`"${'a'.repeat(33_000)}"`),
  ]);
});

test('arguments that no tool takes, and tools that there are not', { skip, timeout: 600_000 }, async () => {
  const it = await both();
  const LIKE = { name: 'a', pitch: 'b', sshKeys: ['c'] };
  const odd = [undefined, null, 5, 1.5, true, '', ' ', 'x', [], ['a'], ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], {}, 'x'.repeat(80), 'x'.repeat(81), 'x'.repeat(200), 'x'.repeat(201), 'https://', 'http://a', `https://${'\u{1f600}'.repeat(96)}`, `https://${'\u{1f600}'.repeat(97)}`, 'charter-home', '-----BEGIN PRIVATE KEY-----'];
  await sameAnswers(it, [
    ...['nope', '', 'charter_Offers', 'a "b"\n'].map((name) => tool(name)), ...[null, [], 5, 'a'].map((args) => tool('charter_lease', args)), ...odd.map((leaseId) => tool('charter_lease', { leaseId })), ...['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `${'a'.repeat(32)}\n`].map((leaseId) => tool('charter_receipt', { leaseId })),
    ...odd.flatMap((v) => ['name', 'pitch', 'sshKeys', 'image', 'link', 'foundVia'].filter(() => v !== 'x' && v !== ' ').map((member) => tool('charter_grant_pitch', { ...LIKE, name: undefined, [member]: v }))), tool('charter_grant_pitch', { ...LIKE, name: '\u{1f600}'.repeat(41), pitch: 'x'.repeat(2001) }),
    ...[[1, 'a', null], [['a']], ['x'.repeat(1023), 'x'.repeat(1024)], ['\u{1f600}'.repeat(512)], [Array(1024).fill(1)], Array(9).fill('x'.repeat(1024)), [undefined]].map((sshKeys) => tool('charter_grant_pitch', { ...LIKE, name: 5, sshKeys })),
    ...odd.map((v) => tool('charter_grant_status', { grantId: v, grantToken: v })), tool('charter_grant_status', { grantId: 'a/../b', grantToken: 'x' }), tool('charter_grant_status', { grantId: 'a'.repeat(65), grantToken: 'x' }), ...['0X', '0x', `0x${'g'.repeat(40)}`, `0x${'a'.repeat(41)}`, 5].map((address) => tool('charter_referral_status', { address })),
  ]);
});

test('60 posts of one address in a minute, and the limits of what the tools ask, which count for their caller', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }]);
  const same = from();
  await sameAnswers(it, [...Array.from({ length: 58 }, (_, i) => post(i % 2 ? {} : asks('ping'), same)), { method: 'GET', path: '/mcp', headers: same }, tool('charter_offers', {}, same), post(asks('ping'), { ...same, accept: 'x' }), post(asks('ping'), same), post(asks('ping')), { method: 'GET', path: '/mcp', headers: same }]);
  const reader = from();
  const reads = (n: number): object[] => Array.from({ length: n }, (_, i) => uses('charter_lease', { leaseId: 'c'.repeat(32) }, i));
  await sameAnswers(it, [post(reads(100), reader), post(reads(20), reader), tool('charter_lease', { leaseId: idOf(0) }, reader), tool('charter_receipt', { leaseId: idOf(0) }, reader), tool('charter_residents', {}, reader), tool('charter_bounties', {}, reader), tool('charter_referral_status', { address: RENTER.address }, reader), get(`/v1/leases/${idOf(0)}`, reader), tool('charter_lease', { leaseId: idOf(0) })]);
});

test('a door that believes nobody\'s word for an address counts what the tools ask for itself, as the other does', { skip, timeout: 300_000 }, async () => {
  const it = await both({ settings: { CHARTER_DOOR_TRUST_PROXY: '' } });
  const pitches = (n: number): Sent => tool('charter_grant_pitch', { name: 'Ada', pitch: 'A small shop.', sshKeys: [keyOf(n)] });
  await sameAnswers(it, [1, 2, 3, 4, 5, 6].map(pitches));
  assert.match((await saidBy(it, 1, pitches(7))).text, /rate_limited/);
  // Also for one who comes from elsewhere: what the tools ask comes from the door itself.
  const { headers, body } = pitches(8);
  const elsewhere = await Promise.all(it.doors.map(({ url }) => new Promise<string>((done, failed) => {
    const req = request(`${url}/mcp`, { method: 'POST', agent: false, localAddress: '127.0.0.9', headers: { ...headers, 'content-type': 'application/json' } }, (res) => { let text = ''; res.on('data', (some) => (text += some)).on('end', () => done(text)); });
    req.on('error', failed).end(JSON.stringify(body));
  })));
  assert.equal(elsewhere[1], elsewhere[0]);
  assert.match(elsewhere[1]!, /rate_limited/);
});

test('a door without bounties, without receipts to give, and with no offers', { skip, timeout: 300_000 }, async () => {
  const it = await both({ settings: { CHARTER_BOUNTIES_OPEN_AT: '', CHARTER_RECURRING_BOUNTIES: '' } });
  await sameAnswers(it, [tool('charter_bounties'), tool('charter_offers'), tool('charter_residents')]);
  assert.deepEqual(JSON.parse((await saidBy(it, 1, tool('charter_bounties'))).text).bounties, []);
});

test('a host that says nothing keeps a tool for 25 seconds, and a post for two minutes', { skip, timeout: 400_000 }, async () => {
  const it = await withHomes(Array.from({ length: 7 }, () => ({ ticks: 1 })));
  const hang = (n: number, times: number): void => { for (let i = 0; i < times; i++) it.hosts[0]!.next('hang', ({ path }) => path === `/v1/leases/${idOf(n)}`); };
  hang(0, 2);
  const began = Date.now();
  const late = await Promise.all([0, 1].map(async (door) => [await saidBy(it, door, tool('charter_lease', { leaseId: idOf(0) })), Math.round((Date.now() - began) / 1000)]));
  assert.deepEqual(late[1], late[0]);
  assert.deepEqual(late[1], [{ text: 'Error: The operation was aborted due to timeout', isError: true }, 25]);
  // The other door asks them all at once.
  for (let n = 1; n < 7; n++) hang(n, 1);
  const start = Date.now();
  const { headers, body: asked } = post([...Array.from({ length: 6 }, (_, i) => uses('charter_lease', { leaseId: idOf(1 + i) }, i)), uses('charter_offers', {}, 'last'), asks('ping', undefined, 'ping')]);
  const body = await (await fetch(`${it.doors[1]!.url}/mcp`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(asked) })).text();
  const took = Date.now() - start;
  assert.ok(took > 119_000 && took < 126_000, `${took} ms`);
  const all = JSON.parse(body) as Array<{ id: unknown; result: { content?: Array<{ text: string }> } }>;
  assert.deepEqual(all.map(({ id }) => id), [0, 1, 2, 3, 4, 5, 'last', 'ping']);
  assert.deepEqual([...all.slice(0, 7).map(({ result }) => result.content![0]!.text), all[7]!.result], [...Array(7).fill('Error: The operation was aborted due to timeout'), {}]);
});

test('a door that ends lets the call of a post end that is under way, and begins no other', { skip, timeout: 200_000 }, async () => {
  const it = await withHomes(Array.from({ length: 4 }, () => ({ ticks: 1 })), {}, { doors: ['rattle'] });
  it.hosts[0]!.calls.length = 0;
  for (let n = 0; n < 4; n++) it.hosts[0]!.next('hang', ({ path }) => path === `/v1/leases/${idOf(n)}`);
  const began = Date.now();
  const said = tell(it, 0, post([0, 1, 2, 3].map((n) => uses('charter_lease', { leaseId: idOf(n) }, n))));
  await sleep(1000);
  await inTime(() => assert.equal(it.hosts[0]!.calls.length, 1));
  // Not by `stop`, which waits for a few seconds only.
  const pid = it.doors[0]!.pid()!;
  process.kill(pid, 'SIGTERM');
  const all = JSON.parse((await said).body) as Array<{ result: { content: Array<{ text: string }> } }>;
  assert.deepEqual(all.map(({ result }) => result.content[0]!.text), Array(4).fill('Error: The operation was aborted due to timeout'));
  assert.equal(it.hosts[0]!.calls.length, 1);
  const isThere = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (; isThere(); await sleep(50)) assert.ok(Date.now() - began < 32_000, 'it has not ended');
});

test('a client who has left while a tool of its post is asking: no other tool asks', { skip, timeout: 200_000 }, async () => {
  const it = await withHomes(Array.from({ length: 5 }, () => ({ ticks: 1 })), {}, { doors: ['rattle'] });
  const asked = (): string[] => it.hosts[0]!.calls.map(({ path }) => path).filter((path) => path.startsWith('/v1/leases/'));
  const { hostname, port } = new URL(it.doors[0]!.url);
  const leaves = async (ns: number[], end: (it: ReturnType<typeof connect>) => void): Promise<void> => {
    it.hosts[0]!.calls.length = 0;
    it.hosts[0]!.next('slow', ({ path }) => path === `/v1/leases/${idOf(ns[0]!)}`);
    const socket = connect(Number(port), hostname);
    socket.on('error', () => {});
    const body = JSON.stringify(ns.map((n) => uses('charter_lease', { leaseId: idOf(n) }, n)));
    // The start of a next request does not hide it.
    socket.write(`POST /mcp HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nAccept: ${ACCEPT.accept}\r\nX-Forwarded-For: ${from()['x-forwarded-for']}\r\nContent-Length: ${body.length}\r\n\r\n${body}GET /v1/offers HTTP/1.1\r\n`);
    // As soon as the host is asked, which answers after 1.5 seconds.
    await inTime(() => assert.equal(asked().length, 1));
    end(socket);
    await sleep(4000);
    assert.deepEqual(asked(), [`/v1/leases/${idOf(ns[0]!)}`]);
  };
  await leaves([0, 1, 2], (socket) => socket.destroy());
  await leaves([1, 2, 3], (socket) => socket.resetAndDestroy());
  // Who stays gets all of them, and what was sent early of the next request is not lost.
  it.hosts[0]!.calls.length = 0;
  it.hosts[0]!.next('slow', ({ path }) => path === `/v1/leases/${idOf(2)}`);
  const socket = connect(Number(port), hostname);
  const body = JSON.stringify([2, 3, 4].map((n) => uses('charter_lease', { leaseId: idOf(n) }, n)));
  let said = '';
  socket.on('data', (part) => { said += part; });
  socket.write(`POST /mcp HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nAccept: ${ACCEPT.accept}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  await sleep(300);
  socket.write('GET /healthz HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
  await once(socket, 'close');
  assert.equal(asked().length, 3);
  assert.equal(said.match(/HTTP\/1\.1 \d+/g)!.length, 2, said.slice(-600));
  assert.ok(!said.includes('isError'));
});

/** For posts of this kind (api.rt). */
const PLACES = 16;

test('as many at once as there are places, each with tools that ask the door again, all end', { skip, timeout: 200_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }, job(1)], {}, { doors: ['rattle'] });
  const all = Array.from({ length: PLACES }, (_, i) => post([uses('charter_offers', {}, 1), uses('charter_residents', {}, 2), uses('charter_bounties', {}, 3), uses('charter_lease', { leaseId: idOf(i % 2) }, 4)]));
  // Then the lists and the leases are known, and nobody has to wait for a host.
  await tell(it, 0, all[0]!);
  await tell(it, 0, all[1]!);
  const began = Date.now();
  const said = await Promise.all(all.map((sent) => tell(it, 0, sent)));
  assert.ok(Date.now() - began < 60_000);
  assert.deepEqual(said.map(({ status }) => status), Array(PLACES).fill(200));
  for (const { body } of said) assert.deepEqual((JSON.parse(body) as Array<{ id: number; result: { isError?: boolean } }>).map(({ id, result }) => [id, result.isError]), [1, 2, 3, 4].map((id) => [id, undefined]), body.slice(0, 600));
  assert.equal((await saidBy(it, 0, tool('charter_offers'))).isError, false);
});

test('as many at once as there are places who read the longest output that is shown whole, and the memory that it takes', { skip, timeout: 200_000 }, async (t) => {
  const it = await withHomes([job(16)], {}, { doors: ['rattle'] });
  const door = it.doors[0]!;
  // A member that no job of today has is not cut, and each unit of it is six bytes here and seven in the answer.
  const whole = `{"exitCode":0,"more":"${'\\u0001'.repeat(131_060)}"}`.padEnd(16 * 49_152);
  mkdirSync(join(door.dataDir, 'output', idOf(0)), { recursive: true });
  for (let part = 0; part < 16; part++) writeFileSync(join(door.dataDir, 'output', idOf(0), `${part}.json`), JSON.stringify({ part, parts: 16, data: Buffer.from(whole.slice(part * 49_152, (part + 1) * 49_152)).toString('base64') }), { mode: 0o600 });
  const mib = (): number => Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  // It is over, so its host is asked once.
  assert.equal((await saidBy(it, 0, tool('charter_lease', { leaseId: idOf(0) }))).isError, false);
  const before = mib();
  const began = Date.now();
  const all = Promise.all(Array.from({ length: PLACES }, () => tell(it, 0, tool('charter_lease', { leaseId: idOf(0) }))));
  const start = Date.now();
  assert.equal((await tell(it, 0, get('/v1/door'))).status, 200);
  const beside = Date.now() - start;
  assert.deepEqual((await all).map(({ status, body }) => [status, body.length > 900_000]), Array(PLACES).fill([200, true]));
  t.diagnostic(`${before.toFixed(1)} MiB before, ${mib().toFixed(1)} MiB at the highest, ${Date.now() - began} ms, a free read beside them ${beside} ms`);
  assert.ok(mib() < 256, `${mib()} MiB`);
});

test('what differs from the other door, in what no client sends', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([job(1), job(1), job(1), job(1)]);
  const ofOurs = async (body: unknown): Promise<any> => { const answer = await tell(it, 1, post(body)); return [answer.status, answer.body === '' ? '' : JSON.parse(answer.body)]; };
  // A request that the same post takes back: the other door never answers that post.
  assert.deepEqual(await ofOurs([asks('ping'), { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }]), [200, { result: {}, jsonrpc: '2.0', id: 1 }]);
  // A name that every object of JavaScript has.
  assert.match((await saidBy(it, 0, tool('constructor'))).text, /Tool constructor disabled/);
  assert.match((await saidBy(it, 1, tool('constructor'))).text, /Tool constructor not found/);
  // Half of a pair in the name of a capability.
  const named = await Promise.all([0, 1].map(async (door) => JSON.parse(Buffer.from((await tell(it, door, post(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1","capabilities":{"experimental":{"a\\ud800":5}},"clientInfo":{"name":"a","version":"1"}}}`))).body, 'latin1').toString()).error.message));
  assert.ok(named[0].includes('"a\\ud800"') && named[1].includes('"a\ufffd"'), JSON.stringify(named));
  // Half of a pair, in a post of more than one message: it is taken for U+FFFD.
  const [, half] = await ofOurs(`[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"charter_grant_pitch","arguments":{"name":"\\ud800","pitch":"b","sshKeys":[${JSON.stringify(keyOf(1))}]}}}]`);
  assert.equal(half.result.isError, undefined);
  // The same in what a host says. It is one unit for both, so a text is cut at the same place.
  gives(it, 0, `{"stdout":"a\\ud800${'b'.repeat(19_999)}"}`);
  const shown = await Promise.all([0, 1].map((door) => saidBy(it, door, tool('charter_lease', { leaseId: idOf(0) }))));
  assert.ok(shown[0]!.text.includes('"a\\ud800bb') && shown[1]!.text.includes('"a\ufffdbb'));
  assert.ok(shown.every(({ text }) => text.includes('b\\n[cut: 1 more characters')));
  // Half of a pair in a token, in a post of more than one message.
  const [, token] = await ofOurs(`[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"charter_grant_status","arguments":{"grantId":"${'a'.repeat(32)}","grantToken":"a\\ud800"}}}]`);
  assert.match(token.result.content[0].text, /index 1 has a value of 65533 /);
  // A type with parameters that are none, and a comma.
  const typed = await Promise.all([0, 1].map((door) => tell(it, door, post(asks('ping'), { 'content-type': 'application/json; a, b' }))));
  assert.deepEqual(typed.map(({ status }) => status), [415, 200]);
  // An output of very many values, or of very many levels, is the start of its text and not taken apart.
  for (const [n, output] of [`{"stdout":"x","more":[${Array(5000).fill('0').join()}]}`, `{"stdout":"x","more":${'['.repeat(70)}${']'.repeat(70)}}`].entries()) {
    gives(it, 1 + n, output);
    const [theirs, ours] = await Promise.all([0, 1].map(async (door) => JSON.parse((await saidBy(it, door, tool('charter_lease', { leaseId: idOf(1 + n) }))).text).output));
    assert.equal(theirs.stdout, 'x');
    assert.equal(JSON.stringify(ours).includes('{\\"stdout\\":\\"x\\",\\"more\\":['), true, JSON.stringify(ours).slice(0, 300));
  }
  // What a host says is wrong, whose 60th unit is the first half of a pair.
  it.hosts[0]!.next({ status: 404, body: { error: `${'a'.repeat(59)}\u{1f600}` } }, ({ path }) => path.includes('/output/'));
  const cut = await Promise.all([0, 1].map((door) => saidBy(it, door, tool('charter_lease', { leaseId: idOf(3) }))));
  assert.deepEqual(cut.map(({ text }) => text), ['\ud83d', '\ufffd'].map((half) => `Error: output part 0 answered ${'a'.repeat(59)}${half}`));
  // A client that ends its half of the connection, and still reads.
  const halves = await Promise.all([0, 1].map(async (door) => {
    const { hostname, port } = new URL(it.doors[door]!.url);
    const socket = connect({ port: Number(port), host: hostname, allowHalfOpen: true });
    let came = '';
    socket.on('data', (part) => { came += part; });
    socket.on('error', () => {});
    const body = JSON.stringify(uses('charter_lease', { leaseId: idOf(0) }));
    socket.end(`POST /mcp HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nAccept: ${ACCEPT.accept}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await sleep(2000);
    if (door === 1) await inTime(() => assert.ok(came.includes('aborted due to timeout'), came.slice(-300)));
    socket.destroy();
    return came;
  }));
  assert.equal(halves[0], '');
  assert.ok(halves[1]!.includes('aborted due to timeout'), halves[1]!.slice(-300));
  // An object with a length, where a text belongs.
  assert.match((await saidBy(it, 1, tool('charter_grant_status', { grantId: 'a', grantToken: { length: 900 } }))).text, /received object at grantToken$/);
});

test('messages made of the parts of others: 20,000, in posts of 100 and alone', { skip, timeout: 900_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  const it = await both();
  const values = [undefined, undefined, null, 0, 1, -1, 1.5, 1e21, 'a', '', '2.0', 'ping', true, [], {}, ['a'], { a: 1 }, { _meta: {} }, { _meta: 5 }];
  const params = (): unknown => pick([undefined, undefined, {}, START, { ...START, [pick(['protocolVersion', 'capabilities', 'clientInfo', '_meta', 'task'])]: pick(values) }, { name: pick(['charter_how_to_rent', 'charter_lease', 'nope', 5]), arguments: pick([undefined, {}, { leaseId: pick(values) }, pick(values)]), task: pick([undefined, undefined, undefined, pick(values)]) }, { cursor: pick(values) }, pick(values)]);
  const message = (id: number): unknown => {
    const it: Record<string, unknown> = { jsonrpc: '2.0', id, method: pick(['ping', 'initialize', 'tools/list', 'tools/call', 'tools/call', 'nope', 'notifications/a']), params: params() };
    if (n(12) === 0) it[pick(['jsonrpc', 'id', 'method', 'params', 'result', 'error', 'more'])] = pick(values);
    return it;
  };
  let count = 0;
  while (count < 20_000) {
    const size = pick([1, 1, 2, 100, 100]);
    const all = Array.from({ length: size }, (_, i) => message(i));
    const body = JSON.stringify(size === 1 && n(2) ? all[0] : all);
    if (body.length > 32_000) continue;
    // Two requests with one id: README.md has what differs there.
    const ids = all.map((one) => (one as { id?: unknown }).id).filter((id) => id !== undefined);
    if (new Set(ids).size < ids.length) continue;
    const headers = { ...ACCEPT, ...from(), ...(n(6) ? {} : { 'mcp-protocol-version': pick(['2025-06-18', 'x']) }) };
    const [theirs, ours] = await Promise.all([0, 1].map((door) => tell(it, door, { method: 'POST', path: '/mcp', headers, body })));
    // A batch with one bad message is refused as a whole, so most of what is compared there is that.
    assert.deepEqual([ours!.status, ours!.body], [theirs!.status, theirs!.status === 202 ? '' : theirs!.body], body.slice(0, 3000));
    count += size;
  }
});

test('the outputs of jobs, and any other text of a host, as the other door shows them: 6,000 made ones', { skip, timeout: 900_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  // The other door's own code, before a door that has one lease with this output.
  let output = Buffer.alloc(0);
  let lease: object = {};
  let clock = 0;
  const app = express();
  app.use(express.json());
  mountMcp(app, () => clock);
  app.get('/v1/leases/:id', (_req, res) => void res.json({ lease }));
  app.get('/v1/leases/:id/output/:n', (_req, res) => void res.json({ data: output.toString('base64') }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const theirs = async (): Promise<string> => {
    clock += 60_001;
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, { method: 'POST', headers: { ...ACCEPT, 'content-type': 'application/json' }, body: JSON.stringify(uses('charter_lease', { leaseId: idOf(0) })) });
    return ((await res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
  };
  const piece = (): string => pick(['a', '"', '\\', '\n', '\u0001', '\u007f', 'é', '\u2028', '\u{1f600}', '\ufffd', '</script>', 'x'.repeat(n(50))]);
  const text = (): string => { const some = Array.from({ length: n(6) }, piece).join(''); return pick([some, some, some, `${'y'.repeat(9_990 + n(20))}${some}${'\u{1f600}'.repeat(pick([1, 4_995, 5_005]))}${some}`, `${'z'.repeat(19_990 + n(20))}\u{1f600}${some}`]); };
  const NUMBERS = ['0', '-0', '1', '-7', '1.50', '1e3', '1E-7', '0.000001', '0.0000012345', '123456789012345678901', '1e21', '1.7976931348623157e308', '1e400', '-1e400', '5e-324', '9007199254740993', '0.1', '100', '1e-400', '4.35', '12345.678901234567'];
  /** JSON as text, since JavaScript would write another number than it was given. Without half of a pair, which no question to the door may have: the test above has it. */
  const any = (depth = 0): string => {
    const what = n(depth > 3 ? 5 : 8);
    if (what === 0) return pick(['null', 'true', 'false']);
    if (what <= 2) return pick(NUMBERS);
    if (what <= 4) return n(9) ? JSON.stringify(text().slice(0, 60).replace(/[\ud800-\udbff]$/, '')) : pick(['"\\ud83d\\ude00"', '"\\/"']);
    if (what === 5) return `[${Array.from({ length: n(4) }, () => any(depth + 1)).join(',')}]`;
    return `{${Array.from({ length: n(5) }, () => `${JSON.stringify(pick(['a', 'b', '2', '10', '01', 'é', 'a"', '-1', '4294967295', '4294967294', 'url', 'stdout']))}:${any(depth + 1)}`).join(',')}}`;
  };
  const object = (names: Record<string, () => string>): string => `{${Object.entries(names).flatMap(([name, value]) => (n(8) ? [`${JSON.stringify(name)}:${n(12) ? value() : any()}`] : [])).join(',')}}`;
  const words = (): string => JSON.stringify(text());
  const flag = (): string => pick(['true', 'true', 'false']);
  const run = (): string => pick([object({ exitCode: () => pick(['0', '1', '-9', 'null', '1.5', '1e30', '3.0']), signal: () => pick(['null', '"SIGKILL"', words()]), timedOut: () => pick(['true', 'false', 'false']), stdout: words, stderr: words, stdoutTruncated: flag, stderrTruncated: flag }), object({ error: words }), 'null']);
  const made = (): string => pick([
    () => object({ kind: () => '"rattle"', status: () => pick(['"proved"', '"built"', '"failed"', '"timed_out"', '"x"']), prove: flag, built: flag, proved: flag, seconds: () => pick(NUMBERS), log: words, logTruncated: flag, axioms: () => `[${Array.from({ length: n(5) }, () => pick([words, words, any])()).join(',')}]`, programBytes: () => pick(NUMBERS), program: () => '"AAAA"', run }),
    () => object({ kind: () => '"rattle"', status: () => pick(['"proved"', '"built"', '"failed"', '"timed_out"']), prove: flag, built: flag, proved: flag, log: words, run }),
    () => object({ exitCode: () => pick(NUMBERS), stdout: words, stderr: words, 7: any, more: any }),
    () => `{"pages":[${Array.from({ length: n(4) }, () => (n(6) ? object({ url: words, error: () => pick([words(), '""', '0', any()]), text: words, jpegBase64: () => pick(['"AAAA"', '""', 'null', '1e-400']) }) : any())).join(',')}]}`,
    () => any(), () => any(), () => text(), () => `\ufeff${any()}`,
  ])();
  const [outputs, wanted]: [string[], string[]] = [[], []];
  lease = { state: 'done', outputParts: 1 };
  for (let i = 0; i < 3000; i++) {
    output = n(30) ? Buffer.from(made()) : Buffer.from([...Array.from({ length: n(20) }, () => n(256)), 0xf0, 0x9f, 0x98]);
    outputs.push(output.toString('base64'));
    wanted.push(await theirs());
  }
  const shown = await askAll('V', outputs.map((it) => JSON.stringify(it))) as string[];
  const inside = (all: string): string => all.slice(all.indexOf('"output": ') + 10, -2).replace(/\n {2}/g, '\n');
  for (const [i, ours] of shown.entries()) assert.equal(ours, inside(wanted[i]!), Buffer.from(outputs[i]!, 'base64').toString().slice(0, 2000));
  // Any JSON of a lease: the name that is a number comes first in both.
  const values: string[] = Array.from({ length: 3000 }, () => any());
  const others = await askAll('V', values.map((it) => `[${it}]`)) as string[];
  // As the tools of the other door write it.
  for (const [i, ours] of others.entries()) assert.equal(ours, JSON.stringify(JSON.parse(values[i]!), null, 2), values[i]);
});

/** In questions of 100, each of which is JSON already. */
async function askAll(op: string, all: string[]): Promise<unknown[]> {
  const questions = Array.from({ length: Math.ceil(all.length / 100) }, (_, i) => ({ op, bytes: Buffer.from(`[${all.slice(i * 100, (i + 1) * 100).join(',')}]`) }));
  return (await askDoor(questions, [], 300_000)).flatMap(({ ok, bytes }) => { assert.ok(ok, bytes.toString()); return JSON.parse(bytes.toString()) as unknown[]; });
}
