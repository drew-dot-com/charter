import type { HomeAccess, JobSpec, Lease, Micro, Offer } from '../types.js';
import { GRACE_MS, tickLeadMs } from '../lease.js';
import { asleep, awakeMsLeft, SLEEP_HOURS_PER_PAID_HOUR } from '../sleep.js';
import { HostError, type HostApi } from './host-api.js';

/** What the loop needs of an offer: its id for the record, and its interval for the timing. */
export type LeaseOffer = Pick<Offer, 'id' | 'intervalSeconds'>;

/** Why the lease loop stopped: the job finished, the lease closed, the ticks ran out, or the host stalled. */
export type StopReason = 'max_intervals' | 'closed' | 'done' | 'stalled' | 'no_paid_through';

export type LeaseEvent =
  | { kind: 'opened'; leaseId: string }
  | { kind: 'boot_failed'; leaseId: string; error?: string }
  | { kind: 'ticked'; index: number; paidIntervals: number }
  | { kind: 'status'; state: Lease['state']; paidIntervals: number; access?: HomeAccess | null }
  | { kind: 'output'; bytes: number }
  | { kind: 'stopped'; reason: StopReason };

export interface RunLeaseOpts {
  /** The most ticks to pay. After the last one it waits out the paid time, reads the lease once more and returns. */
  maxIntervals: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (e: LeaseEvent) => void;
}

/** A sleeping lease is read at least this often: it can wake, and its paid time then runs twelve times faster. */
const ASLEEP_READ_MS = 10 * 60_000;

export interface RunLeaseResult {
  lease: Lease;
  /** Why the loop stopped. `stalled` and `no_paid_through` leave the lease unclosed and unpaid-for. */
  stopped: StopReason;
  output?: Buffer;
  spent: Micro;
  /** Why the host refused to boot the job, when it did. */
  error?: string;
}

/**
 * Open a lease, pay tick 0 at once (the host creates the container at open and starts it only when
 * tick 0 is paid), then keep paying one tick per interval until the job finishes, the lease closes,
 * or `maxIntervals` ticks are paid.
 */
export async function runLease(api: HostApi, o: LeaseOffer, job: JobSpec, opts: RunLeaseOpts): Promise<RunLeaseResult> {
  checkMaxIntervals(opts.maxIntervals);
  const now = opts.now ?? Date.now;
  const emit = opts.onEvent ?? (() => undefined);
  const spent0 = api.spent();

  const opened = await api.open(job);
  if (opened.state === 'closed') {
    emit({ kind: 'boot_failed', leaseId: opened.leaseId, ...(opened.error ? { error: opened.error } : {}) });
    // The host has nothing more to say about a lease that never booted, so none is bought.
    const lease: Lease = {
      id: opened.leaseId, offerId: o.id, job, state: 'closed', createdAt: now(), paidIntervals: 0,
      closedReason: opened.closedReason ?? 'boot_failed',
    };
    return { lease, stopped: 'closed', spent: api.spent() - spent0, ...(opened.error ? { error: opened.error } : {}) };
  }
  emit({ kind: 'opened', leaseId: opened.leaseId });
  // This tenant just opened the lease, so tick 0 is next and no read is needed first.
  const r = await payLease(api, o, opened.leaseId, opts, false);
  return { ...r, spent: api.spent() - spent0 };
}

function checkMaxIntervals(n: number): void {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('maxIntervals must be a positive integer');
}

/** The tick index a caller expected is not the host's count of paid ticks. No tick was paid. */
export class FromMismatchError extends Error {
  constructor(
    readonly from: number,
    readonly hostPaidIntervals: number,
  ) {
    super(`--from ${from} does not match the host's paid intervals ${hostPaidIntervals}; no tick was paid`);
    this.name = 'FromMismatchError';
  }
}

/**
 * Pay an open lease someone may have paid before, with the loop runLease runs after its open: up to
 * `maxIntervals` more ticks, until the job finishes or the lease closes. The lease is read first and the
 * next tick index is the host's `paidIntervals`: a guessed index would buy duplicates (too low) or a paid
 * 409 (too high). A `from` that differs from the host's count throws FromMismatchError before any tick.
 */
export async function continueLease(api: HostApi, o: LeaseOffer, leaseId: string, opts: RunLeaseOpts & { from?: number }): Promise<RunLeaseResult> {
  return payLease(api, o, leaseId, opts, true);
}

async function payLease(api: HostApi, o: LeaseOffer, leaseId: string, opts: RunLeaseOpts & { from?: number }, attach: boolean): Promise<RunLeaseResult> {
  checkMaxIntervals(opts.maxIntervals);
  if (opts.from !== undefined && (!Number.isSafeInteger(opts.from) || opts.from < 0)) throw new Error('from must be a non-negative integer');
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const emit = opts.onEvent ?? (() => undefined);
  const intervalMs = o.intervalSeconds * 1000;
  /** The read and the next tick go out this long before the paid time ends (see tickLeadMs). */
  const leadMs = tickLeadMs(o.intervalSeconds);
  const spent0 = api.spent();
  const result = (lease: Lease, stopped: StopReason, extra: { output?: Buffer; error?: string } = {}): RunLeaseResult => ({
    lease,
    stopped,
    spent: api.spent() - spent0,
    ...extra,
  });

  /**
   * What the host last said of a lease that has slept. Its paid time then runs longer than the ticks say, by as much
   * as only the host knows. Undefined until a sleep is seen.
   */
  let slept: { through: number; resting: boolean } | undefined;
  /** When the host's paid time would end with no (more) sleep: what the local estimate starts from. */
  const awakeUntil = (l: Lease): number | undefined => (asleep(l) && l.paidThrough !== undefined ? now() + awakeMsLeft(l, now()) : l.paidThrough);
  /**
   * When the next tick is due. Sleep only ever lengthens the paid time, so the local estimate stays the earliest a
   * tick can be due: a host that claims a sleeping lease is out of time draws no extra tick. A sleeping home is
   * kept an hour of awake time ahead, as it can wake between two reads.
   */
  const dueAt = (): number => {
    const own = paidUntil! - leadMs;
    return slept ? Math.max(own, slept.through - (slept.resting ? intervalMs * SLEEP_HOURS_PER_PAID_HOUR : leadMs)) : own;
  };

  /** The lease as the host reports it, with the output fetched when it is done. */
  const settle = async (): Promise<{ lease: Lease; output?: Buffer; finished: boolean; stopped?: 'done' | 'closed' }> => {
    const lease = await api.status(leaseId);
    if ((lease.sleep || slept) && lease.paidThrough !== undefined) slept = { through: lease.paidThrough, resting: asleep(lease) };
    emit({ kind: 'status', state: lease.state, paidIntervals: lease.paidIntervals, ...(lease.access !== undefined ? { access: lease.access } : {}) });
    if (lease.state === 'done') {
      const output = lease.outputParts ? await api.output(leaseId) : Buffer.alloc(0);
      emit({ kind: 'output', bytes: output.length });
      emit({ kind: 'stopped', reason: 'done' });
      return { lease, output, finished: true, stopped: 'done' };
    }
    if (lease.state === 'closed') {
      emit({ kind: 'stopped', reason: 'closed' });
      return { lease, finished: true, stopped: 'closed' };
    }
    return { lease, finished: false };
  };

  /**
   * Local (tenant clock) estimate of when the paid time runs out, counted from when a tick was SENT:
   * the host's clock runs while the request travels. Taken from the host only when attaching to a lease
   * this tenant did not pay before, as it has no send time of its own for those ticks.
   */
  let paidUntil: number | undefined;
  /** The next tick index to send. */
  let ticksSent = 0;
  /** Ticks (or settled duplicates) this call has paid: the spend cap, whatever another payer buys on the same lease. */
  let ticksPaid = 0;
  let races = 0;
  if (attach) {
    const s = await settle();
    if (s.finished) return result(s.lease, s.stopped!, s.output ? { output: s.output } : {});
    if (opts.from !== undefined && opts.from !== s.lease.paidIntervals) throw new FromMismatchError(opts.from, s.lease.paidIntervals);
    ticksSent = s.lease.paidIntervals;
    paidUntil = awakeUntil(s.lease);
  }

  /** Pay the next tick. A 409 means the lease ended or another payer just paid this index: read it, never retry blindly. */
  const pay = async (): Promise<{ ended: RunLeaseResult } | { advanced: Lease } | { hostPaidThrough: boolean }> => {
    const index = ticksSent++;
    const sentAt = now();
    const paidBefore = api.spent();
    try {
      const t = await api.tick(leaseId, index);
      // After maxIntervals unpaid races, count further unpaid duplicates as paid so a broken host cannot loop.
      if (!t.duplicate || api.spent() > paidBefore || races >= opts.maxIntervals) ticksPaid++;
      else races++;
      emit({ kind: 'ticked', index, paidIntervals: t.paidIntervals });
      // The door may show the lease as it was before this tick for a few seconds: without this the next read comes at once,
      // finds the tick uncounted and takes the host for stalled.
      if (slept && t.paidThrough !== undefined) slept.through = t.paidThrough;
      if (t.duplicate) {
        if (t.paidIntervals > ticksSent) ticksSent = t.paidIntervals;
        if (!slept && t.paidThrough !== undefined && (paidUntil === undefined || t.paidThrough > paidUntil)) paidUntil = t.paidThrough;
        else if (paidUntil === undefined) paidUntil = sentAt + intervalMs;
      } else {
        // The host extends the paid time by one interval from its current end, so the local estimate
        // does the same, starting from when the first tick was sent.
        paidUntil = (paidUntil ?? sentAt) + intervalMs;
      }
      return { hostPaidThrough: t.paidThrough !== undefined };
    } catch (e) {
      if (e instanceof HostError && e.status === 409 && (e.error === 'lease_done' || e.error === 'not_running')) {
        const s = await settle();
        // The host refused the tick because the lease is done or not running; if its status read
        // still lags behind that refusal, the lease is closed to payment all the same, so say so
        // instead of leaving `stopped` unset.
        if (!s.finished) emit({ kind: 'stopped', reason: 'closed' });
        return { ended: result(s.lease, s.finished ? s.stopped! : 'closed', s.output ? { output: s.output } : {}) };
      }
      if (e instanceof HostError && e.status === 409 && e.error === 'out_of_order' && races < opts.maxIntervals) {
        races++;
        const s = await settle();
        if (s.finished) return { ended: result(s.lease, s.stopped!, s.output ? { output: s.output } : {}) };
        if (s.lease.paidIntervals > index) {
          ticksSent = s.lease.paidIntervals;
          paidUntil = awakeUntil(s.lease);
          return { advanced: s.lease };
        }
      }
      throw e;
    }
  };

  /**
   * Read the lease until `until` (tenant clock): first GRACE_MS after the tick, then at doubling
   * gaps, then once at `until`. A job that exits in seconds is seen in seconds whatever the
   * interval, and an hour of waiting costs at most nine status reads. Returns the last read. `until` is asked again
   * after each read: a home that fell asleep or woke has moved it.
   */
  const watchUntil = async (until: () => number) => {
    let gap = GRACE_MS;
    for (;;) {
      const at = Math.min(now() + gap, until());
      await sleep(Math.max(0, at - now()));
      const s = await settle();
      if (s.finished || now() >= until()) return s;
      gap = slept?.resting ? Math.min(gap * 2, ASLEEP_READ_MS) : gap * 2;
    }
  };

  /**
   * Wait until the current paid time reaches its lead window, adopting any ticks another payer bought
   * meanwhile so the next tick sent is never a duplicate or a 409 out_of_order.
   */
  const waitDue = async (initial?: { lease: Lease; output?: Buffer; finished: boolean; stopped?: 'done' | 'closed' }) => {
    let next = initial;
    while (next || (paidUntil !== undefined && dueAt() > now())) {
      const cur = next ?? (await watchUntil(dueAt));
      next = undefined;
      if (cur.finished) return { ended: result(cur.lease, cur.stopped!, cur.output ? { output: cur.output } : {}) };
      if (cur.lease.paidIntervals < ticksSent) {
        // The host did not count the tick just paid. Paying again would buy nothing.
        emit({ kind: 'stopped', reason: 'stalled' });
        return { ended: result(cur.lease, 'stalled') };
      }
      if (cur.lease.paidIntervals === ticksSent) break;
      ticksSent = cur.lease.paidIntervals;
      paidUntil = awakeUntil(cur.lease);
      if (paidUntil === undefined) {
        emit({ kind: 'stopped', reason: 'no_paid_through' });
        return { ended: result(cur.lease, 'no_paid_through') };
      }
    }
    return undefined;
  };

  if (attach && paidUntil !== undefined && dueAt() > now()) {
    // Paid ahead (a restarted boot.sh, say): pay only when the tick is due, so a re-run costs no extra
    // tick. The wait reads the lease, so a close meanwhile ends it with nothing paid.
    const w = await waitDue();
    if (w) return w.ended;
  }

  let p = await pay();
  for (;;) {
    if ('ended' in p) return p.ended;
    if ('advanced' in p) {
      if (paidUntil === undefined) {
        emit({ kind: 'stopped', reason: 'no_paid_through' });
        return result(p.advanced, 'no_paid_through');
      }
      const w = await waitDue();
      if (w) return w.ended;
      p = await pay();
      continue;
    }
    if (!p.hostPaidThrough) {
      // A host that accepts a tick but names no paid time is not paid again: look once and stop.
      const s = await settle();
      if (!s.finished) emit({ kind: 'stopped', reason: 'no_paid_through' });
      return result(s.lease, s.finished ? s.stopped! : 'no_paid_through', s.output ? { output: s.output } : {});
    }
    const s = await watchUntil(dueAt);
    if (s.finished) return result(s.lease, s.stopped!, s.output ? { output: s.output } : {});
    if (ticksPaid >= opts.maxIntervals) {
      // No more ticks, but the last interval is paid for: watch it out, to its end.
      const last = await watchUntil(() => Math.max(paidUntil!, slept?.through ?? 0));
      if (last.finished) return result(last.lease, last.stopped!, last.output ? { output: last.output } : {});
      // The budget branch returns before waitDue's count check, so a host that stalled on the final
      // tick would otherwise read as a fully run budget. Judge the count only now, after the final
      // watch: a late acknowledgement that catches up on this read still ran its ticks.
      if (last.lease.paidIntervals < ticksSent) {
        emit({ kind: 'stopped', reason: 'stalled' });
        return result(last.lease, 'stalled');
      }
      emit({ kind: 'stopped', reason: 'max_intervals' });
      return result(last.lease, 'max_intervals', last.output ? { output: last.output } : {});
    }
    const w = await waitDue(s);
    if (w) return w.ended;
    p = await pay();
  }
}
