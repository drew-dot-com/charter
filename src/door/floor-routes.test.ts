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
import type { Lease, Offer } from '../types.js';
import { applyStatus, newTickState, runTick, shouldTick } from '../../web/ticker.js';
import type { FloorCore } from './core-shadow.js';
import type { FloorAnswer, FloorQuestion } from './floor-rule.js';
import { DoorLedger } from './ledger.js';
import { doorApp, type DoorDeps } from './server.js';
// @ts-expect-error the box's script has no types
import { renewLoop } from '../../jobs/home/x402-rent.mjs';

const HOUR = 3_600_000;
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const HOMES: Offer = { ...OFFER, intervalSeconds: 3600, images: ['charter-home'], home: { diskGiB: 10, retentionDays: 7, slots: 2, sleep: { hoursPerPaidHour: 12, places: 2 } } };

/** What a host does to the lease or tick answer it hands the door. */
type Lie = (told: Record<string, unknown>, now: number) => void;
const LIES: Record<string, Lie> = {
  'the paid time ends now': (l, now) => void (l.paidThrough = now),
  'the paid time ended long ago': (l) => void (l.paidThrough = 1),
  'no paid time': (l) => void delete l.paidThrough,
  'a paid time that is no number': (l) => void (l.paidThrough = 'soon'),
  'still waiting for its first tick': (l) => { if (l.state) l.state = 'awaiting_first_tick'; delete l.paidThrough; },
  'asleep, and out of time': (l) => { if (l.state) l.sleep = { phase: 'asleep', hoursPerPaidHour: 12 }; l.paidThrough = 1; },
};

/** A door in front of a real host app whose operator lies: `lie` changes what the host says, never what it does. */
async function rig(lie: Lie | undefined, deps: Partial<DoorDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'floor-door-'));
  const host = await testHost({
    offer: HOMES, maxHomes: 2, maxSleepers: 2,
    runner: { ensureHome: async (homeId) => ({ homeId, port: 22000, createdAt: 0, paidOnce: false }), writePaidThrough: async () => undefined, publishHome: async () => undefined },
  });
  const now = () => host.clock.t;
  const told = <T,>(x: T): T => {
    const copy = { ...(x as Record<string, unknown>) };
    lie?.(copy, now());
    return copy as T;
  };
  const real = host.api;
  const api: HostApi = {
    ...real,
    open: (...a) => real.open(...a), output: (...a) => real.output(...a), outputPart: (...a) => real.outputPart(...a), spent: () => real.spent(),
    tick: async (...a) => told(await real.tick(...a)),
    status: async (...a) => told(await real.status(...a)),
    sleep: async (...a) => told(await real.sleep!(...a)),
    wake: async (...a) => told(await real.wake!(...a)),
  };
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const server = doorApp({ offers: async () => [HOMES], api: () => api, registry: listedRegistry(dir), ledger, x402: 'free-for-tests', now, webDir: join(dir, 'no-web'), dataDir: dir, sleep: true, ...deps }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as any };
  };
  return {
    host, ledger, req,
    rent: async (): Promise<{ id: string; body: any }> => {
      const r = await req('POST', '/v1/rent', { home: { sshKeys: [KEY] } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return { id: r.body.leaseId, body: r.body };
    },
    close: () => { server.close(); host.close(); },
  };
}

for (const [name, lie] of Object.entries(LIES)) {
  test(`a host that says "${name}": the rent, the read and the tick name the time that was paid for`, async () => {
    const d = await rig(lie);
    try {
      const { id, body } = await d.rent();
      const opened = d.ledger.get(id)!.createdAt;
      assert.equal(body.paidThrough, opened + HOUR);
      const read = await d.req('GET', `/v1/leases/${id}`);
      assert.deepEqual([read.body.lease.state, read.body.lease.paidThrough, read.body.lease.sleep, read.body.paidAtLeast], ['running', opened + HOUR, undefined, opened + HOUR]);
      const tick = await d.req('POST', `/v1/leases/${id}/ticks`, { index: 1 });
      assert.equal(tick.body.paidThrough, opened + 2 * HOUR);
      assert.equal((await d.req('GET', `/v1/leases/${id}`)).body.lease.paidThrough, opened + 2 * HOUR);
      assert.equal(d.ledger.get(id)!.paidThrough, opened + 2 * HOUR, 'the door\'s own record is no earlier either');
      assert.equal(tickDue(read.body.lease, 3600, d.host.clock.t), false, 'the grant fund and the allowance biller see no tick due');
    } finally {
      d.close();
    }
  });
}

test('sleep and wake answer with no earlier time either', async () => {
  const d = await rig(LIES['the paid time ended long ago']!);
  try {
    const { id } = await d.rent();
    const floor = d.ledger.get(id)!.createdAt + HOUR;
    const now = d.host.clock.t;
    assert.equal((await d.req('POST', `/v1/leases/${id}/sleep`, {})).body.lease.paidThrough, now + 12 * (floor - now), 'what is left lasts twelve times as long');
    const woken = (await d.req('POST', `/v1/leases/${id}/wake`, {})).body.lease;
    assert.notEqual(woken.sleep.phase, 'awake');
    assert.equal(woken.paidThrough, now + 12 * (floor - now), 'the sleep rate holds until its box is up');
  } finally {
    d.close();
  }
});

const STOP = 'time is up';
/** Runs each payer's own loop through the door for five hours of the clock; the ticks the door paid the host in all. */
const PAYERS: Record<string, (d: Awaited<ReturnType<typeof rig>>, id: string, nap: (ms: number) => Promise<void>) => Promise<unknown>> = {
  'charter-x402 renew': (d, id, nap) => renewLoop({ leaseId: id, maxIntervals: 40 }, {
    now: () => d.host.clock.t, sleep: nap, log: () => undefined,
    get: (path: string) => d.req('GET', path),
    pay: (path: string, json: unknown) => d.req('POST', path, json),
  }),
  'charter renew': (d, id, nap) => {
    const ok = (r: { status: number; body: any }) => (assert.equal(r.status, 200, JSON.stringify(r.body)), r.body);
    const api = { spent: () => 0n, status: async () => ok(await d.req('GET', `/v1/leases/${id}`)).lease as Lease, tick: async (_id: string, index: number) => ok(await d.req('POST', `/v1/leases/${id}/ticks`, { index })) } as unknown as HostApi;
    return continueLease(api, { id: 'o', intervalSeconds: 3600 } as never, id, { maxIntervals: 40, now: () => d.host.clock.t, sleep: nap });
  },
  'the lease page': async (d, id, nap) => {
    const s = newTickState();
    s.intervalSeconds = 3600;
    const read = async () => applyStatus(s, (await d.req('GET', `/v1/leases/${id}`)).body.lease);
    for (;;) {
      await read();
      if (shouldTick(s, d.host.clock.t)) await runTick(s, { post: (index) => d.req('POST', `/v1/leases/${id}/ticks`, { index }), refresh: read, requestPoll: () => undefined, sleep: nap, now: () => d.host.clock.t, alive: () => true });
      assert.equal(s.halt, undefined);
      await nap(60_000);
    }
  },
};
for (const [who, pay] of Object.entries(PAYERS)) {
  test(`${who}: a lying host is paid no more in five hours than an honest one`, async () => {
    const paid: Record<string, number> = {};
    for (const [name, lie] of [['honest', undefined], ...Object.entries(LIES)] as Array<[string, Lie | undefined]>) {
      const d = await rig(lie);
      try {
        const { id } = await d.rent();
        const until = d.host.clock.t + 5 * HOUR;
        await assert.rejects(pay(d, id, async (ms) => {
          d.host.clock.t += Math.max(ms, 1);
          if (d.host.clock.t >= until) throw new Error(STOP);
        }), { message: STOP }, name);
        paid[name] = d.ledger.get(id)!.ticksPaidToHost;
      } finally {
        d.close();
      }
    }
    assert.equal(paid.honest, 6, 'the first hour and one for each of the five');
    assert.deepEqual(paid, Object.fromEntries(Object.keys(paid).map((k) => [k, 6])));
  });
}

/** Kind 13 as the door asks it, answering `yes`. */
const floors = (yes: boolean, inCharge = true) => {
  const asked: Array<[FloorQuestion, FloorAnswer]> = [];
  const core: FloorCore = { inCharge, ask: (_l, q, ours) => void asked.push([q, ours]), decide: async (_l, q, ours) => (asked.push([q, ours]), yes) };
  return { core, asked };
};

test('kind 13 in charge: no lease is shown without its yes, and a paid tick is answered all the same', async () => {
  const no = floors(false);
  const d = await rig(LIES['the paid time ended long ago']!, { floors: no.core });
  try {
    const { id, body } = await d.rent();
    const opened = d.ledger.get(id)!.createdAt;
    assert.equal(body.paidThrough, opened + HOUR, 'the money has moved: the answer stands, with the door\'s own time');
    const read = await d.req('GET', `/v1/leases/${id}`);
    assert.deepEqual([read.status, read.body], [503, { error: 'retry_later' }]);
    assert.ok(no.asked.every(([q, ours]) => q.said === 1n && 'show' in ours && ours.show === BigInt(opened + HOUR)));
  } finally {
    d.close();
  }
});

test('kind 13 in charge: a yes is asked for once, not at every read of the same time', async () => {
  const yes = floors(true);
  const d = await rig(undefined, { floors: yes.core });
  try {
    const { id } = await d.rent();
    const before = yes.asked.length;
    for (let i = 0; i < 3; i++) assert.equal((await d.req('GET', `/v1/leases/${id}`)).status, 200);
    assert.ok(yes.asked.length - before <= 1, `${yes.asked.length - before} asked`);
    await d.req('POST', `/v1/leases/${id}/ticks`, { index: 1 });
    assert.equal((await d.req('GET', `/v1/leases/${id}`)).status, 200);
    assert.equal(yes.asked.at(-1)![0].ticks, 2n);
  } finally {
    d.close();
  }
});

test('kind 13 in shadow: asked, and nothing waits for it', async () => {
  const shadow = floors(false, false);
  const d = await rig(undefined, { floors: shadow.core });
  try {
    const { id } = await d.rent();
    assert.equal((await d.req('GET', `/v1/leases/${id}`)).status, 200);
    assert.ok(shadow.asked.length > 0);
  } finally {
    d.close();
  }
});
