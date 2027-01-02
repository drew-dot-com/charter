import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { HostApi } from '../tenant/host-api.js';
import { continueLease } from '../tenant/run-lease.js';
import { listedRegistry, OFFER, testHost } from '../tenant/test-host.js';
import { tickDue } from '../fund/paymaster.js';
import { HomeStore } from '../host/homes.js';
import { windowTick, type LoopDeps } from '../host/loop.js';
import type { Runner } from '../host/runner.js';
import type { SleepRequest } from '../sleep.js';
import type { Lease, Offer } from '../types.js';
import { applyStatus, newTickState, runTick, shouldTick } from '../../web/ticker.js';
import { DoorLedger } from './ledger.js';
import { doorApp } from './server.js';
// @ts-expect-error the box's script has no types
import { renewLoop } from '../../jobs/home/x402-rent.mjs';

const HOUR = 3_600_000;
const MIN = 60_000;
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const HOMES: Offer = { ...OFFER, intervalSeconds: 3600, images: ['charter-home'], home: { diskGiB: 10, retentionDays: 7, slots: 2, sleep: { hoursPerPaidHour: 12, places: 2 } } };

/** What a host says once its home was put to sleep; what it does stays honest. */
type Lie = (told: Record<string, unknown>, now: number) => void;
const ASLEEP = { phase: 'asleep', hoursPerPaidHour: 12 };
const LIES: Record<string, Lie> = {
  'asleep, and out of time': (l, now) => { if (l.state) l.sleep = ASLEEP; l.paidThrough = now; },
  'asleep, out of time long ago': (l) => { if (l.state) l.sleep = ASLEEP; l.paidThrough = 1; },
  'awake, and out of time': (l, now) => { delete l.sleep; l.paidThrough = now; },
  'awake, no paid time': (l) => { delete l.sleep; delete l.paidThrough; },
};

/** A door in front of a real host app and its real loop. The operator lies from the first sleep on. */
async function rig(lie: Lie | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'floor-slept-'));
  const boxes = new Set<string>();
  const runner: Partial<Runner> = {
    create: async () => undefined, start: async (id) => void boxes.add(id), stop: async (id) => void boxes.delete(id), alive: async (id) => boxes.has(id),
    ensureHome: async (homeId) => ({ homeId, port: 22000, createdAt: 0, paidOnce: false }),
    writePaidThrough: async () => undefined, publishHome: async () => undefined, retireHome: async () => undefined, homeAccess: async () => null,
  };
  const host = await testHost({ offer: HOMES, maxHomes: 2, maxSleepers: 2, runner });
  const now = () => host.clock.t;
  const loop: LoopDeps = { store: host.store, runner: runner as Runner, homes: new HomeStore(), now, intervalMs: HOUR, maxHomes: 2, maxLeases: 2, waking: new Map() };
  let lying = false;
  const told = <T,>(x: T): T => {
    const copy = { ...(x as Record<string, unknown>) };
    if (lying) lie?.(copy, now());
    return copy as T;
  };
  const real = host.api;
  const api: HostApi = {
    ...real,
    open: (...a) => real.open(...a), output: (...a) => real.output(...a), outputPart: (...a) => real.outputPart(...a), spent: () => real.spent(),
    tick: async (...a) => told(await real.tick(...a)),
    status: async (...a) => told(await real.status(...a)),
    sleep: async (...a) => { const l = await real.sleep!(...a); lying = true; return told(l); },
    wake: async (...a) => told(await real.wake!(...a)),
  };
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const server = doorApp({ offers: async () => [HOMES], api: () => api, registry: listedRegistry(dir), ledger, x402: 'free-for-tests', now, webDir: join(dir, 'no-web'), dataDir: dir, sleep: true }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as any };
  };
  return {
    host, ledger, req,
    /** The host's word as the box's own file has it. */
    file: (id: string): number | undefined => told({ ...host.store.get(id)! }).paidThrough,
    pass: async () => { await windowTick(loop); await Promise.all([...loop.waking!.values()]); },
    close: () => { server.close(); host.close(); },
  };
}
type Rig = Awaited<ReturnType<typeof rig>>;
type Pay = (d: Rig, id: string, nap: (ms: number) => Promise<void>) => Promise<unknown>;

const MANY = 5000;
const boxRenew = (file: boolean): Pay => (d, id, nap) => renewLoop({ leaseId: id, maxIntervals: MANY }, {
  now: () => d.host.clock.t, sleep: nap, log: () => undefined, ...(file ? { paidThroughFile: () => d.file(id) } : {}),
  get: (path: string) => d.req('GET', path), pay: (path: string, json: unknown) => d.req('POST', path, json),
});
const PAYERS: Record<string, Pay> = {
  'charter-x402 renew, outside the home': boxRenew(false),
  'charter-x402 renew, in the home': boxRenew(true),
  'charter renew': (d, id, nap) => {
    const ok = (r: { status: number; body: any }) => (assert.equal(r.status, 200, JSON.stringify(r.body)), r.body);
    const api = { spent: () => 0n, status: async () => ok(await d.req('GET', `/v1/leases/${id}`)).lease as Lease, tick: async (_id: string, index: number) => ok(await d.req('POST', `/v1/leases/${id}/ticks`, { index })) } as unknown as HostApi;
    return continueLease(api, { id: 'o', intervalSeconds: 3600 }, id, { maxIntervals: MANY, now: () => d.host.clock.t, sleep: nap });
  },
  'the lease page': async (d, id, nap) => {
    const s = newTickState();
    s.intervalSeconds = 3600;
    const read = async () => applyStatus(s, (await d.req('GET', `/v1/leases/${id}`)).body.lease);
    for (;;) {
      await read();
      if (shouldTick(s, d.host.clock.t)) await runTick(s, { post: (index) => d.req('POST', `/v1/leases/${id}/ticks`, { index }), refresh: read, requestPoll: () => undefined, sleep: nap, now: () => d.host.clock.t, alive: () => true });
      assert.equal(s.halt, undefined);
      await nap(10 * MIN);
    }
  },
  // Its read times are those of src/allow/biller.ts: at the next due time, at least once an hour, a cycle a minute.
  'the allowance biller': async (d, id, nap) => {
    for (;;) {
      const { lease } = (await d.req('GET', `/v1/leases/${id}`)).body;
      if (tickDue(lease, 3600, d.host.clock.t)) {
        assert.equal((await d.req('POST', `/v1/leases/${id}/ticks`, { index: lease.paidIntervals })).status, 200);
        await nap(MIN);
      } else await nap(Math.max(MIN, Math.min(lease.paidThrough - HOUR / 2 - d.host.clock.t, HOUR)));
    }
  },
};

/** CHARTER_SLEPT_LONG=1 runs four days, a minute at a time, and every lie: over five minutes. Else two days and two lies. */
const LONG = process.env.CHARTER_SLEPT_LONG === '1';
const STEP = LONG ? MIN : 2 * MIN;
const DAYS = LONG ? 4 : 2;
const DAY = 24 * HOUR;
/** What the renter does: sleep requests and wakes, at these times from the start. The home has three paid hours. */
interface Plan { days: number; payFrom?: number; calls: Array<{ at: number; sleep: SleepRequest } | { at: number; wake: true }> }
const PLANS: Record<string, (t0: number) => Plan> = {
  'asleep all the time': () => ({ days: DAYS, calls: [{ at: 0, sleep: {} }] }),
  'asleep until the last day, then woken by hand': () => ({ days: DAYS, calls: [{ at: 0, sleep: {} }, { at: (DAYS - 1) * DAY, wake: true }] }),
  'awake an hour a day on a schedule': (t0) => ({ days: DAYS + 0.5, calls: [{ at: 0, sleep: { wakeAt: t0 + DAY, everyMinutes: 1440, awakeMinutes: 60 } }] }),
  'on that schedule, by a payer that starts in an awake hour': (t0) => ({ days: DAYS + 0.5, payFrom: DAY + HOUR / 2, calls: [{ at: 0, sleep: { wakeAt: t0 + DAY, everyMinutes: 1440, awakeMinutes: 60 } }] }),
};

const STOP = 'time is up';
async function paidIn(plan: (t0: number) => Plan, pay: Pay, lie: Lie | undefined): Promise<{ ticks: number; lapsed: boolean }> {
  const d = await rig(lie);
  try {
    const r = await d.req('POST', '/v1/rent', { home: { sshKeys: [KEY] } });
    const id = r.body.leaseId as string;
    for (const i of [1, 2]) assert.equal((await d.req('POST', `/v1/leases/${id}/ticks`, { index: i })).status, 200);
    const c = d.host.clock;
    const t0 = c.t;
    const { days, calls, payFrom = 0 } = plan(t0);
    const step = async () => {
      while (calls.length && c.t >= t0 + calls[0]!.at) {
        const call = calls.shift()!;
        const a = 'wake' in call ? await d.req('POST', `/v1/leases/${id}/wake`, {}) : await d.req('POST', `/v1/leases/${id}/sleep`, call.sleep);
        assert.equal(a.status, 200, JSON.stringify(a.body));
      }
      await d.pass();
      if (d.host.store.get(id)!.state !== 'running' || c.t >= t0 + days * DAY) throw new Error(STOP);
    };
    await step();
    while (c.t < t0 + payFrom) { c.t += STEP; await step(); }
    await assert.rejects(pay(d, id, async (ms) => {
      for (const until = c.t + Math.max(ms, 1); c.t < until; ) { c.t = Math.min(until, c.t + STEP); await step(); }
    }), { message: STOP });
    return { ticks: d.ledger.get(id)!.ticksPaidToHost, lapsed: d.host.store.get(id)!.state !== 'running' };
  } finally {
    d.close();
  }
}

const SHORT = ['asleep, and out of time', 'awake, no paid time'];
/** Ticks a lying host may be ahead by at any moment, whatever the home's sleep. */
const AHEAD = 1;
for (const [who, pay] of Object.entries(PAYERS)) {
  for (const [name, plan] of Object.entries(PLANS)) {
    test(`${who}, ${name}: a lying host is paid no more than an honest one`, async () => {
      const honest = await paidIn(plan, pay, undefined);
      assert.equal(honest.lapsed, false, 'the honest home stays up');
      const paid: Record<string, number> = {};
      for (const [say, lie] of Object.entries(LIES).filter(([say]) => LONG || SHORT.includes(say))) paid[say] = (await paidIn(plan, pay, lie)).ticks;
      if (process.env.SHOW) console.log(who, '|', name, '| honest', honest.ticks, JSON.stringify(paid));
      for (const [say, n] of Object.entries(paid)) assert.ok(n <= honest.ticks + AHEAD, `${say}: ${n} ticks, an honest host ${honest.ticks}`);
    });
  }
}
