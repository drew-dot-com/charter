import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coreRunsHere, FAKE_CORE, nodeProgram } from './test-core.js';
import { CORE_PROGRAM, coreMode, CoreShadow } from './core-shadow.js';
import { requireRules } from '../core/client.js';
import { answerText, tickVoucher, type TickQuestion } from './tick-voucher.js';

const MAX = (1n << 64n) - 1n;
const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

test('CHARTER_CORE: off unless it says shadow or on, and anything else is refused', () => {
  for (const v of [undefined, '', ' ', 'off']) assert.equal(coreMode(v), 'off');
  assert.equal(coreMode(' shadow '), 'shadow');
  assert.equal(coreMode('on'), 'on');
  for (const v of ['ON', '1', 'Shadow']) assert.throws(() => coreMode(v), /CHARTER_CORE/);
});

test('the committed charter-core was built from the committed source (else run core/build.sh)', () => {
  const core = fileURLToPath(new URL('../../core/', import.meta.url));
  const files = ['proofs', 'specs', 'src'].flatMap((d) => (readdirSync(join(core, d), { recursive: true }) as string[]).map((f) => `${d}/${f}`)).filter((f) => statSync(join(core, f)).isFile()).sort();
  // As core/build.sh does: sha256 of `sha256sum`'s lines, files in byte order.
  const source = sha256(files.map((f) => `${sha256(readFileSync(join(core, f)))}  ${f}\n`).join(''));
  const built = JSON.parse(readFileSync(join(core, 'bin/built.json'), 'utf8')) as Record<string, string>;
  assert.equal(built.source, source);
  assert.equal(built.program, sha256(readFileSync(CORE_PROGRAM)));
  const script = readFileSync(join(core, 'build.sh'), 'utf8');
  assert.ok(script.includes(`RATTLE=${built.rattle}\n`) && script.includes(`COMPILER=${built.compiler}\n`));
  assert.ok(readFileSync(join(core, '../deploy/rattle/build-compiler.sh'), 'utf8').includes(`COMMIT=${built.rattle}\n`));
});

test('tickVoucher: the 2026-12-15 theft is refused, and a voucher booked as spent is not', () => {
  const q = { price: 5000n, amount: 5000n, start: 50_000n, charged: 50_000n, unanswered: 0n };
  assert.deepEqual(tickVoucher(q), { sign: 55_000n });
  assert.deepEqual(tickVoucher({ ...q, charged: 55_000n }), { no: 'charged' });
  assert.deepEqual(tickVoucher({ ...q, charged: 55_000n, unanswered: 55_000n }), { sign: 60_000n });
  assert.deepEqual(tickVoucher({ ...q, amount: 5001n }), { no: 'amount' });
  assert.deepEqual(tickVoucher({ ...q, amount: 0n }), { no: 'amount' });
  assert.deepEqual(tickVoucher({ price: 1n, amount: 1n, start: MAX, charged: MAX, unanswered: 0n }), { no: 'too_big' });
});

/** Numbers where the rule turns: beside each other, beside 0 and beside 2^64, and anywhere. */
function questions(n: number, seed: number): TickQuestion[] {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > MAX ? MAX : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const near = (v: bigint): bigint => (rnd() % 6 === 0 ? any() : clip(v + BigInt(rnd() % 5) - 2n));
  return Array.from({ length: n }, () => {
    const price = rnd() % 8 === 0 ? MAX - BigInt(rnd() % 3) : any();
    const start = rnd() % 8 === 0 ? MAX - BigInt(rnd() % 3) : any();
    const unanswered = rnd() % 3 === 0 ? 0n : near(start + price);
    return { price, amount: near(price), start, charged: near(rnd() % 2 ? start : unanswered), unanswered };
  });
}

const ask = (input: string | Buffer): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions as tickVoucher does', { skip: coreRunsHere() }, () => {
  const qs = questions(200_000, 7);
  const input = qs.map((q, i) => `1 ${i} ${q.price} ${q.amount} ${q.start} ${q.charged} ${q.unanswered}\n`).join('');
  const got = ask(input).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((q, i) => {
    const want = answerText(tickVoucher(q));
    kinds.set(want.replace(/ \d+$/, ''), (kinds.get(want.replace(/ \d+$/, '')) ?? 0) + 1);
    assert.equal(got[i], `1 ${i} ${want}`, JSON.stringify(numbersOf(q)));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['sign', 'no amount', 'no charged', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 1000, `${k}: ${kinds.get(k)}`);
});
const numbersOf = (q: TickQuestion) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)]));

test('charter-core never signs for a line it cannot read', { skip: coreRunsHere() }, () => {
  const good = '1 7 5000 5000 50000 50000 0';
  assert.equal(ask(`${good}\n`), '1 7 sign 55000\n');
  const bad = [
    '', ' ', good + ' ', ' ' + good, good + ' 0', good + '\r', good.replace(' 7 ', '  7 '), good.replace(' 7 ', '\t7 '),
    good.replace('1 7', '2 7'), good.replace('1 7', '01 7'), good.replace(' 5000 ', ' 05000 '), good.replace(' 5000 ', ' +5000 '), good.replace(' 5000 ', ' -5000 '),
    good.replace(' 5000 ', ' 5e3 '), good.replace(' 5000 ', ' 18446744073709551616 '), good.replace(' 7 ', ' 99999999999999999999 '),
    '1 7 5000 5000 50000 50000', good + '\0', 'é' + good, '1 '.repeat(200), '9'.repeat(100_000), good.padStart(161, '0'),
  ];
  assert.equal(ask(Buffer.from(bad.map((l) => l + '\n').join(''), 'latin1')), '1 0 no unreadable\n'.repeat(bad.length));
  // Any one byte of a good line changed to one that no line has.
  const changed = [...good].flatMap((_, i) => ['\0', '/', ':', 'a', '\xff'].map((c) => good.slice(0, i) + c + good.slice(i + 1)));
  assert.equal(ask(Buffer.from(changed.map((l) => l + '\n').join(''), 'latin1')), '1 0 no unreadable\n'.repeat(changed.length));
  // The end of the input is not the end of a line.
  assert.equal(ask(good), '');
});

test('shadow: writes each question with both answers, and says when the program differs or another voucher was signed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-shadow-'));
  const file = join(dir, 'core.jsonl');
  const said: string[] = [];
  const script = "process.stdin.on('data', (d) => { for (const l of String(d).trim().split('\\n')) { const n = l.split(' '); process.stdout.write('1 ' + n[1] + (n[1] === '2' ? ' sign 1\\n' : ' sign 55000\\n')) } })";
  const core = new CoreShadow({ file, program: process.execPath, args: ['-e', script], answerMs: 20_000, log: (m) => said.push(m) });
  const q = { price: 5000n, amount: 5000n, start: 50_000n, charged: 50_000n, unanswered: 0n };
  const ours = tickVoucher(q);
  core.ask('h', q, ours);
  core.signed('h', ours, 55_000n);
  core.ask('h', q, ours);
  core.signed('h', ours, 55_001n);
  await core.settled();
  assert.deepEqual(core.counts, { asked: 2, same: 1, different: 1, otherVoucher: 1, unanswered: 0, lost: 0 });
  assert.equal(said.filter((m) => /DIFFERS/.test(m)).length, 1);
  assert.equal(said.filter((m) => /signed voucher 55001/.test(m)).length, 1);
  await core.stop();
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((l) => l.kind), ['start', 'other_voucher', 'answer', 'answer', 'summary']);
  assert.equal(lines[2]!.core, 'sign 55000');
  assert.equal(lines[3]!.same, false);
});

test('shadow: a program that stopped is started again, but not at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-again-'));
  let t = 0;
  const script = "process.stdin.once('data', () => process.exit(1))";
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), program: process.execPath, args: ['-e', script], answerMs: 20_000, restartMs: 1000, now: () => t, log: () => undefined });
  const q = { price: 1n, amount: 1n, start: 0n, charged: 0n, unanswered: 0n };
  const once = async () => {
    core.ask('h', q, tickVoucher(q));
    await core.settled();
  };
  await once();
  t = 999;
  await once();
  t = 1000;
  await once();
  await core.stop();
  assert.equal(core.counts.unanswered, 3);
  const kinds = readFileSync(join(dir, 'core.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; why?: string }).filter((l) => l.kind !== 'summary');
  assert.deepEqual(kinds.map((l) => l.why ?? l.kind), ['start', kinds[1]!.why, 'down', 'start', kinds[4]!.why]);
  for (const i of [1, 4]) assert.ok(['exited', 'closed'].includes(kinds[i]!.why!), kinds[i]!.why);
});

test('shadow: a burst is dropped and counted, not queued without end, and what the file misses is counted', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'core-burst-')), 'core.jsonl');
  const core = new CoreShadow({ file, program: process.execPath, args: ['-e', "process.stdin.on('data', () => {})"], answerMs: 50, log: () => undefined });
  const q = { price: 1n, amount: 1n, start: 0n, charged: 0n, unanswered: 0n };
  for (let i = 0; i < 1000; i++) core.ask('h', q, tickVoucher(q));
  assert.equal(core.counts.unanswered, 1000 - 256, 'all but 256 are given up at once');
  await core.settled();
  assert.equal(core.counts.unanswered, 1000);
  assert.ok(core.counts.lost > 0);
  await core.stop();
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string });
  assert.equal(lines.filter((l) => l.kind === 'no_answer').length, 1000 - core.counts.lost);
});

test('shadow: a silent program does not keep the door from exiting', () => {
  const script = `
    import { CoreShadow } from ${JSON.stringify(new URL('./core-shadow.ts', import.meta.url).href)};
    const core = new CoreShadow({ file: '/dev/null', program: process.execPath, args: ['-e', "process.stdin.on('data', () => {})"], log: () => {} });
    core.ask('h', { price: 1n, amount: 1n, start: 0n, charged: 0n, unanswered: 0n }, { sign: 1n });`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 20_000, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.signal} ${r.stderr}`);
});

const Q: TickQuestion = { price: 5000n, amount: 5000n, start: 50_000n, charged: 50_000n, unanswered: 0n };
const inCharge = (o: Partial<ConstructorParameters<typeof CoreShadow>[0]> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-charge-'));
  const said: string[] = [];
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), inCharge: true, answerMs: 20_000, waitMs: 20_000, log: (m) => said.push(m), ...nodeProgram(FAKE_CORE), ...o });
  return { core, dir, said, state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown> };
};

test('in charge: true only for the number the door has, and a different answer is final and counted', async () => {
  const { core, state, said } = inCharge();
  try {
    assert.equal(await core.decide('h', Q, tickVoucher(Q)), true);
    assert.equal(await core.decide('h', Q, { sign: 55_001n }), false, 'another number');
    assert.equal(await core.decide('h', { ...Q, charged: 55_000n }, { sign: 60_000n }), false, 'it refuses');
    assert.equal(await core.decide('h', { ...Q, charged: 55_000n }, { no: 'charged' }), false, 'both refuse');
    assert.equal(state().blocked, 2, 'both refusing is no fault');
    assert.equal(typeof state().blockedAt, 'number');
    assert.equal(said.filter((m) => /DIFFERS/.test(m)).length, 2);
  } finally {
    await core.stop();
  }
});

test('in charge: a program killed while it is asked is started at once and asked again', async () => {
  // Dies at each second question it hears; the door asks again until one is answered.
  const dir = mkdtempSync(join(tmpdir(), 'core-dies-'));
  const { core, state } = inCharge(nodeProgram(`const f = ${JSON.stringify(join(dir, 'n'))}; const fs = require('fs'); ${FAKE_CORE.replace('/*heard*/', "const n = fs.existsSync(f) ? 1 : 0; if (n) fs.unlinkSync(f); else { fs.writeFileSync(f, ''); process.exit(1) }")}`));
  try {
    for (let i = 0; i < 3; i++) assert.equal(await core.decide('h', Q, tickVoucher(Q)), true);
    assert.ok(core.counts.unanswered >= 3);
    assert.equal(state().blocked, 0);
  } finally {
    await core.stop();
  }
});

test('in charge: no answer in time is false, says so in the state file, and is over when the program is back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-gone-'));
  const program = join(dir, 'late');
  const { core, state } = inCharge({ program, args: [], waitMs: 200, checkMs: 20 });
  try {
    const t = Date.now();
    assert.equal(await core.decide('h', Q, tickVoucher(Q)), false);
    assert.ok(Date.now() - t < 5000);
    assert.equal(state().blocked, 1);
    assert.equal(state().answeredAt, undefined);
    writeFileSync(program, `#!${process.execPath}\n${FAKE_CORE}`, { mode: 0o700 });
    for (let i = 0; i < 1000 && state().answeredAt === undefined; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(typeof state().answeredAt, 'number', 'it asks by itself, with no payment waiting');
  } finally {
    await core.stop();
  }
});

test('in charge: a program that signs what it should refuse does not count as answering', async () => {
  const yes = "require('readline').createInterface({input:process.stdin}).on('line', (l) => { const n = l.split(' '); console.log('1 ' + n[1] + ' sign ' + (BigInt(n[5]) + BigInt(n[3]))) })";
  const { core, state, said } = inCharge({ ...nodeProgram(yes), checkMs: 20 });
  try {
    for (let i = 0; i < 1000 && !said.some((m) => /known question/.test(m)); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(said.some((m) => /known question/.test(m)));
    assert.equal(state().answeredAt, undefined);
    assert.equal(await core.decide('h', Q, tickVoucher(Q)), false, 'and it is not believed about a payment');
  } finally {
    await core.stop();
  }
});

test('in charge: the real program answers its known questions', { skip: coreRunsHere() }, async () => {
  const { core, state } = inCharge({ program: CORE_PROGRAM, args: [], checkMs: 20 });
  try {
    assert.equal(await core.decide('h', Q, tickVoucher(Q)), true);
    for (let i = 0; i < 500 && state().answeredAt === undefined; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(typeof state().answeredAt, 'number');
  } finally {
    await core.stop();
  }
});

test('shadow writes no state file', async () => {
  const { core, dir } = inCharge({ inCharge: false });
  core.ask('h', Q, tickVoucher(Q));
  await core.settled();
  await core.stop();
  assert.equal(existsSync(join(dir, 'state.json')), false);
});

test('shadow: a kind the program does not have never stops the door: it is written to the watched file, and other kinds are compared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-missing-'));
  const said: string[] = [];
  const differsFile = join(dir, 'core-differs.json');
  const old = nodeProgram(FAKE_CORE.replace("if (l.startsWith('8 '))", 'if (false)'));
  const core = new CoreShadow({ file: join(dir, 'shadow.jsonl'), ...old, answerMs: 10_000, differsFile, deposit: 'shadow', referral: 'shadow', log: (m) => said.push(m) });
  try {
    await requireRules(core, { CHARTER_CORE_DEPOSIT: 'shadow', CHARTER_CORE_REFERRAL: 'shadow' });
    const d = JSON.parse(readFileSync(differsFile, 'utf8'));
    assert.deepEqual([d.count, d.unanswered, d.why], [0, true, 'kind 8 (referral) is not compared: CHARTER_CORE_REFERRAL needs a newer charter-core']);
    core.deposits!.ask('ab', { deposit: 1n, cap: 2n, tier: 0n, locked: 0n }, { give: 1n });
    await core.settled();
    assert.equal(core.counts.same, 1);
    await assert.rejects(requireRules(core, { CHARTER_CORE_REFERRAL: 'on' }), /CHARTER_CORE_REFERRAL needs a newer charter-core/);
  } finally {
    await core.stop();
  }
});
