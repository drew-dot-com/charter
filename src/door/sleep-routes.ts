import type express from 'express';
import { HostError, type HostApi } from '../tenant/host-api.js';
import { parseSleep } from '../sleep.js';
import type { Lease } from '../types.js';
import { slidingLimit } from './limit.js';
import { calling, fellAsleep, stopCounting, surelyAsleep, wakeIsDue, type SleepRecord } from './sleep-record.js';

/** Sleep and wake calls one lease may make in an hour, together: each wake makes a box on the host. */
export const SLEEP_CALLS_PER_HOUR = 12;
const HOUR_MS = 3_600_000;
/** What a host may refuse a sleep or wake with, passed on as it is. */
const REFUSALS = new Set(['not_a_home', 'not_running', 'waking', 'sleep_full', 'not_enough_paid']);

const isLeaseOf = (id: string, lease: unknown): boolean =>
  typeof lease === 'object' && lease !== null && (lease as Lease).id === id && typeof (lease as Lease).state === 'string';

export interface SleepRoutesDeps {
  now: () => number;
  /** The ledger's lease id, or undefined with the 404 already written. */
  known: (req: express.Request, res: express.Response) => string | undefined;
  /** The host's API for the offer this lease opened on. */
  api: (leaseId: string) => HostApi;
  /** Who pays the lease besides its renter. */
  paidBy: (leaseId: string) => 'grant' | 'allowance' | undefined;
  /** Told the lease as the host answered it, so the next status read shows it. */
  seen: (leaseId: string, lease: Lease) => void;
  /** The lease as payers are shown it: never an earlier paid time than was paid for. */
  shown: (leaseId: string, lease: Lease) => Lease;
  /** Marks a lease as one whose paid time may have been rescaled. True when it was not marked before. */
  slept: (leaseId: string) => boolean;
  /** Takes that mark back: the host refused, so nothing was rescaled. */
  notSlept: (leaseId: string) => void;
  /** Whether this lease's host lets one paid hour last as long asleep as the door counts (SLEEP_HOURS_PER_PAID_HOUR). */
  rateKnown: (leaseId: string) => boolean;
  /** The door's record of when the home was surely asleep, read and written. */
  record: (leaseId: string) => SleepRecord | undefined;
  setRecord: (leaseId: string, r: SleepRecord | undefined) => void;
}

/**
 * `POST /v1/leases/:id/sleep` and `/wake` (CHARTER_DOOR_SLEEP): the door passes the call to the lease's host and
 * answers with its lease. Free, and nothing is paid to anyone: the host only rescales time already paid for
 * (src/sleep.ts). The caller is whoever holds the lease id, as for the listing routes.
 */
export function mountSleep(app: express.Express, d: SleepRoutesDeps): void {
  const allow = slidingLimit(d.now, SLEEP_CALLS_PER_HOUR, HOUR_MS);
  /** The newest call of a lease: an older one's answer changes no mark or record after it. */
  const newest = new Map<string, symbol>();
  const refused = (e: unknown): boolean => e instanceof HostError && (e.status === 404 || (e.status === 409 && (e.error === 'sleep_off' || REFUSALS.has(e.error))));

  /**
   * Sends one call and keeps the sleep record true whatever becomes of it: it counts no sleep while the call is out, or
   * after an answer that was lost, is put back when the host refuses, and is `done`'s once the host has said yes.
   */
  const recorded = async (id: string, send: () => Promise<Lease>, done: (before: SleepRecord | undefined, sent: number, lease: Lease) => SleepRecord | undefined, undo: () => void = () => undefined): Promise<Lease> => {
    const before = d.record(id);
    const sent = d.now();
    const call = Symbol(id);
    newest.set(id, call);
    d.setRecord(id, calling(before, sent));
    try {
      const lease = await send();
      if (newest.get(id) === call && isLeaseOf(id, lease)) d.setRecord(id, done(before, sent, lease));
      return lease;
    } catch (e) {
      if (newest.get(id) === call && refused(e)) {
        d.setRecord(id, before);
        undo();
      }
      throw e;
    } finally {
      if (newest.get(id) === call) newest.delete(id);
    }
  };

  /** One sleep or wake call of a lease at a time: a second call reading the first's `calling` record as its
   * `before` would put that back on a refusal, and the first, no longer newest, could not put its own back. */
  const queues = new Map<string, Promise<void>>();
  const handle = (call: (api: HostApi, id: string, req: express.Request, res: express.Response) => Promise<Lease> | undefined): express.RequestHandler => async (req, res) => {
    const id = d.known(req, res);
    if (!id) return;
    if (!allow(id)) return void res.status(429).json({ error: 'rate_limited' });
    const run = async (): Promise<void> => {
    try {
      const asked = call(d.api(id), id, req, res);
      if (!asked) return;
      const lease = await asked;
      if (!isLeaseOf(id, lease)) return void res.status(502).json({ error: 'bad_host_answer' });
      d.seen(id, lease);
      res.json({ lease: d.shown(id, lease) });
    } catch (e) {
      if (!(e instanceof HostError)) return void res.status(502).json({ error: 'host_unreachable' });
      // A host from before sleep has no such route; one with it off says so. The lease is fine on both.
      if (e.status === 404 || e.error === 'sleep_off') return void res.status(409).json({ error: 'sleep_not_supported' });
      if (e.status !== 409 || !REFUSALS.has(e.error)) return void res.status(502).json({ error: 'bad_host_answer' });
      const n = (e.body as { ticksNeeded?: unknown } | null | undefined)?.ticksNeeded;
      res.status(409).json({ error: e.error, ...(Number.isSafeInteger(n) ? { ticksNeeded: n } : {}) });
    }
    };
    const queued = (queues.get(id) ?? Promise.resolve()).then(run, run);
    queues.set(id, queued);
    try {
      await queued;
    } finally {
      if (queues.get(id) === queued) queues.delete(id);
    }
  };

  app.post('/v1/leases/:id/sleep', handle((api, id, req, res) => {
    const ask = parseSleep(req.body, d.now());
    if (!ask) return void res.status(400).json({ error: 'bad_request' });
    const by = d.paidBy(id);
    // A grant is a number of paid hours: asleep they could last a year and hold a grant place all that time.
    if (by === 'grant') return void res.status(409).json({ error: 'grant_home' });
    if (!api.sleep || !d.rateKnown(id)) return void res.status(409).json({ error: 'sleep_not_supported' });
    // Marked before the host is asked: an answer that is lost may still have put the home to sleep.
    const first = d.slept(id);
    return recorded(
      id,
      () => api.sleep!(id, { ...ask, ...(by === 'allowance' ? { allowShort: true } : {}) }),
      // A home that slept before the door kept records may have a schedule that only the host knows.
      (before, sent, lease) => fellAsleep(before ?? (first ? undefined : { slept: 0, unsure: sent }), sent, d.now(), ask, lease.sleep),
      () => { if (first) d.notSlept(id); },
    ).then((lease) => {
      // Nothing is counted for such a home, so its hours may be paid as awake: the renter hears that it wakes, and asks again.
      if (ask.wakeAt !== undefined || !isLeaseOf(id, lease) || !wakeIsDue(lease.sleep, d.now()) || surelyAsleep(d.record(id), d.now())) return lease;
      d.seen(id, lease);
      throw new HostError(409, 'waking');
    });
  }));

  app.post('/v1/leases/:id/wake', handle((api, id, _req, res) => {
    if (!api.wake) return void res.status(409).json({ error: 'sleep_not_supported' });
    return recorded(id, () => api.wake!(id), (before, sent) => stopCounting(before, sent));
  }));
}
