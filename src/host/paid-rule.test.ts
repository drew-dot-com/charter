// Kind 10, paid time, asked by the host before it answers a paid tick, so before the door's voucher settles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { signDoorRequest } from '../door-auth.js';
import { coreRunsHere, FAKE_CORE, nodeProgram, seeded } from '../door/test-core.js';
import { CORE_PROGRAM } from '../core/client.js';
import { stubGate } from '../door/x402.js';
import { newLease, nextPaidThrough, onBooted, paidThroughAfter } from '../lease.js';
import { ServiceCore } from '../core/service.js';
import type { JobSpec, Lease, Offer } from '../types.js';
import { hostHttpApp } from './http.js';
import { PAID, paidAnswerText, paidCore, paidFields, paidVerdict, PAID_HELD } from './paid-rule.js';
import type { Runner } from './runner.js';
import { LeaseStore } from './store.js';

const OFFER: Offer = {
  id: 'o1', hostId: 'ab'.repeat(32), url: 'https://host.example', payTo: `0x${'3'.repeat(40)}`, cpu: 1,
  memoryMiB: 1024, intervalSeconds: 30, firstTickGraceSeconds: 90, tickPrice: 5000n, openPrice: 0n, statusPrice: 0n, images: ['charter-job-fetch'],
  hiddenHost: true, hiddenEgress: false, expiresAt: 0,
};
const INTERVAL_MS = OFFER.intervalSeconds * 1000;
const JOB: JobSpec = { image: 'charter-job-fetch', args: { URLS: 'https://example.com' } };
const T0 = 1_000_000;
const ID = 'c'.repeat(32);
const ORIGIN = 'https://host.example';
const DOOR = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`);

/** A program that answers kind 10 one more than it should. */
const ONE_MORE = FAKE_CORE.replace("' until ' + (from + interval * rate)", "' until ' + (from + interval * rate + 1n)");
/** A program that never answers anything. */
const SILENT = "process.stdin.resume()";
/** A program that answers as FAKE_CORE, each answer `ms` late. */
const slow = (ms: number) => FAKE_CORE.replace(/process\.stdout\.write\(/g, `((t) => setTimeout(() => process.stdout.write(t), ${ms}))(`);
/** A program that is down (exits at once) until `flag` exists, then answers as FAKE_CORE. */
const downUntil = (flag: string) => `if (!require('fs').existsSync(${JSON.stringify(flag)})) process.exit(1);\n${FAKE_CORE}`;

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'host-paid-'));
  dirs.push(d);
  return d;
};
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

function core(dataDir: string, mode: 'shadow' | 'on', program: { program: string; args: string[] }, o: { waitMs?: number; answerMs?: number } = {}): ServiceCore {
  return ServiceCore.create({ service: 'charter-host', dataDir, rules: [PAID], env: { CHARTER_CORE_PAID: mode }, held: PAID_HELD, answerMs: o.answerMs ?? 2000, waitMs: o.waitMs ?? 2000, log: () => undefined, ...program })!;
}

/** The host's HTTPS app with a gate that asks no payment, and `paid` as its charter-core. Ticks are signed as the door's. */
async function host(paid?: ServiceCore, over: Partial<Runner> = {}) {
  const store = new LeaseStore();
  const calls: string[] = [];
  const settled: string[] = [];
  const runner = {
    create: async () => undefined, start: async (id: string) => void calls.push(`start ${id}`), stop: async (id: string) => void calls.push(`stop ${id}`),
    exited: async () => 0, output: async () => Buffer.alloc(0), alive: async () => true, ready: async () => true,
    ensureHome: async () => ({ homeId: '', port: 0, createdAt: 0, paidOnce: false }), publishHome: async () => undefined, retireHome: async () => undefined,
    homeAccess: async () => null, removeHome: async () => undefined, writePaidThrough: async () => undefined,
    ...over,
  } as Runner;
  const app = hostHttpApp({
    store, runner, offer: OFFER, now: () => T0, log: () => undefined, ...(paid ? { paid } : {}),
    door: () => DOOR.address, origin: () => ORIGIN, offerJson: () => ({}),
    tickGate: stubGate(() => OFFER.tickPrice, { settle: ({ leaseId }) => void settled.push(leaseId) }),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tick = async (index: number, leaseId = ID, signal?: AbortSignal) => {
    const path = `/v1/leases/${leaseId}/ticks`;
    const text = JSON.stringify({ index });
    const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, text, T0);
    const res = await fetch(base + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: text, ...(signal ? { signal } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { store, calls, settled, tick, close: () => void (server.closeAllConnections(), server.close()) };
}

/** A lease waiting for its first tick. */
const waiting = (): Lease => onBooted(newLease(ID, OFFER, JOB, T0 - 5000), T0 - 1000);
/** A lease running with one tick paid through `paidThrough`, asleep (12 hours an hour) when `asleep`. */
const running = (paidThrough: number, asleep = false): Lease => ({
  ...waiting(), state: 'running', paidIntervals: 1, paidThrough, startedAt: T0 - 1000,
  ...(asleep ? { sleep: { phase: 'asleep', hoursPerPaidHour: 12 } } : {}),
} as Lease);
const stateOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'core-state.json'), 'utf8')) as { blocked: number; why?: string; what?: string };

test('paidVerdict: until from + interval x rate; no rate at 0; no too_big past 64 bits', () => {
  assert.deepEqual(paidVerdict(1000n, 3_600_000n, 12n), { until: 43_201_000n });
  assert.deepEqual(paidVerdict(1000n, 3_600_000n, 0n), { no: 'rate' });
  assert.deepEqual(paidVerdict((1n << 64n) - 1n, 1n, 1n), { no: 'too_big' });
  assert.deepEqual(paidVerdict(0n, 1n << 32n, 1n << 32n), { no: 'too_big' });
  assert.deepEqual(paidVerdict(0n, (1n << 32n) - 1n, (1n << 32n) + 1n), { until: (1n << 64n) - 1n });
  assert.deepEqual(paidVerdict(1n << 64n, 1n, 1n), { no: 'too_big' }, 'a number no line can carry');
  assert.equal(paidAnswerText({ until: 5n }), 'until 5');
  assert.equal(paidAnswerText({ no: 'rate' }), 'no rate');
  assert.deepEqual(paidFields(running(T0 + 7, true), T0, INTERVAL_MS), [BigInt(T0 + 7), BigInt(INTERVAL_MS), 12n]);
  assert.deepEqual(paidFields(waiting(), T0, INTERVAL_MS), [BigInt(T0), BigInt(INTERVAL_MS), 1n]);
});

test('off: a tick is credited as before this rule existed', async () => {
  const dir = tempDir();
  // An old state file from a time it was on is removed, and nothing is written in the data folder paidCore is given.
  writeFileSync(join(dir, 'core-state.json'), '{}');
  assert.equal(await paidCore({ CHARTER_CORE_PAID: 'off' }, dir, () => undefined), undefined);
  assert.deepEqual(readdirSync(dir), [], 'off: nothing is left in the host\'s data folder');
  const h = await host();
  try {
    h.store.put(waiting());
    // The arithmetic onTick used before this rule: from (paidThrough, or now for the first tick) + interval x rate.
    const r0 = await h.tick(0);
    assert.deepEqual(r0, { status: 200, body: { paidIntervals: 1, paidThrough: T0 + INTERVAL_MS * 1, duplicate: false } });
    const r1 = await h.tick(1);
    assert.deepEqual(r1.body, { paidIntervals: 2, paidThrough: T0 + INTERVAL_MS * 1 + INTERVAL_MS * 1, duplicate: false });
    h.store.put(running(T0 + 500, true));
    assert.equal((await h.tick(1)).body.paidThrough, T0 + 500 + INTERVAL_MS * 12);
    assert.deepEqual(h.settled, [ID, ID, ID]);
  } finally {
    h.close();
  }
});

test('shadow: a tick is credited at once, a difference is recorded', async () => {
  const dir = tempDir();
  const c = core(dir, 'shadow', nodeProgram(ONE_MORE));
  const h = await host(c);
  try {
    h.store.put(running(T0 + 500));
    const r = await h.tick(1);
    assert.deepEqual(r, { status: 200, body: { paidIntervals: 2, paidThrough: T0 + 500 + INTERVAL_MS, duplicate: false } });
    await c.settled();
    const differ = JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { count: number; why: string };
    assert.equal(differ.count, 1);
    assert.match(differ.why, new RegExp(`kind 10 \\(paid\\) says until ${T0 + 500 + INTERVAL_MS + 1} where charter-host says until ${T0 + 500 + INTERVAL_MS}`));
    assert.equal(existsSync(join(dir, 'core-state.json')), false, 'not in charge');
    assert.deepEqual(h.settled, [ID]);
  } finally {
    h.close();
    c.stop();
  }
});

test('shadow: a program that never answers delays nothing', async () => {
  const dir = tempDir();
  const c = core(dir, 'shadow', nodeProgram(SILENT), { answerMs: 5000 });
  const h = await host(c);
  try {
    h.store.put(waiting());
    const at = Date.now();
    assert.equal((await h.tick(0)).status, 200);
    assert.ok(Date.now() - at < 1000, `answered in ${Date.now() - at} ms`);
    assert.equal(h.store.get(ID)!.paidThrough, T0 + INTERVAL_MS);
  } finally {
    h.close();
    c.stop();
  }
});

test('on: the program agrees: credited to exactly its number', async () => {
  const dir = tempDir();
  const c = core(dir, 'on', nodeProgram(FAKE_CORE));
  const h = await host(c);
  try {
    h.store.put(running(T0 + 500, true));
    const r = await h.tick(1);
    assert.equal(r.status, 200);
    await c.settled();
    const said = readFileSync(join(dir, 'core-shadow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; rule?: string; core?: string; fields?: string[] }).filter((l) => l.kind === 'answer' && l.rule === 'paid' && l.fields?.[0] !== '1000');
    assert.equal(said.length, 1);
    assert.deepEqual(said[0]!.fields, [String(T0 + 500), String(INTERVAL_MS), '12']);
    assert.equal(said[0]!.core, `until ${h.store.get(ID)!.paidThrough}`);
    assert.equal(h.store.get(ID)!.paidThrough, T0 + 500 + INTERVAL_MS * 12);
    assert.equal(r.body.paidThrough, h.store.get(ID)!.paidThrough);
    assert.deepEqual(h.settled, [ID]);
    assert.equal(stateOf(dir).blocked, 0);
  } finally {
    h.close();
    c.stop();
  }
});

test('on: the program is down: non-2xx, nothing credited, nothing settled, a hold is in the state file', async () => {
  const dir = tempDir();
  const c = core(dir, 'on', { program: '/no/such/charter-core', args: [] }, { waitMs: 300 });
  const h = await host(c);
  try {
    h.store.put(waiting());
    const before = h.store.get(ID);
    const r = await h.tick(0);
    assert.deepEqual(r, { status: 500, body: { error: 'internal' } });
    assert.deepEqual(h.store.get(ID), before, 'the lease is as it was');
    assert.deepEqual(h.calls, [], 'the job was not started');
    assert.deepEqual(h.settled, []);
    const s = stateOf(dir);
    assert.equal(s.blocked, 1);
    assert.equal(s.what, PAID_HELD);
    assert.match(s.why!, new RegExp(`tick 0 of lease ${ID}`));
  } finally {
    h.close();
    c.stop();
  }
});

test('on: the program disagrees: non-2xx, nothing credited', async () => {
  const dir = tempDir();
  const c = core(dir, 'on', nodeProgram(ONE_MORE));
  const h = await host(c);
  try {
    h.store.put(running(T0 + 500));
    const before = h.store.get(ID);
    const r = await h.tick(1);
    assert.deepEqual(r, { status: 500, body: { error: 'internal' } });
    assert.deepEqual(h.store.get(ID), before);
    assert.deepEqual(h.settled, []);
    assert.equal(stateOf(dir).blocked, 1);
  } finally {
    h.close();
    c.stop();
  }
});

test('on: after the program comes back the same tick is accepted and credited once', async () => {
  const dir = tempDir();
  const flag = join(dir, 'up');
  const c = core(dir, 'on', nodeProgram(downUntil(flag)), { waitMs: 300 });
  const h = await host(c);
  try {
    h.store.put(waiting());
    assert.equal((await h.tick(0)).status, 500);
    assert.equal(h.store.get(ID)!.paidIntervals, 0);
    writeFileSync(flag, '');
    let r = await h.tick(0);
    // The program starts again by itself, a little later each time it stopped: the door's next attempt finds it.
    for (let i = 0; i < 20 && r.status !== 200; i++) {
      await new Promise((ok) => setTimeout(ok, 200));
      r = await h.tick(0);
    }
    assert.deepEqual(r, { status: 200, body: { paidIntervals: 1, paidThrough: T0 + INTERVAL_MS, duplicate: false } });
    assert.deepEqual(await h.tick(0), { status: 200, body: { paidIntervals: 1, paidThrough: T0 + INTERVAL_MS, duplicate: true } });
    assert.equal(h.store.get(ID)!.paidThrough, T0 + INTERVAL_MS);
    assert.deepEqual(h.calls, [`start ${ID}`]);
    assert.deepEqual(h.settled, [ID, ID], 'the accepted tick, and the duplicate (which the door already handles: it books no tick for it)');
  } finally {
    h.close();
    c.stop();
  }
});

test('on: two ticks for one lease arrive while the program is slow: each is credited once, in order', async () => {
  const dir = tempDir();
  const c = core(dir, 'on', nodeProgram(slow(150)));
  const h = await host(c);
  try {
    h.store.put(running(T0 + 500));
    const first = h.tick(1);
    await new Promise((ok) => setTimeout(ok, 40));
    const again = h.tick(1);
    await new Promise((ok) => setTimeout(ok, 40));
    const second = h.tick(2);
    const [a, b, d] = await Promise.all([first, again, second]);
    assert.deepEqual(a, { status: 200, body: { paidIntervals: 2, paidThrough: T0 + 500 + INTERVAL_MS, duplicate: false } });
    assert.deepEqual(b, { status: 200, body: { paidIntervals: 2, paidThrough: T0 + 500 + INTERVAL_MS, duplicate: true } });
    assert.deepEqual(d, { status: 200, body: { paidIntervals: 3, paidThrough: T0 + 500 + 2 * INTERVAL_MS, duplicate: false } });
    assert.equal(h.store.get(ID)!.paidThrough, T0 + 500 + 2 * INTERVAL_MS);
    assert.equal(h.store.get(ID)!.paidIntervals, 3);
  } finally {
    h.close();
    c.stop();
  }
});

test('on: a host whose program cannot run (no AVX2, or no kind 10) runs as with it off, and says so where it is watched', async () => {
  const dir = tempDir();
  const said: string[] = [];
  const c = await paidCore({ CHARTER_CORE_PAID: 'on' }, dir, (m) => void said.push(m), { program: '/no/such/charter-core', args: [], waitMs: 100 });
  assert.equal(c, undefined);
  assert.ok(said.some((m) => /ERROR.*CHARTER_CORE_PAID=on is not used/.test(m)), said.join('; '));
  const state = JSON.parse(readFileSync(join(dir, 'core-state.json'), 'utf8')) as { at: number; notUsed?: string };
  assert.match(state.notUsed!, /cannot answer kind 10 on this machine/);
  // Set to off again, the file goes, and the alert with it.
  assert.equal(await paidCore({}, dir, () => undefined), undefined);
  assert.equal(existsSync(join(dir, 'core-state.json')), false);
  const old = nodeProgram(FAKE_CORE.replace("if (l.startsWith('10 '))", 'if (false)'));
  assert.equal(await paidCore({ CHARTER_CORE_PAID: 'on' }, dir, () => undefined, { ...old, waitMs: 500 }), undefined);
  const ok = await paidCore({ CHARTER_CORE_PAID: 'on' }, dir, () => undefined, { ...nodeProgram(FAKE_CORE), waitMs: 2000 });
  try {
    assert.ok(ok);
    assert.equal((JSON.parse(readFileSync(join(dir, 'core-state.json'), 'utf8')) as { notUsed?: string }).notUsed, undefined);
    assert.equal(ok.mode(PAID), 'on');
  } finally {
    ok?.stop();
  }
  await assert.rejects(paidCore({ CHARTER_CORE_PAID: 'yes' }, tempDir(), () => undefined), /CHARTER_CORE_PAID must be off, shadow or on/);
});

test('a program that is slow or down for a moment at start is tried again: on stays on', async () => {
  const dir = tempDir();
  const flag = join(tempDir(), 'up');
  // Down for longer than one try (800 ms), up well before the last one ends.
  setTimeout(() => writeFileSync(flag, ''), 1000);
  const c = await paidCore({ CHARTER_CORE_PAID: 'on' }, dir, () => undefined, { ...nodeProgram(downUntil(flag)), waitMs: 800, answerMs: 800 });
  try {
    assert.ok(c);
    assert.equal(c.mode(PAID), 'on');
  } finally {
    c?.stop();
  }
});

test('shadow: a program that does not answer at start does not turn the check off: ticks are credited, it alerts, and it compares once it answers', async () => {
  const dir = tempDir();
  const flag = join(tempDir(), 'up');
  const said: string[] = [];
  const c = await paidCore({ CHARTER_CORE_PAID: 'shadow' }, dir, (m) => void said.push(m), { ...nodeProgram(downUntil(flag)), waitMs: 200, answerMs: 2000, recheckMs: 50, restartMs: 0 });
  assert.ok(c);
  const h = await host(c);
  try {
    assert.match((JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { why: string }).why, /kind 10 \(paid\) is not compared/);
    assert.equal(existsSync(join(dir, 'core-state.json')), false);
    h.store.put(running(T0 + 500));
    assert.equal((await h.tick(1)).status, 200);
    await c.settled();
    assert.equal(c.counts.same, 0);
    writeFileSync(flag, '');
    for (let i = 0; i < 500 && !said.some((m) => /answers now/.test(m)); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await h.tick(2)).status, 200);
    await c.settled();
    assert.equal(c.counts.same, 1);
  } finally {
    h.close();
    c.stop();
  }
});

// ---- Random questions

const TOP = (1n << 64n) - 1n;

/** Questions whose numbers sit where the rule turns: a rate of 0 and 1 and 12, beside 2^64, and anywhere. */
function hard(n: number, seed: number): Array<[bigint, bigint, bigint]> {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  return Array.from({ length: n }, () => {
    const rate = [0n, 1n, 12n, BigInt(rnd() % 100), any()][rnd() % 5]!;
    const interval = rnd() % 3 === 0 ? any() : BigInt([30_000, 3_600_000, rnd() % 10_000_000][rnd() % 3]!);
    const add = interval * rate;
    // Beside the top: from + add near 2^64, either side.
    const from = rnd() % 4 === 0 && add <= TOP ? clip(TOP - add + BigInt(rnd() % 7) - 3n) : rnd() % 2 ? BigInt(1_700_000_000_000 + rnd()) : any();
    return [from, interval, rate];
  });
}

test('100,000 random questions: paidVerdict is paidThroughAfter, and a lease\'s numbers go through it unchanged', () => {
  const counts = { until: 0, rate: 0, too_big: 0 };
  for (const [from, interval, rate] of hard(100_000, 11)) {
    const said = paidVerdict(from, interval, rate);
    counts['until' in said ? 'until' : said.no]++;
    const sum = paidThroughAfter(from, interval, rate);
    if (rate === 0n) assert.deepEqual(said, { no: 'rate' });
    else assert.deepEqual(said, sum > TOP || interval * rate > TOP ? { no: 'too_big' } : { until: sum }, `${from} ${interval} ${rate}`);
    // As numbers, at the edge (src/lease.ts): exactly the old arithmetic wherever that is exact.
    const [f, i, r] = [Number(from), Number(interval), Number(rate)];
    assert.equal(nextPaidThrough(f, i, r), f + i * r);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 1000, `${k}: ${v}`);
});

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 10 as paidVerdict does', { skip: coreRunsHere() }, () => {
  const qs = hard(200_000, 41);
  const got = ask(qs.map((x, i) => `10 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = paidAnswerText(paidVerdict(...x));
    const k = want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `10 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['until', 'no rate', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 10 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '10 7 1000 3600000 12';
  assert.equal(ask(`${good}\n10 8 1000 3600000 0\n10 9 18446744073709551615 1 1\n`), '10 7 until 43201000\n10 8 no rate\n10 9 no too_big\n');
  const bad = [good + ' ', good + ' 1', '10 7 1000 3600000', good.replace(' 12', ' 012'), good.replace(' 1000', ' 18446744073709551616'), good.replace(' 1000', ' -1000'), '010 7 1000 3600000 12'];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

// ---- Host runs: ticks as the door sends them, with restarts of the host and outages of the program

/** `inner` (a FAKE_CORE script, or the real program when `real`), down while `flag` exists: it exits, and will not start. */
function outageable(flag: string, real: boolean): { program: string; args: string[] } {
  const watch = `const fs = require('fs'); if (fs.existsSync(${JSON.stringify(flag)})) process.exit(1); setInterval(() => { if (fs.existsSync(${JSON.stringify(flag)})) process.exit(1); }, 5);\n`;
  const body = real
    ? `const c = require('child_process').spawn(${JSON.stringify(CORE_PROGRAM)}, [], { stdio: 'inherit' }); c.on('exit', (code) => process.exit(code ?? 1)); process.on('exit', () => c.kill('SIGKILL'));`
    : FAKE_CORE;
  return nodeProgram(watch + body);
}

const RUNS = 20;
const STEPS = 16;

/**
 * One run: a lease on a host in charge (kind 10 on) and the same lease on a host with it off, sent the same ticks. A tick the
 * host in charge answers 500 changes nothing there and is never settled, and is not sent to the other; every other answer,
 * the lease after it, and what was settled are the same on both. Between ticks: time passes, the home falls asleep or
 * wakes, the program goes down or comes back, the host in charge restarts (same leases file, new program).
 */
async function hostRun(seed: number, real: boolean): Promise<{ asked: number; held: number }> {
  const below = seeded(seed);
  const dir = mkdtempSync(join(tmpdir(), 'host-paid-run-'));
  const flag = join(dir, 'down');
  let clock = T0;
  let asked = 0;
  let held = 0;
  const start = async (store: LeaseStore, paid?: ServiceCore) => {
    const settled: string[] = [];
    const runner = {
      create: async () => undefined, start: async () => undefined, stop: async () => undefined, exited: async () => 0, output: async () => Buffer.alloc(0),
      alive: async () => true, ready: async () => true, ensureHome: async () => ({ homeId: '', port: 0, createdAt: 0, paidOnce: false }), publishHome: async () => undefined,
      retireHome: async () => undefined, homeAccess: async () => null, removeHome: async () => undefined, writePaidThrough: async () => undefined,
    } as Runner;
    const app = hostHttpApp({
      store, runner, offer: OFFER, now: () => clock, log: () => undefined, ...(paid ? { paid } : {}),
      door: () => DOOR.address, origin: () => ORIGIN, offerJson: () => ({}),
      tickGate: stubGate(() => OFFER.tickPrice, { settle: ({ leaseId }) => void settled.push(leaseId) }),
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tick = async (index: number) => {
      const path = `/v1/leases/${ID}/ticks`;
      const text = JSON.stringify({ index });
      const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, text, clock);
      const res = await fetch(base + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: text });
      return { status: res.status, body: (await res.json()) as unknown };
    };
    return { settled, tick, close: () => new Promise<void>((r) => server.close(() => r())), paid };
  };
  const program = outageable(flag, real);
  const newCore = () => core(dir, 'on', program, { waitMs: 100, answerMs: 500 });
  const onStore = new LeaseStore(join(dir, 'leases.json'));
  const offStore = new LeaseStore();
  onStore.put(waiting());
  offStore.put(waiting());
  let on = await start(onStore, newCore());
  const off = await start(offStore);
  try {
    for (let step = 0; step < STEPS; step++) {
      const what = below(12);
      if (what === 0) clock += below(3) * INTERVAL_MS;
      else if (what === 1) {
        // The window loop puts the home to sleep, or wakes it: the rate in force changes, on both hosts alike.
        const flip = (l: Lease): Lease => {
          if (l.sleep) {
            const { sleep: _s, ...rest } = l;
            return rest as Lease;
          }
          return { ...l, sleep: { phase: 'asleep', hoursPerPaidHour: 12 } } as Lease;
        };
        onStore.put(flip(onStore.get(ID)!));
        offStore.put(flip(offStore.get(ID)!));
      } else if (what === 2) {
        if (existsSync(flag)) rmSync(flag);
        else writeFileSync(flag, '');
      } else if (what === 3) {
        await on.close();
        on.paid?.stop();
        on = await start(onStore, newCore());
      } else {
        const next = offStore.get(ID)!.paidIntervals;
        const index = Math.max(0, next + [0, 0, 0, 0, -1, 1][below(6)]!);
        const before = onStore.get(ID);
        const settledBefore = on.settled.length;
        const a = await on.tick(index);
        asked++;
        if (a.status === 500) {
          held++;
          assert.deepEqual(a.body, { error: 'internal' });
          assert.deepEqual(onStore.get(ID), before, `seed ${seed} step ${step}: a held tick changed the lease`);
          assert.equal(on.settled.length, settledBefore, `seed ${seed} step ${step}: a held tick was settled`);
          continue;
        }
        const b = await off.tick(index);
        assert.deepEqual(a, b, `seed ${seed} step ${step}: index ${index}`);
        assert.deepEqual(onStore.get(ID), offStore.get(ID), `seed ${seed} step ${step}: the leases differ`);
        assert.equal(on.settled.length - settledBefore, a.status === 200 ? 1 : 0);
      }
    }
    assert.deepEqual(onStore.get(ID), offStore.get(ID));
    return { asked, held };
  } finally {
    await on.close();
    // Its last records reach the disk before the folder goes.
    await on.paid?.settled();
    on.paid?.stop();
    await off.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
}

const seedsOf = (fallback: number): number[] => {
  const [from, to] = (process.env.CHARTER_PAID_SEEDS ?? `1-${fallback}`).split('-').map(Number) as [number, number?];
  return Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
};

test('paid runs: with kind 10 in charge a host credits exactly what a host with it off credits, or nothing and settles nothing', { timeout: 600_000 }, async () => {
  let asked = 0;
  let held = 0;
  for (const seed of seedsOf(RUNS)) {
    const r = await hostRun(seed, false);
    asked += r.asked;
    held += r.held;
  }
  assert.ok(asked > held && held > 0, `${asked} ticks, ${held} held`);
  if (process.env.CHARTER_PAID_SEEDS) console.log(`paid runs (fake program): ${seedsOf(RUNS).length} runs, ${asked} ticks, ${held} held`);
});

test('paid runs, the real charter-core in charge: the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  let asked = 0;
  let held = 0;
  for (const seed of seedsOf(RUNS)) {
    const r = await hostRun(seed, true);
    asked += r.asked;
    held += r.held;
  }
  assert.ok(asked > held && held > 0, `${asked} ticks, ${held} held`);
  if (process.env.CHARTER_PAID_SEEDS) console.log(`paid runs (real program): ${seedsOf(RUNS).length} runs, ${asked} ticks, ${held} held`);
});

test('a host install carries the program: npm packs core/bin with the host (README.md, "Run a host": npm install -g .)', () => {
  const root = new URL('../../', import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { files?: string[]; bin?: Record<string, string> };
  assert.equal(pkg.bin?.['charter-host'], 'dist/host/main.js');
  assert.ok(pkg.files === undefined || pkg.files.some((f) => f === 'core' || f === 'core/bin' || f.startsWith('core/bin/')), 'package.json files leaves core/bin out');
  assert.equal(existsSync(new URL('.npmignore', root)), false, 'an .npmignore would replace .gitignore for npm');
  assert.ok(!/^\/?core(\/bin)?\/?$/m.test(readFileSync(new URL('.gitignore', root), 'utf8')), '.gitignore leaves core/bin out');
  assert.ok(existsSync(new URL('core/bin/charter-core', root)));
  // CORE_PROGRAM is found from dist/core/client.js as from src/core/client.ts: two folders up.
  assert.ok(CORE_PROGRAM.endsWith(join('core', 'bin', 'charter-core')));
});

test('on: a first tick whose start never ends holds no turn: a resend of the same index is a duplicate at once', async () => {
  const dir = tempDir();
  const c = core(dir, 'on', nodeProgram(FAKE_CORE));
  // Docker hangs on start: the first tick is written, then never answered.
  const h = await host(c, { start: () => new Promise<void>(() => undefined) });
  const hung = new AbortController();
  try {
    h.store.put(waiting());
    const first = h.tick(0, ID, hung.signal).catch(() => 'aborted');
    for (let i = 0; i < 200 && h.store.get(ID)!.paidIntervals === 0; i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(h.store.get(ID)!.paidIntervals, 1, 'the first tick was written');
    // The door's resend after its own time limit. Queued behind the hung start, it would not answer within the second.
    const at = Date.now();
    const resend = await Promise.race([h.tick(0), new Promise<'held'>((ok) => setTimeout(() => ok('held'), 1000))]);
    assert.notEqual(resend, 'held', 'the resend waited for the hung start');
    assert.deepEqual(resend, { status: 200, body: { paidIntervals: 1, paidThrough: T0 + INTERVAL_MS, duplicate: true } });
    assert.ok(Date.now() - at < 1000);
    // The next tick is not held up either.
    assert.deepEqual(await h.tick(1), { status: 200, body: { paidIntervals: 2, paidThrough: T0 + 2 * INTERVAL_MS, duplicate: false } });
    hung.abort();
    assert.equal(await first, 'aborted');
  } finally {
    hung.abort();
    h.close();
    c.stop();
  }
});
