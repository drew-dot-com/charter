import express from 'express';
import { rawJson, requireDoor } from '../door-auth.js';
import type { Gate } from '../x402/seller.js';
import type { Lease } from '../types.js';
import { finish, leaseOf, openHandler, outputHandler, sleepHandler, statusHandler, tickHandler, undoTick, wakeHandler, webHandler, type HostDeps } from './server.js';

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
  // The gate settles the payment after the handler has answered, and replaces a 200 whose settlement
  // failed with a refusal. A tick the handler accepted is then taken back (undoTick) before the refusal
  // is sent to the door, so a follow-up status read, retry, or re-open never sees the unsettled tick or
  // races the container stop. The gate resolves once settlement is decided, also when the door has
  // stopped waiting (its send timed out and the socket is gone, so the refusal never finishes): the
  // answer's status is read then, not on 'finish'. A gate that throws (its facilitator could not be
  // reached) leaves the tick unsettled too.
  const paidTick: express.RequestHandler = async (req, res, next) => {
    const origEnd = res.end.bind(res);
    let heldEnd: unknown[] | undefined;
    (res as unknown as { end: (...a: unknown[]) => express.Response }).end = (...a: unknown[]) => {
      if (res.locals.tickBefore !== undefined && res.statusCode >= 400) {
        heldEnd ??= a;
        return res;
      }
      return (origEnd as (...args: unknown[]) => express.Response)(...a);
    };
    const undo = async (): Promise<void> => {
      const before = res.locals.tickBefore as Lease | undefined;
      if (before === undefined) return;
      res.locals.tickBefore = undefined;
      try {
        await undoTick(deps, before);
      } catch (e: unknown) {
        (deps.log ?? console.error)(`undo of tick on ${before.id} failed: ${String(e)}`);
      }
    };
    try {
      await deps.tickGate(req, res, next);
    } catch (e) {
      res.end = origEnd;
      await undo();
      if (heldEnd !== undefined) {
        (origEnd as (...args: unknown[]) => unknown)(...heldEnd);
        return;
      }
      throw e;
    }
    res.end = origEnd;
    if (res.statusCode >= 400) await undo();
    if (heldEnd !== undefined) (origEnd as (...args: unknown[]) => unknown)(...heldEnd);
  };
  app.post('/v1/leases/:id/ticks', ...door, known, paidTick, tickHandler(deps));
  app.post('/v1/leases/:id/web', ...door, known, webHandler(deps));
  app.post('/v1/leases/:id/sleep', ...door, known, sleepHandler(deps));
  app.post('/v1/leases/:id/wake', ...door, known, wakeHandler(deps));

  return finish(app);
}
