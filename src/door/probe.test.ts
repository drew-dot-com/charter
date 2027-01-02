import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pythonJob } from '../jobs.js';
import { HostError, type HostApi } from '../tenant/host-api.js';
import type { JobSpec, Lease, Offer } from '../types.js';
import { CapitalBook } from './capital.js';
import { CapitalCapError, DepositPendingError, doorPayer, NotCheckedError } from './host-http.js';
import { capitalAllocator, FORGET_AFTER_MS, HostRegistry, hostIdOf } from './hosts.js';
import { DEFAULT_PROBE_MAX_TICK, doorDealings, FORGET_ASKS, PROBE_MAX_WAIT_MS, PROBE_ROUND_MS, PROBE_SCRIPT, probeHost, startProbes } from './probe.js';

const NONCE = '0123456789abcdef0123456789abcdef';
const DIGEST = createHash('sha256').update(NONCE).digest('hex');

const OFFER: Offer = {
  id: 'o1', hostId: 'ab'.repeat(32), url: 'https://host.example', payTo: `0x${'3'.repeat(40)}`, cpu: 1, memoryMiB: 1024, intervalSeconds: 60,
  firstTickGraceSeconds: 90, tickPrice: 7000n, openPrice: 0n, statusPrice: 0n, images: ['charter-job-python'],
  hiddenHost: false, hiddenEgress: false, expiresAt: 9_999_999_999_000,
};

interface Fake {
  api: HostApi;
  calls: string[];
  jobs: JobSpec[];
}

/** A host that runs the job: `doneAfter` status reads see it booting, then done with `stdout`, unless `closeWith` is set. */
function fakeHost(o: { stdout?: string; doneAfter?: number; openClosed?: boolean; openBusy?: boolean; closeWith?: Lease['closedReason']; never?: boolean; tickError?: Error } = {}): Fake {
  const calls: string[] = [];
  const jobs: JobSpec[] = [];
  let reads = 0;
  const lease = (state: Lease['state'], extra: Partial<Lease> = {}): Lease => ({
    id: 'l1', offerId: OFFER.id, job: jobs[0]!, state, createdAt: 0, paidIntervals: 1, ...extra,
  });
  const result = JSON.stringify({ kind: 'python', exitCode: 0, stdout: o.stdout ?? `${DIGEST}\n`, stderr: '' });
  const api: HostApi = {
    open: async (job) => {
      calls.push('open');
      jobs.push(job);
      if (o.openBusy) return { leaseId: 'l1', state: 'closed', closedReason: 'busy' };
      return o.openClosed ? { leaseId: 'l1', state: 'closed', closedReason: 'boot_failed', error: 'no such image' } : { leaseId: 'l1', state: 'awaiting_first_tick' };
    },
    tick: async (leaseId, index) => {
      calls.push(`tick ${leaseId} ${index}`);
      if (o.tickError) throw o.tickError;
      return { paidIntervals: 1, paidThrough: 1, duplicate: false };
    },
    status: async () => {
      calls.push('status');
      if (o.closeWith) return lease('closed', { closedReason: o.closeWith });
      if (o.never || reads++ < (o.doneAfter ?? 0)) return lease('running');
      return lease('done', { outputParts: 1 });
    },
    outputPart: async (_id, part) => {
      calls.push(`part ${part}`);
      return { part, parts: 1, data: Buffer.from(result).toString('base64') };
    },
    output: async () => {
      throw new Error('probe reads one part only');
    },
    spent: () => 0n,
  };
  return { api, calls, jobs };
}

function clock(): { now: () => number; sleep: (ms: number) => Promise<void>; sleeps: number[] } {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms) => void (sleeps.push(ms), (t += ms)), sleeps };
}

test('PROBE_SCRIPT hashes the nonce and refuses one that is not plain hex', () => {
  assert.equal(PROBE_SCRIPT(NONCE), `import hashlib\nprint(hashlib.sha256(b"${NONCE}").hexdigest())`);
  assert.throws(() => PROBE_SCRIPT('a"); import os; ("'));
  assert.throws(() => PROBE_SCRIPT(''));
});

test('a host that prints the right digest passes', async () => {
  const f = fakeHost({ doneAfter: 2 });
  const c = clock();
  assert.deepEqual(await probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...c }), { passed: true });
  assert.deepEqual(f.jobs, [pythonJob(PROBE_SCRIPT(NONCE))]);
  assert.deepEqual(f.calls, ['open', 'tick l1 0', 'status', 'status', 'status', 'part 0']);
  assert.deepEqual(c.sleeps, [2000, 2000]);
});

test('a wrong digest fails wrong_output', async () => {
  const f = fakeHost({ stdout: `${'0'.repeat(64)}\n` });
  assert.deepEqual(await probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'wrong_output' });
});

test('a lease closed with boot_failed fails boot_failed, at open or later', async () => {
  const atOpen = fakeHost({ openClosed: true });
  assert.deepEqual(await probeHost(atOpen.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'boot_failed' });
  assert.deepEqual(atOpen.calls, ['open'], 'no tick for a lease that never booted');
  const later = fakeHost({ closeWith: 'boot_failed' });
  assert.deepEqual(await probeHost(later.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'boot_failed' });
});

test('no done within one interval fails timeout, polling every 2 s', async () => {
  const f = fakeHost({ never: true });
  const c = clock();
  assert.deepEqual(await probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...c }), { passed: false, reason: 'timeout' });
  assert.ok(c.sleeps.every((ms) => ms === 2000));
  assert.equal(c.sleeps.length, 30);
  assert.equal(f.calls.filter((x) => x === 'status').length, 31);
});

test('an hourly offer still times out after PROBE_MAX_WAIT_MS, 5 minutes', async () => {
  assert.equal(PROBE_MAX_WAIT_MS, 300_000);
  const f = fakeHost({ never: true });
  const c = clock();
  assert.deepEqual(await probeHost(f.api, { ...OFFER, intervalSeconds: 3600 }, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...c }), { passed: false, reason: 'timeout' });
  assert.equal(c.sleeps.length, 150);
});

test('a full host answering the open closed busy is no result: reason busy, nothing paid', async () => {
  const f = fakeHost({ openBusy: true });
  assert.deepEqual(await probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'busy' });
  assert.deepEqual(f.calls, ['open']);
});

test('after an accepted open, a lease that ends closed busy is a failed probe: only the open says the host is full', async () => {
  let full = 0;
  const probe = (f: Fake) => probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, onFull: () => void full++, ...clock() });
  const atOpen = fakeHost({ openBusy: true });
  await probe(atOpen);
  assert.equal(full, 1, 'the open answered busy');
  const paid = fakeHost({ closeWith: 'busy' });
  assert.deepEqual(await probe(paid), { passed: false, reason: 'busy' });
  assert.deepEqual(paid.calls, ['open', 'tick l1 0', 'status']);
  assert.equal(full, 1, 'the paid lease is not a full host');
});

test('a host error fails host_error; a door capital refusal is not the host failing', async () => {
  const refused = fakeHost({ tickError: new HostError(402, 'unexpected_payment') });
  assert.deepEqual(await probeHost(refused.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'host_error' });
  const down = fakeHost({ tickError: new TypeError('fetch failed') });
  assert.deepEqual(await probeHost(down.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'unreachable' });
  const broke = fakeHost({ tickError: new CapitalCapError('h') });
  await assert.rejects(probeHost(broke.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), CapitalCapError);
});

test('an offer whose tick costs more than probeMaxTick fails price_too_high with nothing opened or paid', async () => {
  const f = fakeHost();
  const dear = { ...OFFER, tickPrice: 10n ** 12n };
  assert.deepEqual(await probeHost(f.api, dear, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() }), { passed: false, reason: 'price_too_high' });
  assert.deepEqual(f.calls, []);
  assert.equal(DEFAULT_PROBE_MAX_TICK, 10_000n);
  const atCap = fakeHost();
  assert.deepEqual(await probeHost(atCap.api, { ...OFFER, tickPrice: 10_000n }, { nonce: NONCE, probeMaxTick: 10_000n, ...clock() }), { passed: true });
});

function newRegistry(): HostRegistry {
  return new HostRegistry(join(mkdtempSync(join(tmpdir(), 'probe-')), 'hosts.json'));
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond());
}

test('startProbes probes due hosts at once: a pass lists, a bad offer fails, a capital refusal is no result', async () => {
  const reg = newRegistry();
  const good = (reg.register('https://good.example', 1) as { hostId: string }).hostId;
  const bad = (reg.register('https://bad.example', 2) as { hostId: string }).hostId;
  const broke = (reg.register('https://broke.example', 3) as { hostId: string }).hostId;
  const nonces: string[] = [];
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg,
    perDay: 10,
    now: () => 5_000_000,
    log: (m) => logs.push(m),
    sleep: async () => undefined,
    depositFor: () => 100_000n,
    locked: () => 0n,
    probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => (url.includes('bad') ? 'bad_offer' : { ...OFFER, id: url }),
    apiOf: (o) => {
      if (o.id.includes('broke')) return fakeHost({ tickError: new CapitalCapError('broke') }).api;
      const f = fakeHost();
      const open = f.api.open;
      // Answers whatever nonce the door picked.
      f.api.open = async (job) => {
        const n = /b"([0-9a-f]+)"/.exec(job.args.SCRIPT!)![1]!;
        nonces.push(n);
        const r = await open(job);
        f.api.outputPart = async (_id, part) => ({ part, parts: 1, data: Buffer.from(createHash('sha256').update(n).digest('hex')).toString('base64') });
        return r;
      };
      return f.api;
    },
  });
  try {
    await until(() => reg.get(good)!.state === 'listed' && reg.get(bad)!.state === 'hidden' && logs.some((l) => l.includes('broke')));
    assert.equal(reg.get(good)!.offer!.id, 'https://good.example');
    assert.equal(reg.get(broke)!.state, 'probing');
    assert.deepEqual(reg.get(broke)!.probes, { passed: 0, failed: 0, consecutiveFailed: 0, lastAt: 5_000_000 });
    assert.equal(reg.firstProbesToday(5_000_000), 3);
    assert.equal(nonces.length, 1);
    assert.match(nonces[0]!, /^[0-9a-f]{32}$/);
  } finally {
    stop();
  }
});

/** A host that passes any probe (or prints a wrong digest); its tick 0 locks 0.10 for it, as the door's onDeposit would. */
function honestHost(locked: Map<string, bigint>, hostId: string, opens: string[], pass = true): HostApi {
  let nonce = '';
  const f = fakeHost();
  return {
    ...f.api,
    open: async (job) => {
      opens.push(hostId);
      nonce = /b"([0-9a-f]+)"/.exec(job.args.SCRIPT!)![1]!;
      return { leaseId: 'l1', state: 'awaiting_first_tick' };
    },
    tick: async () => {
      locked.set(hostId, (locked.get(hostId) ?? 0n) + 100_000n);
      return { paidIntervals: 1, paidThrough: 1, duplicate: false };
    },
    outputPart: async (_id, part) => ({ part, parts: 1, data: Buffer.from(pass ? createHash('sha256').update(nonce).digest('hex') : 'nope').toString('base64') }),
  };
}

const CAPS = { probeDeposit: 100_000n, hostDeposit: 500_000n, probeCap: 1_000_000n, hostCap: 10_000_000n };
const NOW = 5_000_000;

/** A registry with 9 unproven hosts holding 0.10 each (0.90 of the 1 USDC probe cap) and probed just now. */
function nearlyFull(): { reg: HostRegistry; locked: Map<string, bigint> } {
  const reg = newRegistry();
  const locked = new Map<string, bigint>();
  for (let i = 0; i < 9; i++) {
    const id = (reg.register(`https://old${i}.example`, 1) as { hostId: string }).hostId;
    reg.probeResult(id, false, NOW);
    locked.set(id, 100_000n);
  }
  return { reg, locked };
}

test('a round probes one host at a time: two hosts at 0.90 locked do not both get the last 0.10', async () => {
  const { reg, locked } = nearlyFull();
  const a = (reg.register('https://a.example', 10) as { hostId: string }).hostId;
  const b = (reg.register('https://b.example', 11) as { hostId: string }).hostId;
  const opens: string[] = [];
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => NOW, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor: capitalAllocator({ registry: reg, locked: (id) => locked.get(id) ?? 0n, ...CAPS }),
    locked: (id) => locked.get(id) ?? 0n,
    probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url }),
    // a fails, so it stays unproven and its 0.10 stays in the probe tier.
    apiOf: (o) => honestHost(locked, hostIdOf(o.id), opens, false),
  });
  try {
    await until(() => logs.length >= 2);
    assert.deepEqual(opens, [a]);
    assert.equal(reg.get(a)!.state, 'hidden');
    assert.equal(reg.get(b)!.state, 'probing');
    assert.equal(reg.get(b)!.probes.lastAt, undefined);
    assert.equal(reg.firstProbesToday(NOW), 1);
    assert.ok(logs.some((l) => l.includes('b.example') && l.includes('waits for door capital')));
  } finally {
    stop();
  }
});

test('a round while capital is refused counts nothing and opens nothing, round after round', async () => {
  const { reg, locked } = nearlyFull();
  locked.set([...locked.keys()][0]!, 200_000n);
  const id = (reg.register('https://a.example', 10) as { hostId: string }).hostId;
  const opens: string[] = [];
  for (let round = 0; round < 2; round++) {
    const logs: string[] = [];
    const stop = startProbes({
      registry: reg, perDay: 10, now: () => NOW, log: (m) => logs.push(m), sleep: async () => undefined,
      depositFor: capitalAllocator({ registry: reg, locked: (h) => locked.get(h) ?? 0n, ...CAPS }),
      locked: (h) => locked.get(h) ?? 0n,
      probeMaxTick: DEFAULT_PROBE_MAX_TICK,
      fetchOffer: async () => assert.fail('no offer fetch for a host the door cannot fund'),
      apiOf: (o) => honestHost(locked, hostIdOf(o.id), opens),
    });
    try {
      await until(() => logs.length >= 1);
    } finally {
      stop();
    }
  }
  assert.deepEqual(opens, []);
  assert.equal(reg.firstProbesToday(NOW), 0);
  assert.equal(reg.get(id)!.state, 'probing');
  assert.equal(reg.get(id)!.probes.lastAt, undefined);
});

test('startProbes records price_too_high as a failed probe and pays nothing', async () => {
  const reg = newRegistry();
  const id = (reg.register('https://dear.example', 1) as { hostId: string }).hostId;
  const opens: string[] = [];
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => NOW, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor: () => 100_000n,
    locked: () => 0n,
    probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url, tickPrice: 1_000_000n }),
    apiOf: (o) => honestHost(new Map(), hostIdOf(o.id), opens),
  });
  try {
    await until(() => reg.get(id)!.state === 'hidden');
    assert.deepEqual(opens, []);
    assert.equal(reg.get(id)!.probes.failed, 1);
    assert.ok(logs.some((l) => l.includes('price_too_high')));
  } finally {
    stop();
  }
});

test('with the proven tier full, a hidden proven host with funds locked is still re-probed; one with nothing locked waits', async () => {
  const reg = newRegistry();
  const locked = new Map<string, bigint>();
  const T = NOW + 2 * 86_400_000;
  // 20 proven hosts at 0.50 fill the 10 USDC tier; probed just before T, so not due.
  for (let i = 0; i < 20; i++) {
    const id = (reg.register(`https://full${i}.example`, 1) as { hostId: string }).hostId;
    reg.probeResult(id, true, T - 1);
    locked.set(id, 500_000n);
  }
  const funded = (reg.register('https://funded.example', 2) as { hostId: string }).hostId;
  const empty = (reg.register('https://empty.example', 3) as { hostId: string }).hostId;
  for (const id of [funded, empty]) {
    reg.probeResult(id, true, NOW);
    reg.leaseHostFailed(id, NOW + 1);
    reg.leaseHostFailed(id, NOW + 2);
    assert.equal(reg.get(id)!.state, 'hidden');
  }
  locked.set(funded, 100_000n);
  const depositFor = capitalAllocator({ registry: reg, locked: (h) => locked.get(h) ?? 0n, ...CAPS });
  assert.equal(depositFor(funded), 'over_cap');
  assert.equal(depositFor(empty), 'over_cap');
  const opens: string[] = [];
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => T, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor,
    locked: (h) => locked.get(h) ?? 0n,
    probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url }),
    apiOf: (o) => honestHost(locked, hostIdOf(o.id), opens),
  });
  try {
    await until(() => logs.length >= 2);
    assert.deepEqual(opens, [funded]);
    assert.equal(reg.get(funded)!.state, 'listed');
    assert.equal(reg.get(funded)!.leases.consecutiveHostFailed, 0);
    assert.equal(reg.get(empty)!.state, 'hidden');
    assert.equal(reg.get(empty)!.probes.lastAt, NOW);
    assert.ok(logs.some((l) => l.includes('empty.example') && l.includes('waits for door capital')));
  } finally {
    stop();
  }
});

/** One probe round at `now`; `busyHosts` answer the open closed busy. */
async function busyRound(reg: HostRegistry, o: { now: number; perDay: number; busyHosts: Set<string>; opens: string[]; logs?: number }): Promise<void> {
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: o.perDay, now: () => o.now, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor: () => 100_000n, locked: () => 0n, probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url }),
    apiOf: (of) => {
      const id = hostIdOf(of.id);
      const h = honestHost(new Map(), id, o.opens);
      return o.busyHosts.has(id) ? { ...h, open: async (job) => (await h.open(job), { leaseId: 'l1', state: 'closed', closedReason: 'busy' }) } : h;
    },
  });
  try {
    await until(() => logs.length >= (o.logs ?? 1));
  } finally {
    stop();
  }
}

test('a listed host answering busy records nothing; a door that starts again probes it at once', async () => {
  const reg = newRegistry();
  // A listed host, due again: three busy rounds in a row must not drop it.
  const listed = (reg.register('https://listed.example', 2) as { hostId: string }).hostId;
  reg.probeResult(listed, true, NOW - 2 * 86_400_000);
  const busyHosts = new Set([listed]);
  const opens: string[] = [];
  for (let i = 0; i < 3; i++) await busyRound(reg, { now: NOW, perDay: 10, busyHosts, opens });
  assert.equal(opens.length, 3, 'asked at each start');
  assert.equal(reg.get(listed)!.state, 'listed');
  assert.equal(reg.get(listed)!.probes.consecutiveFailed, 0);
  assert.equal(reg.get(listed)!.probes.failed, 0);
  assert.equal(reg.get(listed)!.probes.lastAt, NOW - 2 * 86_400_000);
  busyHosts.clear();
  await busyRound(reg, { now: NOW, perDay: 10, busyHosts, opens });
  assert.equal(reg.get(listed)!.probes.lastAt, NOW);
  assert.equal(reg.get(listed)!.probes.passed, 2);
});

test('a full host is asked for a lease once an hour, while its offer is read every round', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const reg = newRegistry();
  const url = 'https://full.example';
  const full = (reg.register(url, 2) as { hostId: string }).hostId;
  reg.probeResult(full, true, NOW - 2 * 86_400_000);
  let now = NOW;
  let isFull = true;
  let isDown = false;
  let reads = 0;
  const opens: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => now, log: () => undefined, sleep: async () => undefined,
    depositFor: () => 100_000n, locked: () => 0n, probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async () => (reads++, isDown ? 'bad_offer' : { ...OFFER, id: url }),
    apiOf: () => {
      const h = honestHost(new Map(), full, opens);
      return isFull ? { ...h, open: async (job) => (await h.open(job), { leaseId: 'l1', state: 'closed', closedReason: 'busy' }) } : h;
    },
  });
  // The rounds after the first, each run to its end.
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const rounds = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      now += PROBE_ROUND_MS;
      t.mock.timers.tick(PROBE_ROUND_MS);
      await settle();
    }
  };
  try {
    await settle();
    assert.equal(opens.length, 1);
    await rounds(5);
    assert.equal(opens.length, 1, 'no lease asked for within the hour');
    assert.equal(reads, 6, 'the offer is read every round');
    await rounds(1);
    assert.equal(opens.length, 2, 'asked again after an hour');
    assert.equal(reg.get(full)!.probes.failed, 0);
    isFull = false;
    await rounds(6);
    assert.equal(opens.length, 3);
    assert.equal(reg.get(full)!.probes.lastAt, now, 'a host with room again is probed');
    // Full again a day later, and then down: seen at the next round, not after the hour.
    isFull = true;
    now += 86_400_000;
    await rounds(1);
    assert.equal(opens.length, 4);
    isDown = true;
    await rounds(1);
    assert.equal(reg.get(full)!.state, 'hidden');
  } finally {
    stop();
  }
});

/** A door with one host whose probe lease closes `busy` once its tick is paid. `rounds(n)` runs n more rounds. */
function paidThenClosed(t: TestContext, reg: HostRegistry, hostId: string) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = NOW;
  const calls: string[] = [];
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => now, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor: () => 100_000n, locked: () => 0n, probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url }),
    apiOf: () => {
      const f = fakeHost({ closeWith: 'busy' });
      const { open, tick } = f.api;
      f.api.open = async (job) => (calls.push(`open ${hostId}`), open(job));
      f.api.tick = async (leaseId, index) => (calls.push('tick'), tick(leaseId, index));
      return f.api;
    },
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const rounds = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      now += PROBE_ROUND_MS;
      t.mock.timers.tick(PROBE_ROUND_MS);
      await settle();
    }
  };
  return { calls, logs, stop, settle, rounds };
}

test('a listed host: a probe that was paid for and ends closed busy is a failed probe', async (t) => {
  const reg = newRegistry();
  const id = (reg.register('https://listed.example', 1) as { hostId: string }).hostId;
  reg.probeResult(id, true, NOW - 2 * 86_400_000);
  const d = paidThenClosed(t, reg, id);
  try {
    await d.settle();
    assert.deepEqual(d.calls, [`open ${id}`, 'tick']);
    assert.equal(reg.get(id)!.state, 'hidden');
    assert.equal(reg.get(id)!.probes.failed, 1);
    assert.equal(reg.get(id)!.probes.lastAt, NOW);
    assert.ok(d.logs.some((l) => l.endsWith('failed, busy')));
    await d.rounds(2);
    assert.equal(d.calls.length, 2, 'nothing opened or paid before the retry is due');
    // The one quick retry of any first failed probe, then nothing for a day.
    await d.rounds(1);
    assert.equal(d.calls.length, 4);
    assert.equal(reg.get(id)!.probes.failed, 2);
    await d.rounds(12);
    assert.equal(d.calls.length, 4);
  } finally {
    d.stop();
  }
});

test('a hidden host: a probe that was paid for and ends closed busy is a failed probe', async (t) => {
  const reg = newRegistry();
  const id = (reg.register('https://hidden.example', 1) as { hostId: string }).hostId;
  reg.probeResult(id, false, NOW - 2 * 86_400_000);
  const d = paidThenClosed(t, reg, id);
  try {
    await d.settle();
    assert.deepEqual(d.calls, [`open ${id}`, 'tick']);
    assert.equal(reg.get(id)!.state, 'hidden');
    assert.equal(reg.get(id)!.probes.failed, 2);
    assert.equal(reg.get(id)!.probes.lastAt, NOW);
    await d.rounds(12);
    assert.equal(d.calls.length, 2, 'nothing opened or paid again inside the day');
  } finally {
    d.stop();
  }
});

test('a probing host answering busy is a failed probe that uses a first-probe slot, so it cannot hold the line', async () => {
  const reg = newRegistry();
  // perDay 1: the older host takes the only slot. Were busy no result for it, it would take that slot every day.
  const old = (reg.register('https://old-busy.example', 1) as { hostId: string }).hostId;
  const late = (reg.register('https://late.example', 2) as { hostId: string }).hostId;
  const busyHosts = new Set([old]);
  const opens: string[] = [];
  await busyRound(reg, { now: NOW, perDay: 1, busyHosts, opens });
  assert.deepEqual(opens, [old]);
  assert.equal(reg.firstProbesToday(NOW), 1, 'the busy first probe is counted');
  assert.equal(reg.get(old)!.state, 'hidden');
  assert.equal(reg.get(old)!.probes.failed, 1);
  assert.equal(reg.get(old)!.probes.lastAt, NOW);
  // The next day the late host gets its first probe; the old one is re-probed as a hidden host.
  const next = NOW + 86_400_000;
  await busyRound(reg, { now: next, perDay: 1, busyHosts, opens, logs: 2 });
  assert.deepEqual(opens, [old, old, late]);
  assert.equal(reg.get(late)!.state, 'listed');
  assert.equal(reg.get(old)!.state, 'hidden', 'a hidden host answering busy records nothing');
  assert.equal(reg.get(old)!.probes.failed, 1);
});

test("a probe's tick is said to be booked once it has ended, however it did: no ledger has its cost", async () => {
  for (const tickError of [undefined, new HostError(500, 'boom')]) {
    const f = fakeHost(tickError ? { tickError } : {});
    const told: Array<[string, number, string | undefined]> = [];
    f.api.booked = (id, index) => void told.push([id, index, f.calls.at(-1)]);
    await probeHost(f.api, OFFER, { nonce: NONCE, probeMaxTick: DEFAULT_PROBE_MAX_TICK, ...clock() });
    assert.deepEqual(told, [['l1', 0, 'tick l1 0']]);
  }
});

/** A door whose rounds are run one by one: `rounds(n)` runs n more, each PROBE_ROUND_MS on. */
function doorRounds(t: TestContext, reg: HostRegistry, o: Partial<Parameters<typeof startProbes>[0]> & { apiOf: (offer: Offer) => HostApi }) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { t: NOW };
  const logs: string[] = [];
  const stop = startProbes({
    registry: reg, perDay: 10, now: () => clock.t, log: (m) => logs.push(m), sleep: async () => undefined,
    depositFor: () => 100_000n, locked: () => 0n, probeMaxTick: DEFAULT_PROBE_MAX_TICK,
    fetchOffer: async (url) => ({ ...OFFER, id: url }),
    ...o,
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
  const rounds = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      clock.t += PROBE_ROUND_MS;
      t.mock.timers.tick(PROBE_ROUND_MS);
      await settle();
    }
  };
  return { clock, logs, stop, settle, rounds };
}

const idIn = (reg: HostRegistry, url: string, at: number): string => (reg.register(url, at) as { hostId: string }).hostId;

test('a round gives its places to hosts it can probe, the oldest first', async (t) => {
  const reg = newRegistry();
  const locked = new Map<string, bigint>();
  // The tier of proven hosts is full; that of the others has room.
  for (let i = 0; i < 20; i++) {
    const id = idIn(reg, `https://full${i}.example`, 1);
    reg.probeResult(id, true, NOW);
    locked.set(id, 500_000n);
  }
  // Two hosts that once passed, were dropped and registered again.
  const waiting = ['https://back0.example', 'https://back1.example'].map((url) => {
    const id = idIn(reg, url, 2);
    reg.probeResult(id, true, NOW - 9 * 86_400_000);
    for (let i = 0; i < 3; i++) reg.probeResult(id, false, NOW - 5 * 86_400_000 + i);
    reg.register(url, NOW);
    return id;
  });
  const [a, b, c] = ['a', 'b', 'c'].map((n, i) => idIn(reg, `https://${n}.example`, 10 + i));
  const opens: string[] = [];
  const d = doorRounds(t, reg, {
    perDay: 2,
    depositFor: capitalAllocator({ registry: reg, locked: (id) => locked.get(id) ?? 0n, ...CAPS }),
    locked: (id) => locked.get(id) ?? 0n,
    apiOf: (o) => honestHost(locked, hostIdOf(o.id), opens, false),
  });
  try {
    await d.settle();
    assert.deepEqual(opens, [a, b]);
    assert.equal(reg.firstProbesToday(NOW), 2);
    for (const id of waiting) assert.equal(reg.get(id)!.state, 'probing');
    assert.equal(d.logs.filter((l) => l.includes('waits for door capital')).length, 1);
    assert.ok(d.logs.some((l) => l.includes('1 more new hosts wait for door capital')));
    await d.rounds(2);
    assert.equal(reg.get(c!)!.state, 'probing', 'the day has its number of first probes');
    assert.ok(!opens.includes(c!));
  } finally {
    d.stop();
  }
});

for (const [name, tickError] of [['no capital', new CapitalCapError('h')], ['a deposit under way', new DepositPendingError('h')], ['a voucher not checked', new NotCheckedError()]] as const) {
  test(`a new host whose probe ends with ${name} after the open has had its first probe and waits a day`, async (t) => {
    const reg = newRegistry();
    const id = idIn(reg, 'https://a.example', 1);
    const opens: string[] = [];
    const d = doorRounds(t, reg, {
      apiOf: () => {
        const f = fakeHost({ tickError });
        return { ...f.api, open: async (job) => (opens.push(id), f.api.open(job)) };
      },
    });
    try {
      await d.settle();
      assert.equal(opens.length, 1);
      assert.equal(reg.firstProbesToday(NOW), 1);
      assert.equal(reg.get(id)!.state, 'probing');
      await d.rounds(3);
      assert.equal(opens.length, 1, 'not due again at the next rounds');
      d.clock.t = NOW + 86_400_000 - PROBE_ROUND_MS;
      await d.rounds(1);
      assert.equal(opens.length, 2, 'due after a day');
    } finally {
      d.stop();
    }
  });
}

test('a listed or hidden host whose probe ends without a result after the open stays due', async (t) => {
  const last = NOW - 2 * 86_400_000;
  for (const tickError of [new CapitalCapError('h'), new NotCheckedError()]) {
    for (const passed of [true, false]) {
      const reg = newRegistry();
      const id = idIn(reg, 'https://a.example', 1);
      reg.probeResult(id, passed, last);
      const before = reg.get(id)!;
      const d = doorRounds(t, reg, { apiOf: () => fakeHost({ tickError }).api });
      try {
        await d.settle();
        assert.ok(d.logs.some((l) => l.includes('a.example')), 'it was probed');
        assert.deepEqual(reg.get(id)!.probes, before.probes);
        assert.equal(reg.get(id)!.state, before.state);
      } finally {
        d.stop();
        t.mock.timers.reset();
      }
    }
  }
});

test('a round asks a host not heard from for its offer: one that answers stays, one that does not is forgotten', async (t) => {
  const reg = newRegistry();
  const [here, gone, wrong, funded, unread] = ['here', 'gone', 'wrong', 'funded', 'unread'].map((n) => idIn(reg, `https://${n}.example`, NOW - FORGET_AFTER_MS));
  const asked: string[] = [];
  const d = doorRounds(t, reg, {
    depositFor: () => 'over_cap', apiOf: () => assert.fail('no host is asked for a lease'),
    fetchOffer: async (url) => {
      asked.push(url);
      if (url.includes('gone')) throw new Error('no answer');
      return url.includes('wrong') ? 'bad_offer' : { ...OFFER, id: url };
    },
    hasDealings: async (id) => {
      if (id === unread) throw new Error('its folder does not read');
      return id === funded;
    },
  });
  try {
    await d.settle();
    assert.equal(reg.get(here!)!.offer!.id, 'https://here.example');
    assert.equal(reg.get(here!)!.lastSeenAt, NOW);
    assert.equal(reg.get(gone!), undefined);
    assert.equal(reg.get(wrong!), undefined);
    assert.ok(reg.get(funded!));
    assert.ok(reg.get(unread!), 'kept when nobody can say');
    assert.ok(d.logs.some((l) => l.includes('2 hosts forgotten')));
    await d.rounds(2);
    assert.deepEqual(asked, ['https://here.example', 'https://gone.example', 'https://wrong.example'], 'none is asked again each round, and none that is kept anyway');
  } finally {
    d.stop();
  }
});

test('a round asks at most FORGET_ASKS hosts not heard from; the next rounds ask the others', async (t) => {
  const reg = newRegistry();
  for (let i = 0; i < FORGET_ASKS + 2; i++) idIn(reg, `https://h${i}.example`, NOW - FORGET_AFTER_MS);
  const asked: string[] = [];
  const d = doorRounds(t, reg, {
    depositFor: () => 'over_cap', apiOf: () => assert.fail('no host is asked for a lease'), hasDealings: async () => false,
    fetchOffer: async (url) => { asked.push(url); throw new Error('no answer'); },
  });
  try {
    await d.settle();
    assert.equal(asked.length, FORGET_ASKS);
    assert.equal(reg.all().length, 2);
    await d.rounds(1);
    assert.equal(asked.length, FORGET_ASKS + 2);
    assert.equal(reg.all().length, 0);
  } finally {
    d.stop();
  }
});

test('the door has dealings with a host by a lease or probe, a row of capital, or any channel its files name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dealings-'));
  const channelDir = join(dir, 'channels');
  const capital = new CapitalBook(join(dir, 'capital.json'));
  const payer = doorPayer({ key: `0x${'1'.repeat(64)}`, channelDir, depositFor: () => 100_000n, atRisk: () => 0n });
  const id = (n: number): string => String(n).repeat(64);
  const file = (hostId: string, name: string, text: string): void => {
    const f = join(channelDir, hostId, name);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  };
  const channel = `0x${'c'.repeat(64)}`;
  // Its capital came back: the row stays, at 0.
  capital.deposited(id(2), 5n);
  capital.withdrawn(id(2), 5n);
  file(id(3), `config/${channel}.json`, '{}');
  file(id(4), 'withdrawing.json', JSON.stringify([channel]));
  const has = doorDealings({ lastLeaseAt: (h) => (h === id(1) ? 1 : undefined), capital, payer });
  for (const n of [1, 2, 3, 4]) assert.equal(await has(id(n)), true, `host ${n}`);
  assert.equal(await has(id(5)), false, 'nothing is known of it');
  file(id(6), 'config', 'a file in place of the folder');
  await assert.rejects(has(id(6)));
  assert.equal(await doorDealings({ lastLeaseAt: () => undefined, capital, payer: {} })(id(5)), true, 'a payer that cannot say');
});

test('a round forgets no host when it is not told what the door has with one', async (t) => {
  const reg = newRegistry();
  const id = idIn(reg, 'https://a.example', NOW - FORGET_AFTER_MS);
  const d = doorRounds(t, reg, { depositFor: () => 'over_cap', apiOf: () => assert.fail('no host is asked') });
  try {
    await d.settle();
    assert.ok(reg.get(id));
  } finally {
    d.stop();
  }
});

test('a round goes on past a host whose capital cannot be read, and past hosts it cannot forget', async (t) => {
  const reg = newRegistry();
  const odd = idIn(reg, 'https://odd.example', 1);
  const fine = idIn(reg, 'https://fine.example', 2);
  reg.unheard = () => { throw new Error('no unheard hosts today'); };
  const opens: string[] = [];
  const d = doorRounds(t, reg, {
    hasDealings: async () => false,
    locked: (id) => { if (id === odd) throw new Error('not a number'); return 0n; },
    apiOf: (o) => honestHost(new Map(), hostIdOf(o.id), opens),
  });
  try {
    await d.settle();
    assert.deepEqual(opens, [fine]);
    assert.ok(d.logs.some((l) => l.includes('not a number')));
  } finally {
    d.stop();
  }
});
