import type express from 'express';
import { HostError, type HostApi } from '../tenant/host-api.js';
import { parseSleep } from '../sleep.js';
import type { Lease } from '../types.js';
import { slidingLimit } from './limit.js';

/** Sleep and wake calls one lease may make in an hour, together: each wake makes a box on the host. */
export const SLEEP_CALLS_PER_HOUR = 12;
const HOUR_MS = 3_600_000;
/** What a host may refuse a sleep or wake with, passed on as it is. */
const REFUSALS = new Set(['not_a_home', 'not_running', 'waking', 'sleep_full', 'not_enough_paid']);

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
  /** Marks a lease as one whose paid time may have been rescaled. True when it was not marked before. */
  slept: (leaseId: string) => boolean;
  /** Takes that mark back: the host refused, so nothing was rescaled. */
  notSlept: (leaseId: string) => void;
}

/**
 * `POST /v1/leases/:id/sleep` and `/wake` (CHARTER_DOOR_SLEEP): the door passes the call to the lease's host and
 * answers with its lease. Free, and nothing is paid to anyone: the host only rescales time already paid for
 * (src/sleep.ts). The caller is whoever holds the lease id, as for the listing routes.
 */
export function mountSleep(app: express.Express, d: SleepRoutesDeps): void {
  const allow = slidingLimit(d.now, SLEEP_CALLS_PER_HOUR, HOUR_MS);
  /**
   * Sleep calls of one lease that are in flight together. The mark is taken back only when the last of them
   * is refused for good and none of them may have put the home to sleep: with two calls in flight, each
   * refusal alone would leave the mark behind (the first call is no longer the newest, and the second did
   * not make the mark), so a lease that never slept would stay marked as one that may have.
   */
  const batches = new Map<string, { calls: number; madeMark: boolean; keepMark: boolean }>();

  const handle = (call: (api: HostApi, id: string, req: express.Request, res: express.Response) => Promise<Lease> | undefined): express.RequestHandler => async (req, res) => {
    const id = d.known(req, res);
    if (!id) return;
    if (!allow(id)) return void res.status(429).json({ error: 'rate_limited' });
    try {
      const asked = call(d.api(id), id, req, res);
      if (!asked) return;
      const lease = await asked;
      if (typeof lease !== 'object' || lease === null || lease.id !== id || typeof lease.state !== 'string') return void res.status(502).json({ error: 'bad_host_answer' });
      d.seen(id, lease);
      res.json({ lease });
    } catch (e) {
      if (!(e instanceof HostError)) return void res.status(502).json({ error: 'host_unreachable' });
      // A host from before sleep has no such route; one with it off says so. The lease is fine on both.
      if (e.status === 404 || e.error === 'sleep_off') return void res.status(409).json({ error: 'sleep_not_supported' });
      if (e.status !== 409 || !REFUSALS.has(e.error)) return void res.status(502).json({ error: 'bad_host_answer' });
      const n = (e.body as { ticksNeeded?: unknown } | null | undefined)?.ticksNeeded;
      res.status(409).json({ error: e.error, ...(Number.isSafeInteger(n) ? { ticksNeeded: n } : {}) });
    }
  };

  app.post('/v1/leases/:id/sleep', handle((api, id, req, res) => {
    const ask = parseSleep(req.body, d.now());
    if (!ask) return void res.status(400).json({ error: 'bad_request' });
    const by = d.paidBy(id);
    // A grant is a number of paid hours: asleep they could last a year and hold a grant place all that time.
    if (by === 'grant') return void res.status(409).json({ error: 'grant_home' });
    if (!api.sleep) return void res.status(409).json({ error: 'sleep_not_supported' });
    // Marked before the host is asked: an answer that is lost may still have put the home to sleep.
    let batch = batches.get(id);
    if (!batch) {
      batch = { calls: 0, madeMark: d.slept(id), keepMark: false };
      batches.set(id, batch);
    }
    batch.calls += 1;
    const mine = batch;
    return api
      .sleep(id, { ...ask, ...(by === 'allowance' ? { allowShort: true } : {}) })
      .then((lease) => {
        mine.keepMark = true;
        return lease;
      })
      .catch((e: unknown) => {
        // Only a refusal for good says nothing was rescaled; any other failure may have put it to sleep.
        const refused = e instanceof HostError && (e.status === 404 || (e.status === 409 && (e.error === 'sleep_off' || REFUSALS.has(e.error))));
        if (!refused) mine.keepMark = true;
        throw e;
      })
      .finally(() => {
        mine.calls -= 1;
        if (mine.calls === 0) {
          batches.delete(id);
          if (mine.madeMark && !mine.keepMark) d.notSlept(id);
        }
      });
  }));

  app.post('/v1/leases/:id/wake', handle((api, id, _req, res) => {
    if (!api.wake) return void res.status(409).json({ error: 'sleep_not_supported' });
    return api.wake(id);
  }));
}
