// The door's probe: a paid python job that hashes a nonce the door picked.
import { createHash, randomBytes } from 'node:crypto';
import { pythonJob } from '../jobs.js';
import { HostError, type HostApi } from '../tenant/host-api.js';
import type { Micro, Offer } from '../types.js';
import type { CapitalBook } from './capital.js';
import { LARGE_MAX_TICK } from './config.js';
import { CapitalCapError, DepositPendingError, NotCheckedError, type DepositFor } from './host-http.js';
import type { HostRecord, HostRegistry } from './hosts.js';
import type { DoorPayer } from './pay/payer.js';

/** Gap between status reads while a probe job runs. */
export const PROBE_POLL_MS = 2000;
/** The longest a probe waits for its job, whatever the host's interval: the script runs in well under a second. */
export const PROBE_MAX_WAIT_MS = 300_000;
/** How often startProbes looks for due probes. */
export const PROBE_ROUND_MS = 10 * 60_000;
/** How long a full host is asked for no lease after it answered `busy`: a host keeps a record of each lease it refuses. */
export const PROBE_BUSY_MS = 60 * 60_000;
/** How many hosts not heard from a round asks for their offer, one after another. */
export const FORGET_ASKS = 5;
/** The most a probe pays for its one tick (micro-USDC), unless the door sets CHARTER_PROBE_MAX_TICK. */
export const DEFAULT_PROBE_MAX_TICK: Micro = 10_000n;

/** The probe job's script. `nonce` is lowercase hex, so it is safe inside a Python bytes literal. */
export function PROBE_SCRIPT(nonce: string): string {
  if (!/^[0-9a-f]{16,128}$/.test(nonce)) throw new Error('a probe nonce is 16 to 128 lowercase hex digits');
  return `import hashlib\nprint(hashlib.sha256(b"${nonce}").hexdigest())`;
}

export interface ProbeResult {
  passed: boolean;
  /** price_too_high, wrong_output, timeout, host_error (a non-2xx answer), unreachable, or the lease's close reason. */
  reason?: string;
}

/**
 * Refuses an offer whose tick costs more than `probeMaxTick` (price_too_high) before opening anything. Else
 * opens the probe job on the host, pays tick 0, reads the lease every PROBE_POLL_MS until it is done or one
 * interval (at most PROBE_MAX_WAIT_MS) has passed, then reads the first output part: it passes when that
 * carries sha256(nonce) in hex. A refusal from the door's own capital limits (CapitalCapError,
 * DepositPendingError), or a voucher it could not check (NotCheckedError), is thrown, not failed: the host did nothing wrong.
 * `onFull` is called when the open itself is answered closed `busy` (the host is full, and nothing was paid). Once the
 * open is accepted, no answer of the host is "full", whatever close reason it gives.
 */
export async function probeHost(
  api: HostApi,
  offer: Offer,
  o: { nonce: string; probeMaxTick: Micro; now: () => number; sleep: (ms: number) => Promise<void>; onFull?: () => void },
): Promise<ProbeResult> {
  const job = pythonJob(PROBE_SCRIPT(o.nonce));
  const want = createHash('sha256').update(o.nonce).digest('hex');
  const fail = (reason: string): ProbeResult => ({ passed: false, reason });
  if (offer.tickPrice > o.probeMaxTick) return fail('price_too_high');
  try {
    const opened = await api.open(job);
    if (opened.state === 'closed') {
      if (opened.closedReason === 'busy') o.onFull?.();
      return fail(opened.closedReason ?? 'boot_failed');
    }
    // The door's own cost, which no ledger has.
    await api.tick(opened.leaseId, 0).finally(() => api.booked?.(opened.leaseId, 0));
    const until = o.now() + Math.min(offer.intervalSeconds * 1000, PROBE_MAX_WAIT_MS);
    for (;;) {
      const lease = await api.status(opened.leaseId);
      if (lease.state === 'done') {
        if (!lease.outputParts) return fail('wrong_output');
        // The digest is the script's only output, well inside the first part.
        const p = await api.outputPart(opened.leaseId, 0);
        return Buffer.from(p.data, 'base64').toString('utf8').includes(want) ? { passed: true } : fail('wrong_output');
      }
      if (lease.state === 'closed') return fail(lease.closedReason ?? 'closed');
      if (o.now() >= until) return fail('timeout');
      await o.sleep(PROBE_POLL_MS);
    }
  } catch (e) {
    if (e instanceof CapitalCapError || e instanceof DepositPendingError || e instanceof NotCheckedError) throw e;
    return fail(e instanceof HostError ? 'host_error' : 'unreachable');
  }
}

/**
 * Whether the door has, or had, dealings with a host: a lease or a probe, capital (its row stays when all came back), or a
 * channel that a file of the host names. A payer that cannot say counts as yes. Throws when the host's files do not read.
 */
export function doorDealings(d: {
  lastLeaseAt: (hostId: string) => number | undefined;
  capital: Pick<CapitalBook, 'hostIds'>;
  payer: Pick<DoorPayer, 'knownChannels'>;
}): (hostId: string) => Promise<boolean> {
  return async (hostId) => d.lastLeaseAt(hostId) !== undefined || d.capital.hostIds().includes(hostId) || (await d.payer.knownChannels?.(hostId))?.length !== 0;
}

/**
 * Probes due hosts (HostRegistry.dueProbes) now and every PROBE_ROUND_MS, one after another, so each sees the
 * capital the one before it locked. A round skips a host with nothing `locked` that `depositFor` answers
 * 'over_cap' for, before anything else: no first probe counted, no lease opened, nothing recorded, and a first
 * probe's place goes to the next new host. A host whose
 * channel already holds funds needs no deposit and is never skipped for capital. Otherwise it fetches the host's offer afresh
 * (a bad one fails the probe), then runs probeHost and records the result. A probe the door's capital still
 * refuses mid-way, or whose voucher the door could not check, is logged and has no result: a new host has had its first probe with it and waits its day, a
 * listed or hidden one stays due. A listed or hidden host that answers the open `busy` (full with
 * renters' leases) records nothing: it stays due, its offer
 * is read each round, and it is asked for a lease again after PROBE_BUSY_MS (kept in memory only). A host still `probing` serves only the door and
 * cannot be full, so its `busy` is a failed probe that counts its first probe: it cannot hold the first-probe
 * line. A lease that closes `busy` after the open was accepted is a failed probe for any host. A round still running when the next is due is not doubled.
 * Before each round, up to FORGET_ASKS hosts the door has not heard from (HostRegistry.unheard) and has no dealings with
 * are asked for their offer: one that gives a good one stays, the others are forgotten.
 * Returns a stop function.
 */
export function startProbes(d: {
  registry: HostRegistry;
  apiOf: (o: Offer) => HostApi;
  fetchOffer: (url: string) => Promise<Offer | 'bad_offer'>;
  depositFor: DepositFor;
  /** What the door has put into the host's channels and not withdrawn (as for capitalAllocator). */
  locked: (hostId: string) => bigint;
  /** Whether the door has, or had, a lease, a channel or capital with the host. Unset, or when it throws: the host is not forgotten. */
  hasDealings?: (hostId: string) => Promise<boolean>;
  probeMaxTick: Micro;
  /** Hosts probed up to LARGE_MAX_TICK instead (CHARTER_LARGE_HOSTS). */
  largeHosts?: ReadonlySet<string>;
  perDay: number;
  now: () => number;
  log: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}): () => void {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let busy = false;
  let stopped = false;
  /** When each host last answered `busy`. */
  const busyAt = new Map<string, number>();

  // A host whose channel already holds funds needs no new deposit, so a full tier does not hold it back.
  const waits = (hostId: string): boolean => d.locked(hostId) === 0n && d.depositFor(hostId) === 'over_cap';

  const probe = async (r: HostRecord): Promise<void> => {
    const { hostId } = r;
    // Counted once the probe has a result or reached the host's money.
    const countFirst = (): void => {
      if (r.state === 'probing') d.registry.countFirstProbe(d.now());
    };
    let offer: Offer | 'bad_offer';
    try {
      offer = await d.fetchOffer(r.url);
    } catch {
      offer = 'bad_offer';
    }
    if (offer === 'bad_offer') {
      countFirst();
      d.registry.probeResult(hostId, false, d.now());
      d.log(`probe ${r.url}: failed, bad_offer`);
      return;
    }
    d.registry.setOffer(hostId, offer, d.now());
    const full = busyAt.get(hostId);
    if (full !== undefined && d.now() - full < PROBE_BUSY_MS) return;
    busyAt.delete(hostId);
    try {
      let hostFull = false;
      const res = await probeHost(d.apiOf(offer), offer, { nonce: randomBytes(16).toString('hex'), probeMaxTick: d.largeHosts?.has(hostId) ? LARGE_MAX_TICK : d.probeMaxTick, now: d.now, sleep, onFull: () => void (hostFull = true) });
      if (hostFull && r.state !== 'probing') {
        busyAt.set(hostId, d.now());
        d.log(`probe ${r.url}: host busy, tried again in an hour`);
        return;
      }
      countFirst();
      d.registry.probeResult(hostId, res.passed, d.now());
      d.log(`probe ${r.url}: ${res.passed ? 'passed' : `failed, ${res.reason}`}`);
    } catch (e) {
      countFirst();
      if (e instanceof CapitalCapError || e instanceof DepositPendingError || e instanceof NotCheckedError) d.registry.probeWithoutResult(hostId, d.now());
      d.log(`probe ${r.url}: ${e instanceof NotCheckedError ? 'no result' : 'waits for door capital'}, ${(e as Error).message}`);
    }
  };

  const forgetUnheard = async (now: number): Promise<void> => {
    if (!d.hasDealings) return;
    const none: string[] = [];
    let asked = 0;
    for (const id of d.registry.unheard(now)) {
      if (stopped || asked >= FORGET_ASKS) break;
      const url = d.registry.get(id)?.url;
      if (url === undefined || (await d.hasDealings(id).catch(() => true))) continue;
      asked++;
      const offer = await d.fetchOffer(url).catch(() => 'bad_offer' as const);
      if (offer === 'bad_offer') none.push(id);
      // Heard from now.
      else d.registry.setOffer(id, offer, d.now());
    }
    const gone = d.registry.forget(none, now);
    if (gone > 0) d.log(`probes: ${gone} hosts forgotten, never probed and not heard from`);
  };

  const round = async (): Promise<void> => {
    if (stopped || busy) return;
    busy = true;
    try {
      const now = d.now();
      await forgetUnheard(now).catch((e) => d.log(`probes: no host forgotten, ${(e as Error).message}`));
      let places = d.perDay - d.registry.firstProbesToday(now);
      let waiting = 0;
      // Every new host in line, not only as many as there are places: one that waits for capital leaves its place to the next.
      for (const id of d.registry.dueProbes(now, 0, Infinity)) {
        if (stopped) return;
        try {
          const r = d.registry.get(id);
          if (!r) continue;
          const isNew = r.state === 'probing';
          if (isNew && places <= 0) continue;
          if (waits(id)) {
            // Of a long line of new hosts only the first is named.
            if (!isNew || waiting++ === 0) d.log(`probe ${r.url}: waits for door capital`);
            // Each look adds up the capital of every host: other work gets its turn in between.
            await new Promise((next) => setImmediate(next));
            continue;
          }
          if (isNew) places--;
          await probe(r);
        } catch (e) {
          d.log(`probe ${id}: ${(e as Error).message}`);
        }
      }
      if (waiting > 1) d.log(`probes: ${waiting - 1} more new hosts wait for door capital`);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void round(), PROBE_ROUND_MS);
  timer.unref();
  void round();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
