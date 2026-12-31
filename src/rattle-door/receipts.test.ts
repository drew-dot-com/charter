import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateKeyToAccount } from 'viem/accounts';
import { canonicalCid, leaseRefOf, messageOf, verifyReceipt, type SignedReceipt } from '../door/receipts.js';
import { seeded } from '../door/test-core.js';
import type { Lease } from '../types.js';
import { askJson } from './ask.js';
import { sameAnswers, type Sent } from './both.js';
import { HOUR, idOf, keysBetween, leaseIn, withLeases, type Opened, type Way } from './hours.js';
import { each, killedBefore, logged, nameOf, noStrace, writesIn, type Write } from './killed.js';
import { get, skip } from './made.js';
import { tell } from './papers.js';
import { BILLER_ADDRESS, DOOR, FUND_ADDRESS, RENTER, type Call, type HostAnswer, type Town } from './town.js';

/** Signed receipts (receipt.rt and routes/receipts.rt) beside the door in TypeScript: that of a job for its whole output, and that of a home for what its holder declares. */

const sha = (it: Buffer | string): string => createHash('sha256').update(it).digest('hex');
const at = (n: number): string => `/v1/leases/${idOf(n)}/receipt`;
const wants = (n: number): Sent => get(at(n));
const declares = (n: number, body: unknown = { sha256: 'ab'.repeat(32) }): Sent => ({ method: 'POST', path: at(n), body });
const isOutput = ({ path }: Call): boolean => path.includes('/output/');
const isReceipt = (path: string): boolean => path === '/v1/receipt';
const calls = (it: Town, door: number, is: (call: Call) => boolean = () => true): number => it.hosts.flatMap((host) => host.calls).filter((call) => call.door === door && is(call)).length;
/** The number that the bytes write, in base58. */
const base58 = (it: Buffer): string => { let n = BigInt(`0x${it.toString('hex')}`); let out = ''; for (; n > 0n; n /= 58n) out = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(n % 58n)]! + out; return out; };
/** A job that is done, with so many parts of output at its host. */
const job = (parts = 1, ticks = 1, more: object = {}, host: object = {}): Opened => ({ ticks, more: { homeId: undefined, image: 'charter-job-fetch', ...more }, host: { homeId: undefined, state: 'done', outputParts: parts, ...host } as Partial<Lease> });
const PART = 48 * 1024;
/** The bytes of a part of an output. */
const bytesOf = (n: number, length = PART): Buffer => Buffer.alloc(length, `part ${n} `);
const partOf = (n: number, parts: number, bytes = bytesOf(n)): string => JSON.stringify({ part: n, parts, data: bytes.toString('base64') });
/** Puts parts where a door keeps them. */
function keep(dataDir: string, lease: number, texts: Record<number, string>): void {
  mkdirSync(join(dataDir, 'output', idOf(lease)), { recursive: true, mode: 0o700 });
  for (const [n, text] of Object.entries(texts)) writeFileSync(join(dataDir, 'output', idOf(lease), `${n}.json`), text, { mode: 0o600 });
}
const fileOf = (it: Town, n: number, door = 1): string => join(it.doors[door]!.dataDir, 'receipts', `${idOf(n)}.json`);
const readBody = async (it: Town, door: number, sent: Sent): Promise<[number, any]> => { const { status, body } = await tell(it, door, sent); return [status, JSON.parse(body)]; };

test('a job that is done gets one receipt for its whole output: signed by the wallet that pays hosts, without the id of the lease, kept for the door alone and given again as it is with no call', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([job(), job(3), job(1, 2, { image: undefined })]);
  for (const n of [0, 1, 2]) it.hosts[0]!.next({ status: 200, raw: partOf(n, 3, bytesOf(n, 5 + n)) }, ({ path }) => path === `/v1/leases/${idOf(1)}/output/${n}`);
  await sameAnswers(it, [wants(0), wants(1), wants(2)]);
  const before = [calls(it, 0), calls(it, 1)];
  const whole = Buffer.concat([0, 1, 2].map((n) => bytesOf(n, 5 + n)));
  for (const door of [0, 1]) {
    const [status, signed] = await readBody(it, door, wants(1)) as [number, SignedReceipt];
    assert.equal(status, 200);
    const { receipt } = signed;
    assert.deepEqual([receipt.kind, receipt.sha256, receipt.bytes, receipt.leaseRef, receipt.payer, receipt.ticksPaid, receipt.image], ['job', sha(whole), whole.length, leaseRefOf(idOf(1)), RENTER.address.toLowerCase(), 1, 'charter-job-fetch']);
    assert.deepEqual([signed.signer, await verifyReceipt(signed), JSON.stringify(signed).includes(idOf(1))], [DOOR.address, true, false]);
    assert.equal(readFileSync(fileOf(it, 1, door), 'utf8'), (await tell(it, door, wants(1))).body);
    assert.deepEqual([statSync(fileOf(it, 1, door)).mode & 0o777, statSync(join(it.doors[door]!.dataDir, 'receipts')).mode & 0o777], [0o600, 0o700]);
  }
  await sameAnswers(it, [wants(0), wants(1)]);
  assert.deepEqual([calls(it, 0), calls(it, 1)], before);
});

test('who has no receipt of a job: an unknown lease, a home, one that is not paid, one that runs or has no output, and the payer is left out if it is the fund or the biller', { skip, timeout: 600_000 }, async () => {
  const done = (host: object): Opened => job(1, 1, {}, host);
  const it = await withLeases([
    { ticks: 1 }, job(1, 0), done({ state: 'running', outputParts: undefined }), done({ state: 'closed' }), ...[undefined, 0, 172, 1.5, '1', null].map((outputParts) => done({ outputParts })), job(), job(),
    job(1, 1, { payer: FUND_ADDRESS.toUpperCase().replace('0X', '0x') }), job(1, 1, { payer: BILLER_ADDRESS }), job(1, 1, { payer: undefined }),
  ]);
  // An output of no bytes.
  it.hosts[0]!.next({ status: 200, raw: partOf(0, 1, Buffer.alloc(0)) }, ({ path }) => path.includes(`${idOf(10)}/output`));
  await sameAnswers(it, [get(`/v1/leases/${'0'.repeat(32)}/receipt`), get('/v1/leases/%zz/receipt'), { method: 'PUT', path: at(0), body: {} }, ...Array.from({ length: 15 }, (_, n) => wants(n))]);
  const payers = await Promise.all([11, 12, 13, 14].map(async (n) => (await readBody(it, 1, wants(n)))[1].receipt.payer));
  assert.deepEqual(payers, [RENTER.address.toLowerCase(), undefined, undefined, undefined]);
});

test('a payer that the ledger has in capitals, as no door writes it, gets a receipt from the other door alone: the key program reads another payer there', { skip, timeout: 120_000 }, async () => {
  const it = await withLeases([job(1, 1, { payer: `0x${'AB'.repeat(20)}` })]);
  const [[one, theirs], [two, mine]] = await Promise.all([0, 1].map((door) => readBody(it, door, wants(0)))) as [[number, any], [number, any]];
  assert.deepEqual([one, theirs.receipt.payer, two, mine], [200, `0x${'ab'.repeat(20)}`, 502, { error: 'host_unreachable' }]);
});

test('with all of an output on the disk no host is asked, and with a part that is missing, damaged or of another output only what is missing', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases(Array.from({ length: 6 }, () => job(3)), { files: () => ({}) });
  const texts = [0, 1, 2].map((n) => partOf(n, 3, bytesOf(n, 100)));
  const has: Array<Record<number, string>> = [{ ...texts }, { 0: texts[0]!, 2: texts[2]! }, { 0: '{"part":0', 1: texts[1]!, 2: texts[2]! }, { 0: texts[0]!, 1: partOf(1, 4, bytesOf(1, 100)), 2: texts[2]! }, { 0: partOf(0, 1, bytesOf(9, 100)), 1: texts[1]!, 2: texts[2]! }, { 0: texts[0]!, 1: texts[1]! }] as never;
  for (const { dataDir } of it.doors) has.forEach((parts, n) => keep(dataDir, n, parts));
  for (const n of [1, 2, 3]) it.hosts[0]!.next({ status: 200, raw: texts[n === 1 ? 1 : n === 2 ? 0 : 1]! }, ({ path }) => path.includes(`${idOf(n)}/output`));
  it.hosts[0]!.next('leave', ({ path }) => path.includes(`${idOf(5)}/output`));
  await sameAnswers(it, [0, 1, 2, 3, 4, 5].map(wants));
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((n) => calls(it, 1, (call) => isOutput(call) && call.path.includes(idOf(n)))), [0, 1, 1, 1, 0, 1]);
  assert.deepEqual([0, 1, 2, 3, 5].map((n) => existsSync(fileOf(it, n)) && JSON.parse(readFileSync(fileOf(it, n), 'utf8')).receipt.sha256), [...Array.from({ length: 4 }, () => sha(Buffer.concat([0, 1, 2].map((n) => bytesOf(n, 100))))), false]);
});

test('what a host may say in the place of a part: nothing wrong is signed or kept, and the next request goes on from the parts that came', { skip, timeout: 600_000 }, async () => {
  const good = partOf(1, 2, bytesOf(1, 10));
  const bad: HostAnswer[] = [
    { status: 200, raw: partOf(0, 2) }, { status: 200, raw: partOf(1, 3) }, { status: 200, raw: 'null' }, { status: 200, raw: '<p>' }, { status: 200, body: { part: 1, parts: 2, data: 5 } }, { status: 200, body: { part: 1, parts: 2, data: 'a' } }, { status: 200, body: { part: 1, parts: 2, data: 'YQ' } },
    { status: 200, raw: partOf(1, 2, Buffer.alloc(PART + 1)) }, { status: 404, body: { error: 'not_found' } }, { status: 409, body: { error: 'not_done' } }, { status: 500, body: {} }, 'leave', 'lost',
  ];
  const it = await withLeases(bad.map(() => job(2)));
  const of = (n: number, part: number) => ({ path }: Call): boolean => path === `/v1/leases/${idOf(n)}/output/${part}`;
  for (const [n, answer] of bad.entries()) {
    it.hosts[0]!.next({ status: 200, raw: partOf(0, 2, bytesOf(0, 10)) }, of(n, 0));
    it.hosts[0]!.next(answer, of(n, 1));
    await sameAnswers(it, [wants(n)], [], { quietMs: 0 });
    assert.equal(existsSync(fileOf(it, n)), false, JSON.stringify(answer).slice(0, 80));
    it.hosts[0]!.next({ status: 200, raw: good }, of(n, 1));
    await sameAnswers(it, [wants(n)], [], { quietMs: 0 });
    // The first part came once.
    assert.equal(calls(it, 1, of(n, 0)), 1);
    assert.equal(JSON.parse(readFileSync(fileOf(it, n), 'utf8')).receipt.sha256, sha(Buffer.concat([bytesOf(0, 10), bytesOf(1, 10)])));
  }
});

test('data of a part with spare bits that are not 0 is hashed as the bytes that it stands for', { skip, timeout: 120_000 }, async () => {
  const it = await withLeases([job(), job()]);
  for (const { dataDir } of it.doors) { keep(dataDir, 0, { 0: '{"part":0,"parts":1,"data":"YR=="}' }); keep(dataDir, 1, { 0: '{"part":0,"parts":1,"data":"YWJ="}' }); }
  await sameAnswers(it, [wants(0), wants(1)]);
  assert.equal(JSON.parse(readFileSync(fileOf(it, 0), 'utf8')).receipt.sha256, sha('a'));
});

test('a home that runs and is paid gets a receipt for the hash that its holder gives, and nothing is kept', { skip, timeout: 600_000 }, async () => {
  const v0 = `Qm${'T'.repeat(44)}`;
  const digest = Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.alloc(32, 7)]);
  const base32 = (b: Buffer): string => { let bits = ''; for (const x of b) bits += x.toString(2).padStart(8, '0'); return `b${bits.padEnd(290, '0').match(/.{5}/g)!.map((x) => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(x, 2)]).join('')}`; };
  const cids = [base58(digest), base32(Buffer.concat([Buffer.from([1, 0x55]), digest])), base32(Buffer.concat([Buffer.from([1, 0x70]), digest])), `f01551220${'0a'.repeat(32)}`, `f01701220${'0a'.repeat(32)}`];
  const sha256 = 'ab'.repeat(32);
  const it = await withLeases([{ ticks: 2 }, { ticks: 1, host: { paidThrough: Date.now() - HOUR } }, { ticks: 1, host: { state: 'closed' } }, job(), { ticks: 0 }, { ticks: 1, host: { paidThrough: undefined } }]);
  await sameAnswers(it, [
    declares(0), declares(0, { sha256, bytes: 0 }), declares(0, { bytes: 2 ** 53 - 1, sha256 }), ...cids.map((cid) => declares(0, { sha256, cid, bytes: 7 })), declares(1), declares(2), declares(3), declares(4), declares(5),
    ...[
      '7', '[]', 'null', {}, { sha256: sha256.toUpperCase() }, { sha256: 'ab' }, { sha256: `${sha256}\n` }, { sha256: 5 }, { sha256, more: 1 }, { sha256, bytes: -1 }, { sha256, bytes: 1.5 }, { sha256, bytes: '1' }, { sha256, bytes: 2 ** 53 }, { sha256, bytes: null }, { sha256, cid: null }, { sha256, cid: '' }, { sha256, cid: v0 },
      { sha256, cid: 'hello' }, { sha256, cid: 5 }, `{"sha256":"${sha256}","bytes":1e3}`, `{"sha256":"${sha256}","bytes":-0}`, `{"sha256":"x","sha256":"${sha256}"}`,
    ].map((body) => declares(0, body)), { method: 'POST', path: `/v1/leases/${'0'.repeat(32)}/receipt`, body: {} },
  ], [], { quietMs: 0 });
  const [status, signed] = await readBody(it, 1, declares(0, { sha256, cid: cids[0] }));
  assert.deepEqual([status, signed.receipt.cid, signed.receipt.kind, await verifyReceipt(signed)], [200, `f0170${digest.toString('hex')}`, 'declared', true]);
  assert.equal(existsSync(join(it.doors[1]!.dataDir, 'receipts')), false);
});

test('each form of a CID is taken as the other door takes it, for 100,000 texts near a real one', { skip, timeout: 600_000 }, async (t) => {
  const below = seeded(77);
  const digits = ['123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz234567', '0123456789abcdef'];
  const bytes = (n: number): Buffer => Buffer.from(Array.from({ length: n }, () => below(256)));
  const base32 = (b: Buffer, spare: number): string => { let n = (BigInt(`0x${b.toString('hex')}`) << 2n) | BigInt(spare); let out = ''; for (let i = 0; i < 58; i++) { out = digits[1]![Number(n & 31n)]! + out; n >>= 5n; } return `b${out}`; };
  const rare = <T>(it: T, other: () => T): T => (below(8) === 0 ? other() : it);
  const near = (): string => {
    const head = Buffer.from([rare(0x12, () => below(256)), rare(0x20, () => below(256))]);
    const multihash = Buffer.concat([head, bytes(32)]);
    const kind = Buffer.from([rare(1, () => below(4)), rare(below(2) ? 0x55 : 0x70, () => below(256))]);
    const whole = Buffer.concat([kind, multihash]);
    const form = below(4);
    let text = form === 0 ? base58(multihash) : form === 1 ? base32(whole, rare(0, () => below(4))) : form === 2 ? `f${whole.toString('hex')}` : `Qm${Array.from({ length: 44 }, () => digits[0]![below(58)]).join('')}`;
    if (below(5) === 0) {
      const i = below(text.length + 1);
      const other = below(4) === 0 ? ['0', 'O', 'I', 'l', '1', '8', 'Z', '\n', 'é', ' ', 'F', 'B'][below(12)]! : digits[below(3)]![below(16)]!;
      text = [text.slice(0, i) + other + text.slice(i + 1), text.slice(0, i) + text.slice(i + 1), text.slice(0, i) + other + text.slice(i), text.toUpperCase()][below(4)]!;
    }
    return text;
  };
  let taken = 0;
  for (let batch = 0; batch < 20; batch++) {
    const texts = Array.from({ length: 5000 }, near);
    const wanted = texts.map((it) => canonicalCid(it));
    taken += wanted.filter((it) => it !== null).length;
    const got = await askJson('i', texts) as unknown[];
    texts.forEach((text, n) => assert.equal(got[n], wanted[n], JSON.stringify(text)));
  }
  t.diagnostic(`${taken} of 100000 are taken`);
  assert.ok(taken > 30_000 && taken < 80_000, String(taken));
});

test('a lease may declare 60 times in an hour: a refused body, a job and a home that is not paid count for nothing, and a call too many reads nothing at the host', { skip, timeout: 300_000 }, async () => {
  const it = await withLeases([{ ticks: 1 }, { ticks: 1 }]);
  await sameAnswers(it, [declares(0, {}), ...Array.from({ length: 60 }, () => declares(0))], [], { quietMs: 0 });
  const before = [calls(it, 1), leaseIn(it, 0).hostReads];
  await sameAnswers(it, [declares(0), declares(0, {}), declares(0)]);
  assert.equal((await tell(it, 1, declares(0))).status, 429);
  assert.deepEqual([calls(it, 1), leaseIn(it, 0).hostReads], before);
  assert.equal((await tell(it, 1, declares(1))).status, 200, 'each lease has its own');
});

test('of 30 who ask at once for the receipts of 2 jobs all get the same one of each, which is signed once, and of 80 who declare at once no more than 60 get one', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([job(), job(), { ticks: 1 }, job(3)], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  // The key program takes its time, so that all come while the first is signed.
  keys.how = async (path): Promise<Way> => { if (isReceipt(path)) await sleep(300); return 'pass'; };
  for (const n of [0, 1]) keep(it.doors[0]!.dataDir, n, { 0: partOf(0, 1, bytesOf(n)) });
  const got = await Promise.all(Array.from({ length: 30 }, async (_, i) => { await sleep(i % 3); return await tell(it, 0, wants(i % 2)); }));
  assert.deepEqual(got.filter(({ status }) => status !== 200).map(({ status, body }) => [status, body]), []);
  assert.equal(keys.asked.filter(isReceipt).length, 2, 'one signature for each job');
  for (const n of [0, 1]) assert.equal(new Set(got.filter((_, i) => i % 2 === n).map(({ body }) => body)).size, 1);
  // With the output still at the host: 4 wait for it, the others are told at once, and each part is read once.
  for (const n of [0, 1, 2]) it.hosts[0]!.next({ status: 200, raw: partOf(n, 3) }, ({ path }) => path.endsWith(`/output/${n}`));
  it.hosts[0]!.next('slow', ({ path }) => path === `/v1/leases/${idOf(3)}`);
  const fetched = await Promise.all(Array.from({ length: 20 }, async () => await tell(it, 0, wants(3))));
  assert.deepEqual([fetched.filter(({ status }) => status === 200).length, fetched.filter(({ status }) => status === 503).length], [4, 16]);
  assert.deepEqual([calls(it, 0, isOutput), keys.asked.filter(isReceipt).length, new Set(fetched.filter(({ status }) => status === 200).map(({ body }) => body)).size], [3, 3, 1]);
  // Of the declarations of a home no more than 60 are signed, however many come at once.
  const declared = await Promise.all(Array.from({ length: 80 }, async () => (await tell(it, 0, declares(2))).status));
  const signedNow = keys.asked.filter(isReceipt).length - 3;
  assert.ok(signedNow <= 60 && declared.filter((status) => status === 200).length === signedNow, `${signedNow} ${declared.join()}`);
  assert.ok(declared.every((status) => [200, 429, 503].includes(status)));
});

test('of 40 who ask at once while a receipt is signed 32 wait for it, and the others are told at once', { skip, timeout: 120_000 }, async (t) => {
  const it = await withLeases([job()], { doors: ['rattle'] });
  keep(it.doors[0]!.dataDir, 0, { 0: partOf(0, 1) });
  const keys = await keysBetween(t, it, 0);
  keys.how = async (path): Promise<Way> => { if (isReceipt(path)) await sleep(1500); return 'pass'; };
  const got = await Promise.all(Array.from({ length: 40 }, async () => await tell(it, 0, wants(0))));
  assert.deepEqual([200, 503].map((it) => got.filter(({ status }) => status === it).length), [32, 8]);
  assert.equal(got.find(({ status }) => status === 503)!.body, '{"error":"capacity"}');
});

test('an output that takes its host more than 120 seconds is 502 host_timeout, and the next request goes on from the parts that came', { skip, timeout: 300_000 }, async () => {
  const parts = 6;
  const it = await withLeases([job(parts, 2)], { doors: ['rattle'] });
  const whole = createHash('sha256');
  for (let n = 0; n < parts; n++) {
    const bytes = bytesOf(n, 10);
    whole.update(bytes);
    it.hosts[0]!.next({ status: 200, raw: partOf(n, parts, bytes), afterMs: 25_000 }, ({ path }) => path.endsWith(`/output/${n}`));
  }
  const began = Date.now();
  // `tell` waits for 100 seconds.
  const answer = await fetch(`${it.doors[0]!.url}${at(0)}`);
  const [status, body] = [answer.status, await answer.json()];
  const ms = Date.now() - began;
  assert.deepEqual([status, body, ms > 120_000 && ms < 160_000], [502, { error: 'host_timeout' }, true], String(ms));
  assert.equal(calls(it, 0, isOutput), 5);
  const [next, signed] = await readBody(it, 0, wants(0));
  assert.deepEqual([next, signed.receipt?.sha256, calls(it, 0, isOutput)], [200, whole.digest('hex'), 6]);
});

// ---- What the key program says

test('a key program that is away, silent or refuses: the answer is that of a host that can\'t be reached, nothing is kept, and the next request is signed', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([job(), { ticks: 2 }], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  assert.equal((await tell(it, 0, get(`/v1/leases/${idOf(0)}/output/0`))).status, 200);
  for (const way of ['leave', 'lost', { status: 409, body: '{"error":"not_as_recorded"}' }, { status: 500, body: '{"error":"internal"}' }, { status: 200, body: 'null' }, { status: 200, body: '{}' }, 'hang'] as const) {
    keys.how = (path) => (isReceipt(path) ? way : 'pass');
    const began = Date.now();
    const answers = await Promise.all([wants(0), declares(1)].map((sent) => tell(it, 0, sent)));
    assert.deepEqual(answers.map(({ status, body }) => [status, body]), [[502, '{"error":"host_unreachable"}'], [502, '{"error":"host_unreachable"}']], JSON.stringify(way));
    assert.ok(Date.now() - began < 40_000);
    keys.drop();
    assert.equal(existsSync(fileOf(it, 0, 0)), false);
  }
  keys.how = () => 'pass';
  assert.deepEqual([(await tell(it, 0, wants(0))).status, (await tell(it, 0, declares(1))).status], [200, 200]);
});

test('what the key program gives is looked at before it is kept: another receipt, another message, another signer or a wrong signature is none', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([job(), { ticks: 2 }], { doors: ['rattle'] });
  const keys = await keysBetween(t, it, 0);
  const other = privateKeyToAccount(`0x${'e5'.repeat(32)}`);
  const signedBy = async (receipt: any, who = DOOR, signer: string = who.address): Promise<any> => { const message = messageOf(receipt); return { receipt, message, signer, signature: await who.signMessage({ message }) }; };
  type Wrong = (receipt: any) => Promise<unknown>;
  const wrong: Record<string, Wrong> = {
    'more hours': async (r) => await signedBy({ ...r, ticksPaid: r.ticksPaid + 1 }), 'another hash': async (r) => await signedBy({ ...r, sha256: 'cd'.repeat(32) }), 'another time': async (r) => await signedBy({ ...r, at: r.at + 1 }), 'one member more': async (r) => await signedBy({ ...r, note: 'x' }),
    'another wallet, by its own name': async (r) => await signedBy(r, other), 'another wallet, by this name': async (r) => await signedBy(r, other, DOOR.address), 'another name': async (r) => await signedBy(r, DOOR, other.address),
    'a message without its first line': async (r) => { const message = JSON.stringify(r); return { receipt: r, message, signer: DOOR.address, signature: await DOOR.signMessage({ message }) }; },
    'a message that says more': async (r) => { const message = `${messageOf(r)} `; return { receipt: r, message, signer: DOOR.address, signature: await DOOR.signMessage({ message }) }; },
    'this message with another receipt beside it': async (r) => ({ ...await signedBy(r), receipt: { ...r, bytes: 1 } }), 'the signature of another message': async (r) => ({ ...await signedBy(r), signature: await DOOR.signMessage({ message: 'x' }) }), 'no signature': async (r) => ({ ...await signedBy(r), signature: undefined }),
    'more beside it': async (r) => ({ ...await signedBy(r), key: '0x1' }),
  };
  assert.equal((await tell(it, 0, get(`/v1/leases/${idOf(0)}/output/0`))).status, 200);
  let asked = 0;
  const instead = (make: Wrong): void => { keys.how = async (path, body) => (isReceipt(path) ? (asked++, { status: 200, body: JSON.stringify(await make(JSON.parse(body).receipt)) }) : 'pass'); };
  for (const [what, make] of Object.entries(wrong)) {
    instead(make);
    for (const sent of [wants(0), declares(1)]) {
      const { status, body } = await tell(it, 0, sent);
      assert.deepEqual([status, body], [502, '{"error":"host_unreachable"}'], what);
    }
    assert.equal(existsSync(fileOf(it, 0, 0)), false, what);
  }
  assert.equal(asked, 2 * Object.keys(wrong).length);
  // The same stand-in with the right one, so it is not for another reason that the others were none.
  instead(async (r) => await signedBy(r));
  for (const sent of [wants(0), declares(1)]) assert.equal((await tell(it, 0, sent)).status, 200);
  assert.equal(await verifyReceipt(JSON.parse(readFileSync(fileOf(it, 0, 0), 'utf8'))), true);
  // The log says that it was wrong, and not of which lease.
  const said = it.doors[0]!.said!();
  assert.ok(said.includes('gave another receipt') && !said.includes(idOf(0)) && !said.includes(idOf(1)));
});

// ---- The disk, and a kill

test('a receipt that can\'t be written is not given, and once there is room it is', { skip, timeout: 300_000 }, async (t) => {
  const it = await withLeases([job()]);
  for (const { dataDir } of it.doors) { keep(dataDir, 0, { 0: partOf(0, 1) }); mkdirSync(join(dataDir, 'receipts'), { mode: 0o500 }); }
  const unlock = (): void => { for (const { dataDir } of it.doors) chmodSync(join(dataDir, 'receipts'), 0o700); };
  t.after(unlock);
  await sameAnswers(it, [wants(0), wants(0)]);
  // Each of them is asked, so that their logs stay the same.
  const status = async (): Promise<number[]> => await Promise.all([0, 1].map(async (door) => (await tell(it, door, wants(0))).status));
  assert.deepEqual(await status(), [502, 502]);
  unlock();
  await sameAnswers(it, [wants(0), wants(0)]);
  assert.deepEqual(await status(), [200, 200]);
});

test('a door that is killed before each write of a receipt, and started again as either door, gives one that is signed, and it stays that one', { skip: noStrace, timeout: 900_000 }, async (t) => {
  const make = async (): Promise<Town> => await withLeases([job(2)], { doors: ['rattle'] });
  const fill = (it: Town): void => { for (const n of [0, 1]) it.hosts[0]!.next({ status: 200, raw: partOf(n, 2, bytesOf(n, 10)) }, ({ path }) => path.endsWith(`/output/${n}`)); };
  const under = async (it: Town, how: (dataDir: string) => string[]): Promise<void> => { const mine = it.doors[0]!; await mine.stop(); mine.under = how(mine.dataDir); await mine.start(); delete mine.under; };
  const first = await make();
  const log = join(first.doors[0]!.dataDir, '..', 'receipt.strace');
  await under(first, () => logged(log));
  fill(first);
  assert.equal((await tell(first, 0, wants(0))).status, 200);
  await first.doors[0]!.stop();
  const writes = writesIn(log, first.doors[0]!.dataDir).filter(({ file }) => /^(output|receipts)/.test(file));
  assert.ok(writes.some(({ call, file }) => call.startsWith('rename') && file === `receipts/${idOf(0)}.json`), JSON.stringify(writes));
  const cases = writes.flatMap((write) => (['rattle', 'ts'] as const).map((next) => ({ write, next })));
  const rows = await each(t, cases, ({ write, next }) => `${nameOf(write)}, then ${next}`, async ({ write, next }: { write: Write; next: 'rattle' | 'ts' }) => {
    const it = await make();
    const mine = it.doors[0]!;
    await under(it, killedBefore(write));
    fill(it);
    const said = await tell(it, 0, wants(0)).then(({ status }) => status, () => 'killed');
    assert.equal(said, 'killed');
    await sleep(300);
    it.hosts[0]!.dropped();
    fill(it);
    if (next === 'ts') await mine.keys!.stop();
    await (next === 'ts' ? mine.other! : mine).start();
    const [one, two] = [await tell(it, 0, wants(0)), await tell(it, 0, wants(0))];
    const signed = JSON.parse(one.body) as SignedReceipt;
    assert.deepEqual([one.status, two.body, await verifyReceipt(signed), signed.receipt.sha256], [200, one.body, true, sha(Buffer.concat([bytesOf(0, 10), bytesOf(1, 10)]))]);
    assert.equal(readFileSync(fileOf(it, 0, 0), 'utf8'), one.body);
    const parts = calls(it, 0, isOutput);
    await it.close();
    return `${nameOf(write)}, then ${next}: one receipt, ${parts} parts read`;
  });
  assert.ok(rows.length >= 6);
});

// ---- Size

test('32 at once for receipts of the largest output there is: the memory of the door, and how long it takes', { skip, timeout: 600_000 }, async (t) => {
  const parts = 171;
  const it = await withLeases(Array.from({ length: 32 }, () => job(parts)), { doors: ['rattle'] });
  const door = it.doors[0]!;
  const whole = createHash('sha256');
  const texts: Record<number, string> = {};
  for (let n = 0; n < parts; n++) { whole.update(bytesOf(n)); texts[n] = partOf(n, parts); }
  for (let n = 0; n < 32; n++) keep(door.dataDir, n, texts);
  const wanted = whole.digest('hex');
  const mib = (): number => Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  const before = mib();
  const began = Date.now();
  let free = 0;
  const reads = (async () => { const start = Date.now(); assert.equal((await tell(it, 0, get('/v1/offers'))).status, 200); free = Date.now() - start; })();
  const got = await Promise.all(Array.from({ length: 32 }, async (_, n) => await readBody(it, 0, wants(n))));
  await reads;
  t.diagnostic(`${before.toFixed(1)} MiB before, ${mib().toFixed(1)} MiB at the highest, ${Date.now() - began} ms for 32 of ${(parts * PART / 1048576).toFixed(1)} MiB, a free read beside them ${free} ms`);
  for (const [status, { receipt }] of got) assert.deepEqual([status, receipt?.sha256, receipt?.bytes], [200, wanted, parts * PART]);
  assert.ok(mib() < 128, `${mib()} MiB`);
  assert.equal(readdirSync(join(door.dataDir, 'receipts')).length, 32);
});
