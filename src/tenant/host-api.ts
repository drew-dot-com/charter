import type { CloseReason, JobSpec, Lease, LeaseState, Micro } from '../types.js';

/** The host answered with a non-2xx status. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
  ) {
    super(`host answered ${status} ${error}`);
    this.name = 'HostError';
  }
}

export interface OpenResult {
  leaseId: string;
  state: LeaseState;
  closedReason?: CloseReason;
  error?: string;
}

export interface TickResult {
  paidIntervals: number;
  /** Epoch ms. A host always sends it on an accepted tick; a tenant that gets none pays no further tick. */
  paidThrough?: number;
  duplicate: boolean;
}

export interface HostApi {
  open(job: JobSpec): Promise<OpenResult>;
  /** `deadline` (epoch ms): the call must not be in flight after it. */
  tick(leaseId: string, index: number, opts?: { deadline?: number }): Promise<TickResult>;
  /** `priority` and `deadline` as for a tick: the door's read just before a tick uses both. */
  status(leaseId: string, opts?: { priority?: 'high'; deadline?: number }): Promise<Lease>;
  /** Every part of result.json, joined. */
  output(leaseId: string): Promise<Buffer>;
  /** One part of result.json as the host answers it (base64 `data`). */
  outputPart(leaseId: string, part: number): Promise<OutputPart>;
  /** The door only: turns a home lease's web address off or on at its host (`POST /v1/leases/:id/web`). */
  web?(leaseId: string, on: boolean): Promise<void>;
  /** Everything paid so far through this API. */
  spent(): Micro;
}

export interface OutputPart {
  part: number;
  parts: number;
  data: string;
}

/** One output slice is 48 KiB (the host's OUTPUT_PART_BYTES), so its base64 is at most 65536 characters. */
const OUTPUT_PART_BYTES = 48 * 1024;
const PART_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_PART_DATA_CHARS = Math.ceil(OUTPUT_PART_BYTES / 3) * 4;

/**
 * An output part as a host answers it for index `part`, or undefined when `v` is not one: the part
 * names its own index, the total counts 1 to `maxParts` and past `part`, and `data` is base64 of at
 * most one slice. The same checks the door's caching path keeps (`asPart` in src/door/server.ts);
 * the readers that bypass that path (the prober, the tenant) refuse a malformed answer with this.
 */
export function asOutputPart(v: unknown, part: number, maxParts: number): OutputPart | undefined {
  const p = v as { part?: unknown; parts?: unknown; data?: unknown } | null;
  if (!p || typeof p !== 'object') return undefined;
  if (p.part !== part || typeof p.parts !== 'number' || !Number.isSafeInteger(p.parts) || p.parts < 1 || p.parts > maxParts || part >= p.parts) {
    return undefined;
  }
  if (typeof p.data !== 'string' || p.data.length > MAX_PART_DATA_CHARS || !PART_BASE64.test(p.data)) return undefined;
  if (Buffer.from(p.data, 'base64').length > OUTPUT_PART_BYTES) return undefined;
  return { part, parts: p.parts, data: p.data };
}

/**
 * Every output part of one lease, joined in order. Each part is already checked by `part` (above);
 * the total must also stay the one part 0 named, or a later part under another total would join a
 * truncated or duplicated output and call it complete.
 */
export async function collectOutput(part: (n: number) => Promise<OutputPart>, maxParts: number): Promise<Buffer> {
  const first = await part(0);
  if (!Number.isSafeInteger(first?.parts) || first.parts < 1 || first.parts > maxParts) {
    throw new HostError(502, 'bad_host_answer');
  }
  const chunks: Buffer[] = [Buffer.from(first.data, 'base64')];
  for (let n = 1; n < first.parts; n++) {
    const p = await part(n);
    if (!p || p.part !== n || p.parts !== first.parts || typeof p.data !== 'string') {
      throw new HostError(502, 'bad_host_answer');
    }
    chunks.push(Buffer.from(p.data, 'base64'));
  }
  return Buffer.concat(chunks);
}
