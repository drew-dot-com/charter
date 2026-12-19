import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';
import { HostError, type HostApi } from '../tenant/host-api.js';
import { listedRegistry, OFFER, testHost } from '../tenant/test-host.js';
import type { Lease, Offer } from '../types.js';
import { AllowanceStore } from './allowances.js';
import { GrantStore } from './grants.js';
import { DoorLedger } from './ledger.js';
import { doorApp, type DoorDeps } from './server.js';
import { SLEEP_CALLS_PER_HOUR } from './sleep-routes.js';
import { fallAsleep, wokeUp } from '../sleep.js';
import { continueLease } from '../tenant/run-lease.js';
// @ts-expect-error the box's script has no types
import { renewLoop } from '../../jobs/home/x402-rent.mjs';

const HOUR = 3_600_000;
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const HOME = homeIdOf(normalizeSshKeys([KEY])!);
const HOMES: Offer = {
  ...OFFER, intervalSeconds: 3600, images: ['charter-home', 'charter-job-python'],
  home: { diskGiB: 10, retentionDays: 7, slots: 2, sleep: { hoursPerPaidHour: 12, places: 2 } },
};
const SPENDER = '0x' + 'a1'.repeat(20);

/** A door in front of a real host app over HTTP, both signed as in life, with the payment gates stubbed. */
async function rig(o: { on?: boolean; places?: number; api?: (real: HostApi) => HostApi; deps?: Partial<DoorDeps> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sleep-door-'));
  const host = await testHost({
    offer: HOMES, maxHomes: 2, maxSleepers: o.places ?? 2,
    runner: { ensureHome: async (homeId) => ({ homeId, port: 22000, createdAt: 0, paidOnce: false }), writePaidThrough: async () => undefined, publishHome: async () => undefined },
  });
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const settled: string[] = [];
  const grants = new GrantStore(join(dir, 'grants.jsonl'), () => host.clock.t);
  const allowances = new AllowanceStore(join(dir, 'allowances.jsonl'), () => host.clock.t);
  const api = o.api ? o.api(host.api) : host.api;
  const server = doorApp({
    offers: async () => [HOMES], api: () => api, registry: listedRegistry(dir), ledger, x402: 'free-for-tests', now: () => host.clock.t,
    webDir: join(dir, 'no-web'), dataDir: dir, grants, allowances, allowAddress: SPENDER, allowToken: 't',
    testHooks: { settle: (i) => void settled.push(i.leaseId) },
    ...(o.on === false ? {} : { sleep: true }), ...o.deps,
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const tick = async (id: string, index: number) => assert.equal((await req('POST', `/v1/leases/${id}/ticks`, { index })).status, 200);
  return {
    host, ledger, settled, grants, allowances, req, tick,
    /** A home rented through the door, with `hours` paid. */
    rent: async (hours: number): Promise<string> => {
      const r = await req('POST', '/v1/rent', { home: { sshKeys: [KEY] } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      for (let i = 1; i < hours; i++) await tick(r.body.leaseId, i);
      return r.body.leaseId as string;
    },
    close: () => { server.close(); host.close(); },
  };
}

test('sleep and wake through the door: the host\'s lease comes back, and neither call pays anything', async () => {
  const d = await rig();
  try {
    const id = await d.rent(3);
    const paid = [d.settled.length, d.host.sent.tick, d.ledger.get(id)!.ticksPaidToHost];
    const t = d.host.clock.t;
    const r = await d.req('POST', `/v1/leases/${id}/sleep`, { wakeAt: t + 12 * HOUR });
    assert.equal(r.status, 200);
    assert.equal(r.body.lease.paidThrough, t + 36 * HOUR);
    assert.equal(r.body.lease.sleep.wakeAt, t + 12 * HOUR);
    assert.deepEqual((await d.req('GET', `/v1/leases/${id}`)).body.lease, r.body.lease, 'the status read shows it at once');
    const w = await d.req('POST', `/v1/leases/${id}/wake`, {});
    assert.equal(w.status, 200);
    assert.equal(w.body.lease.sleep.wakeAt, t);
    assert.deepEqual([d.settled.length, d.host.sent.tick, d.ledger.get(id)!.ticksPaidToHost], paid);
    assert.equal(d.ledger.unpaidToday(t), 0n);
  } finally {
    d.close();
  }
});

test('one tick paid asleep is one host tick and one settled payment, and buys twelve hours', async () => {
  const d = await rig();
  try {
    const id = await d.rent(1);
    await d.req('POST', `/v1/leases/${id}/sleep`, {});
    const before = [d.settled.length, d.host.sent.tick];
    const r = await d.req('POST', `/v1/leases/${id}/ticks`, { index: 1 });
    assert.deepEqual(r.body, { paidIntervals: 2, paidThrough: d.host.clock.t + 24 * HOUR, duplicate: false });
    assert.deepEqual([d.settled.length, d.host.sent.tick], [before[0]! + 1, before[1]! + 1]);
  } finally {
    d.close();
  }
});

test('off by default: no routes, and no offer or document says sleep, even when the host has it', async () => {
  const d = await rig({ on: false });
  try {
    const id = await d.rent(1);
    assert.equal((await d.req('POST', `/v1/leases/${id}/sleep`, {})).status, 404);
    assert.equal((await d.req('POST', `/v1/leases/${id}/wake`, {})).status, 404);
    assert.equal('sleep' in (await d.req('GET', '/v1/offers')).body[0].home, false);
    assert.equal('sleep' in (await d.req('GET', `/v1/leases/${id}`)).body.offer.home, false);
    assert.equal('/v1/leases/{leaseId}/sleep' in (await d.req('GET', '/openapi.json')).body.paths, false);
  } finally {
    d.close();
  }
  const on = await rig();
  try {
    assert.deepEqual((await on.req('GET', '/v1/offers')).body[0].home.sleep, { hoursPerPaidHour: 12, places: 2 });
    const { paths } = (await on.req('GET', '/openapi.json')).body;
    assert.ok(paths['/v1/leases/{leaseId}/sleep'].post && paths['/v1/leases/{leaseId}/wake'].post);
  } finally {
    on.close();
  }
});

test('a host without sleep, old or switched off, is told apart from a lost lease', async () => {
  const off = await rig({ places: 0 });
  try {
    const id = await off.rent(1);
    assert.deepEqual(await off.req('POST', `/v1/leases/${id}/sleep`, {}), { status: 409, body: { error: 'sleep_not_supported' } });
  } finally {
    off.close();
  }
  const old = await rig({ api: (real) => ({ ...real, sleep: async () => { throw new HostError(404, 'not_found'); }, wake: async () => { throw new HostError(404, 'not_found'); } }) });
  try {
    const id = await old.rent(1);
    assert.equal((await old.req('POST', `/v1/leases/${id}/sleep`, {})).body.error, 'sleep_not_supported');
    assert.equal((await old.req('POST', `/v1/leases/${id}/wake`, {})).body.error, 'sleep_not_supported');
  } finally {
    old.close();
  }
});

test('what the door refuses: a bad body, an unknown lease, too few hours, a grant, and too many calls', async () => {
  const d = await rig();
  try {
    const id = await d.rent(1);
    const t = d.host.clock.t;
    const sleep = (body: unknown) => d.req('POST', `/v1/leases/${id}/sleep`, body);
    assert.equal((await sleep({ wakeAt: t })).status, 400, 'a wake time in the past');
    assert.equal((await sleep({ wakeAt: t + 2 * HOUR, allowShort: true })).status, 400, 'the caller cannot wave the check away');
    assert.equal((await d.req('POST', `/v1/leases/${'f'.repeat(32)}/sleep`, {})).status, 404);
    assert.deepEqual(await sleep({ wakeAt: t + 24 * HOUR }), { status: 409, body: { error: 'not_enough_paid', ticksNeeded: 2 } });

    const a = d.allowances.add({ sshKeys: normalizeSshKeys([KEY])!, image: 'charter-home', tickMicro: 5000n }, 'tok');
    d.allowances.update(a.allowanceId, { state: 'approved' });
    assert.equal((await sleep({ wakeAt: t + 24 * HOUR })).status, 200, 'an allowance tops it up');

    const g = d.grants.add({ name: 'x', image: 'charter-home', sshKeys: normalizeSshKeys([KEY])!, pitch: 'p' } as never, 'tok');
    assert.equal(g.homeId, HOME);
    d.grants.update(g.grantId, { state: 'approved_waiting' });
    assert.deepEqual(await sleep({}), { status: 409, body: { error: 'grant_home' } });
    for (let i = 0; i < SLEEP_CALLS_PER_HOUR; i++) await d.req('POST', `/v1/leases/${id}/wake`, {});
    assert.equal((await d.req('POST', `/v1/leases/${id}/wake`, {})).status, 429);
    d.host.clock.t += HOUR + 1;
    assert.equal((await d.req('POST', `/v1/leases/${id}/wake`, {})).status, 200);
  } finally {
    d.close();
  }
});

test('a host answer that is not this lease is refused, and an unreachable host is a 502', async () => {
  let answer: () => Promise<Lease> = async () => ({ id: 'b'.repeat(32), state: 'closed' }) as Lease;
  const d = await rig({ api: (real) => ({ ...real, sleep: () => answer() }) });
  try {
    const id = await d.rent(1);
    assert.deepEqual(await d.req('POST', `/v1/leases/${id}/sleep`, {}), { status: 502, body: { error: 'bad_host_answer' } });
    answer = async () => { throw new Error('connect 10.0.0.1'); };
    assert.deepEqual(await d.req('POST', `/v1/leases/${id}/sleep`, {}), { status: 502, body: { error: 'host_unreachable' } });
    answer = async () => { throw new HostError(409, '<b>odd</b>'); };
    assert.deepEqual(await d.req('POST', `/v1/leases/${id}/sleep`, {}), { status: 502, body: { error: 'bad_host_answer' } });
    assert.equal((await d.req('GET', `/v1/leases/${id}`)).body.lease.state, 'running');
  } finally {
    d.close();
  }
});

test('a sleep the host refuses leaves no mark on the lease; one whose answer is lost does', async () => {
  const d = await rig();
  try {
    const id = await d.rent(1);
    const r = await d.req('POST', `/v1/leases/${id}/sleep`, { wakeAt: d.host.clock.t + 300 * HOUR });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'not_enough_paid');
    assert.equal(d.ledger.get(id)!.slept, undefined);
    assert.equal((await d.req('POST', `/v1/leases/${id}/sleep`, {})).status, 200);
    // Refused later: it did sleep before, so the mark stays.
    assert.equal((await d.req('POST', `/v1/leases/${id}/sleep`, { wakeAt: d.host.clock.t + 300 * HOUR })).status, 409);
    assert.equal(d.ledger.get(id)!.slept, true);
  } finally {
    d.close();
  }
});

test('two sleep calls in flight together, both refused, leave no mark on the lease', async () => {
  const d = await rig({
    api: (real) => ({
      ...real,
      sleep: async () => {
        // Held open so both calls are in flight before either refusal lands.
        await new Promise((r) => setTimeout(r, 25));
        throw new HostError(409, 'not_enough_paid');
      },
    }),
  });
  try {
    const id = await d.rent(1);
    const [a, b] = await Promise.all([d.req('POST', `/v1/leases/${id}/sleep`, {}), d.req('POST', `/v1/leases/${id}/sleep`, {})]);
    assert.equal(a.status, 409);
    assert.equal(b.status, 409);
    assert.equal(d.ledger.get(id)!.slept, undefined, 'neither call slept, so the mark is taken back');
  } finally {
    d.close();
  }
});

test('a home whose lease slept and then ran out can be rented again, whatever paidThrough the door last saw', async () => {
  const d = await rig();
  try {
    const id = await d.rent(1);
    await d.req('POST', `/v1/leases/${id}/sleep`, {});
    await d.tick(id, 1);
    assert.equal(d.ledger.get(id)!.paidThrough, d.host.clock.t + 24 * HOUR);
    // It woke, used its two hours awake and closed, and nobody read it since.
    d.host.store.put({ ...d.host.store.get(id)!, state: 'closed', closedReason: 'missed_tick' });
    d.host.clock.t += 3 * HOUR;
    assert.equal((await d.req('POST', '/v1/rent', { home: { sshKeys: [KEY] } })).status, 200);
    // While it is alive the host is the one to say no, and nothing settles.
    const id2 = d.host.store.all().find((l) => l.state === 'running')!.id;
    await d.req('POST', `/v1/leases/${id2}/sleep`, {});
    const n = d.settled.length;
    const again = await d.req('POST', '/v1/rent', { home: { sshKeys: [KEY] } });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'home_in_use');
    assert.equal(d.settled.length, n);
    assert.equal(new DoorLedger(join((d.ledger as unknown as { file: string }).file)).get(id2)!.slept, true, 'kept across a restart');
  } finally {
    d.close();
  }
});

test('however often a sleeping lease is read, the read after its wake shows the awake time', async () => {
  const d = await rig();
  try {
    const id = await d.rent(3);
    const c = d.host.clock;
    await d.req('POST', `/v1/leases/${id}/sleep`, { wakeAt: c.t + 12 * HOUR });
    for (let m = 0; m < 200; m++) {
      c.t += 60_000;
      assert.equal((await d.req('GET', `/v1/leases/${id}`)).status, 200);
    }
    const reads = d.ledger.get(id)!.hostReads;
    assert.ok(reads < 5, `sleep must not use up the reads of the hours awake: ${reads}`);
    // It wakes a moment after a read: no cached sleep is served, not even for the usual 5 s.
    d.host.store.put(wokeUp(d.host.store.get(id)!, c.t));
    assert.equal((await d.req('GET', `/v1/leases/${id}`)).body.lease.paidThrough, d.host.store.get(id)!.paidThrough);
  } finally {
    d.close();
  }
});

/** Runs `pay loop` against a door whose home sleeps and wakes as scheduled, until `end`; says when it paid and whether the home lapsed. */
async function renewing(o: { hours: number; sleepAt: number; wakeAt: number; end: number }, run: (d: Awaited<ReturnType<typeof rig>>, id: string, sleep: (ms: number) => Promise<void>, paid: () => void) => Promise<unknown>) {
  const d = await rig();
  try {
    const id = await d.rent(o.hours);
    const c = d.host.clock;
    const st = d.host.store;
    const t0 = c.t;
    const stop = new Error('stop');
    const paidAt: number[] = [];
    let phase = 0;
    let lapsed = false;
    const step = () => {
      const l = st.get(id)!;
      if (phase === 0 && c.t >= t0 + o.sleepAt) { st.put(fallAsleep(l, c.t)); phase = 1; }
      if (phase === 1 && c.t >= t0 + o.wakeAt) { st.put(wokeUp(st.get(id)!, c.t)); phase = 2; }
      lapsed = c.t > st.get(id)!.paidThrough! + 10_000;
      if (lapsed || c.t > t0 + o.end) throw stop;
    };
    step();
    const sleep = async (ms: number) => {
      for (const until = c.t + ms; c.t < until; ) { c.t = Math.min(until, c.t + 60_000); step(); }
    };
    await run(d, id, sleep, () => void paidAt.push((c.t - t0) / HOUR)).catch((e: unknown) => { if (e !== stop) throw e; });
    return { paidAt, lapsed };
  } finally {
    d.close();
  }
}
const cliRenew = (d: Awaited<ReturnType<typeof rig>>, id: string, sleep: (ms: number) => Promise<void>, paid: () => void) =>
  continueLease(d.host.api, { id: 'o1', intervalSeconds: 3600 }, id, { maxIntervals: 100, now: () => d.host.clock.t, sleep, onEvent: (e) => { if (e.kind === 'ticked') paid(); } });

test('charter renew pays a sleeping home by its slow clock, and catches a wake', async () => {
  const slept = await renewing({ hours: 3, sleepAt: HOUR, wakeAt: 25 * HOUR, end: 26 * HOUR }, cliRenew);
  assert.equal(slept.lapsed, false);
  assert.ok(slept.paidAt.length <= 3, `a day asleep is about two ticks, not 24: ${slept.paidAt.join(' ')}`);
  const woke = await renewing({ hours: 2, sleepAt: 0, wakeAt: 6 * HOUR, end: 26 * HOUR }, cliRenew);
  assert.equal(woke.lapsed, false, `paid at ${woke.paidAt.join(' ')}`);
  assert.ok(woke.paidAt.length <= 21, 'and one tick an hour awake');
});

test('charter renew is never drawn past one tick an hour by a host that claims a sleeping lease is out of time', async () => {
  const r = await renewing({ hours: 2, sleepAt: 100 * HOUR, wakeAt: 101 * HOUR, end: 10 * HOUR }, (d, id, sleep, paid) => {
    const lying = { ...d.host.api, status: async (x: string) => { const l = await d.host.api.status(x); return { ...l, paidThrough: d.host.clock.t, sleep: { phase: 'asleep' as const, hoursPerPaidHour: 12 } }; } };
    return cliRenew({ ...d, host: { ...d.host, api: lying } }, id, sleep, paid);
  });
  assert.ok(r.paidAt.length <= 12, r.paidAt.join(' '));
});

test('charter-x402 renew, in the box and elsewhere, keeps a woken home paid', async () => {
  const boxRenew = (file: boolean) => (d: Awaited<ReturnType<typeof rig>>, id: string, sleep: (ms: number) => Promise<void>, paid: () => void) =>
    renewLoop({ leaseId: id }, {
      get: (p: string) => d.req('GET', p), pay: async (p: string, b: unknown) => { paid(); return d.req('POST', p, b); }, now: () => d.host.clock.t, log: () => undefined, sleep,
      ...(file ? { paidThroughFile: () => d.host.store.get(id)!.paidThrough } : {}),
    });
  const outside = await renewing({ hours: 2, sleepAt: 0, wakeAt: 6 * HOUR, end: 26 * HOUR }, boxRenew(false));
  assert.equal(outside.lapsed, false, outside.paidAt.join(' '));
  // Awake for five more minutes, with the door still showing the sleeping lease: the box's own file is right.
  let t = 1_000_000;
  let paid = 0;
  await renewLoop({ leaseId: 'a'.repeat(32), once: true }, {
    get: async () => ({ status: 200, body: { lease: { state: 'running', paidIntervals: 1, paidThrough: t + 60 * 60_000, sleep: { phase: 'waking', hoursPerPaidHour: 12 } }, offer: { intervalSeconds: 3600 } } }),
    pay: async () => (paid++, { status: 200, body: { paidThrough: t + HOUR } }), now: () => t, log: () => undefined,
    sleep: async (ms: number) => { t += ms; if (t > 1_000_000 + 5 * 60_000) throw new Error('lapsed'); },
    paidThroughFile: () => 1_000_000 + 5 * 60_000,
  });
  assert.equal(paid, 1);
});
