import express from 'express';
import { rawJson, requireDoor } from '../door-auth.js';
import type { Gate } from '../x402/seller.js';
import type { Lease } from '../types.js';
import { finish, leaseOf, openHandler, outputHandler, statusHandler, tickHandler, undoTick, webHandler, type HostDeps } from './server.js';

export interface HostHttpDeps extends HostDeps {
  /** The door's address: the only caller a host answers on its lease routes. */
  door: () => `0x${string}` | undefined;
  /** This host's own URL origin, as the door signs it. */
  origin: () => string;
  /** The paid tick's x402 gate (hostTickGate, or a stub in tests). */
  tickGate: Gate;
  /** What `GET /v1/offer` answers. */
  offerJson: () => unknown;
}

/**
 * The host over HTTPS. The offer and health are free and open; every lease route needs the door's signature,
 * and a tick is paid through `tickGate`. The lease handlers are those of server.ts.
 */
export function hostHttpApp(deps: HostHttpDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // rawJson is the only body parser: the door signature covers the raw body, which it records.
  const door = [rawJson, requireDoor(deps.door, deps.origin, deps.now)];

  app.get('/v1/offer', (_req, res) => void res.json(deps.offerJson()));
  app.get('/v1/health', (_req, res) => void res.json({ ok: true }));

  app.post('/v1/leases', ...door, openHandler(deps));
  app.get('/v1/leases/:id', ...door, statusHandler(deps));
  app.get('/v1/leases/:id/output/:part', ...door, outputHandler(deps));
  // An unknown lease is refused before the gate, so it never asks for payment.
  const known: express.RequestHandler = (req, res, next) => {
    if (!leaseOf(deps, req)) return void res.status(404).json({ error: 'not_found' });
    next();
  };
  // Ticks of one lease run one at a time, settlement included. The handler counts a tick before the
  // gate settles it, and a failed settlement takes it back (undoTick), so until that is decided the
  // lease's paidIntervals names an interval nobody has bought yet: a retry of that index answered
  // from it would be told the interval is paid, then watch the host take it back. Serialised, the
  // retry is judged on settled state alone.
  const tickChains = new Map<string, Promise<void>>();
  const tick: express.RequestHandler = async (req, res, next) => {
    const id = String(req.params.id ?? '');
    const prev = tickChains.get(id) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chain = prev.then(() => mine);
    tickChains.set(id, chain);
    void chain.then(() => {
      if (tickChains.get(id) === chain) tickChains.delete(id);
    });
    await prev;
    try {
      // A tick the lease already counted is answered before the gate: the gate settles a 200, so a
      // duplicate sent through it charges the door a second time for the same interval. The door can
      // send one when it restarts after this host counted a tick but before its own ledger recorded
      // it, and the renter then retries that index. Only a running lease answers duplicate
      // (tickHandler answers a done or closed one 409, which the gate never settles). A retry whose
      // original tick was taken back above is no duplicate any more: it falls through to the gate
      // and pays for the interval itself, once.
      const lease = leaseOf(deps, req)!;
      const { index } = (req.body ?? {}) as { index?: unknown };
      if (lease.state === 'running' && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < lease.paidIntervals) {
        return void res.json({ paidIntervals: lease.paidIntervals, paidThrough: lease.paidThrough, duplicate: true });
      }
      // The gate settles the payment after the handler has answered, and replaces a 200 whose
      // settlement failed with a refusal. A tick the handler accepted is then taken back (undoTick),
      // awaited here so the next tick of this lease sees the lease as settled or taken back, never
      // between. The gate resolves once settlement is decided, also when the door has stopped
      // waiting (its send timed out and the socket is gone, so the refusal never finishes): the
      // answer's status is read then, not on 'finish'. A gate that throws (its facilitator could
      // not be reached) leaves the tick unsettled too.
      const undo = async () => {
        const before = res.locals.tickBefore as Lease | undefined;
        if (before === undefined) return;
        await undoTick(deps, before).catch((e: unknown) => (deps.log ?? console.error)(`undo of tick on ${before.id} failed: ${String(e)}`));
      };
      try {
        await deps.tickGate(req, res, next);
      } catch (e) {
        await undo();
        throw e;
      }
      if (res.statusCode >= 400) await undo();
    } finally {
      release();
    }
  };
  app.post('/v1/leases/:id/ticks', ...door, known, tick, tickHandler(deps));
  app.post('/v1/leases/:id/web', ...door, known, webHandler(deps));

  return finish(app);
}
