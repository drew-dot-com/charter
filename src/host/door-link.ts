// The host's link to its door: who the door is (its payer address), and registering with it.

/** How often the host reads the door's address again. */
export const DOOR_READ_EVERY_MS = 10 * 60_000;
/** A registration the door did not accept is tried again after this long. */
export const REGISTER_RETRY_MS = 60_000;
/** Time limit on one GET /v1/door or POST /v1/hosts call, so an unresponsive door cannot hang boot or retries. */
export const DOOR_LINK_TIMEOUT_MS = 20_000;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The door's payer address, from `GET {doorUrl}/v1/door` field `payer`: the only caller the host answers.
 * Read by `refresh` and every DOOR_READ_EVERY_MS once started; a failed or malformed read keeps the last one.
 */
export function doorWatch(o: { doorUrl: string; fetch?: typeof fetch; timeoutMs?: number; log: (m: string) => void }): {
  door: () => `0x${string}` | undefined;
  refresh: () => Promise<void>;
  start: () => void;
  stop: () => void;
} {
  const f = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? DOOR_LINK_TIMEOUT_MS;
  let door: `0x${string}` | undefined;
  let timer: NodeJS.Timeout | undefined;
  const refresh = async (): Promise<void> => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await f(`${o.doorUrl}/v1/door`, { headers: { accept: 'application/json' }, signal });
      const body = (await res.json().catch((e) => {
        if (signal.aborted) throw signal.reason ?? e;
        return null;
      })) as { payer?: unknown } | null;
      if (!res.ok || typeof body?.payer !== 'string' || !ADDRESS.test(body.payer)) {
        o.log(`door ${o.doorUrl} gave no payer address (status ${res.status}); keeping ${door ?? 'none'}`);
        return;
      }
      if (body.payer.toLowerCase() !== door?.toLowerCase()) o.log(`door payer is ${body.payer}`);
      door = body.payer as `0x${string}`;
    } catch (e) {
      o.log(`door ${o.doorUrl} unreachable: ${String(e instanceof Error ? e.message : e).slice(0, 160)}; keeping ${door ?? 'none'}`);
    }
  };
  return {
    door: () => door,
    refresh,
    start: () => {
      timer ??= setInterval(() => void refresh(), DOOR_READ_EVERY_MS);
      timer.unref();
    },
    stop: () => clearInterval(timer),
  };
}

/** How much of a register refusal body is read looking for the door's error and reason. */
const REFUSAL_READ_BYTES = 8192;
/** How long that read may take, so a slow-drip refusal body cannot hold register() open. */
const REFUSAL_READ_MS = 1000;

/**
 * One string field (`"error"` or `"reason"`) recovered from a refusal prefix that was cut short, so a
 * verbose refusal still names itself instead of logging status-only. Only a JSON string value is
 * taken, complete or cut off mid-value; anything else gives undefined.
 */
function refusalField(prefix: string, field: string): string | undefined {
  const m = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`).exec(prefix);
  if (!m) return undefined;
  let raw = m[1]!;
  // A prefix cut inside an escape leaves a dangling backslash or half a \uXXXX: drop that tail.
  raw = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * The door's named refusal (`{error, reason}`) from a register answer body, for the operator's log:
 * `bad_offer: openPrice must be a positive amount`. Only a bounded prefix is read, within a short
 * deadline of its own, and each field is stripped of control characters and truncated, because the
 * body is remote input. A refusal too long for the prefix still gives up its error and the start of
 * its reason. Anything that is not that shape gives undefined, and the log line stays exactly as it was.
 */
async function refusalDetail(res: Response): Promise<string | undefined> {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  const deadline = Date.now() + REFUSAL_READ_MS;
  try {
    while (read < REFUSAL_READ_BYTES) {
      const left = deadline - Date.now();
      if (left <= 0) break; // slow-drip: name what arrived, do not hold register() open
      let timer: NodeJS.Timeout | undefined;
      const next = await Promise.race([
        reader.read(),
        new Promise<'slow'>((resolve) => {
          timer = setTimeout(() => resolve('slow'), left);
          timer.unref();
        }),
      ]).finally(() => clearTimeout(timer));
      if (next === 'slow') break;
      if (next.done) break;
      chunks.push(next.value.subarray(0, REFUSAL_READ_BYTES - read));
      read += next.value.length;
    }
  } catch {
    return undefined; // the timeout, or a body that broke mid-read: the status alone is logged
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const prefix = new TextDecoder().decode(Buffer.concat(chunks));
  let error: unknown;
  let reason: unknown;
  try {
    const body = JSON.parse(prefix) as { error?: unknown; reason?: unknown } | null;
    error = body?.error;
    reason = body?.reason;
  } catch {
    error = refusalField(prefix, 'error');
    reason = refusalField(prefix, 'reason');
  }
  const clean = (v: unknown): string => {
    if (typeof v !== 'string') return '';
    // C1 controls, the Unicode line separators and bidi/directional marks go too: left in, a remote
    // reason could forge a second log line or reorder the one it is in. Truncation drops a trailing
    // high surrogate rather than splitting a pair.
    const cut = v
      .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
      .trim()
      .slice(0, 160);
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  };
  const named = clean(error);
  const why = clean(reason);
  if (named && why) return `${named}: ${why}`;
  return named || why || undefined;
}

/**
 * Registers the host with its door: `POST {doorUrl}/v1/hosts {url}`, tried again every REGISTER_RETRY_MS
 * until the door answers 202. `register()` tries at once (on boot, and when the offer changes), replacing a
 * retry that was waiting; it resolves true on a 202.
 */
export function hostRegistrar(o: {
  doorUrl: string;
  hostUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: (m: string) => void;
  /** Runs `fn` after `ms`; returns a cancel. Default setTimeout (unref'd). */
  schedule?: (fn: () => void, ms: number) => () => void;
}): { register: () => Promise<boolean>; stop: () => void } {
  const f = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? DOOR_LINK_TIMEOUT_MS;
  const schedule =
    o.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref();
      return () => clearTimeout(t);
    });
  let cancel: (() => void) | undefined;
  let stopped = false;
  const register = async (): Promise<boolean> => {
    cancel?.();
    cancel = undefined;
    let status = 0;
    let refusal: string | undefined;
    try {
      const res = await f(`${o.doorUrl}/v1/hosts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: o.hostUrl }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      if (status === 202) await res.body?.cancel().catch(() => undefined);
      else refusal = await refusalDetail(res);
    } catch (e) {
      o.log(`register with ${o.doorUrl} failed: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`);
    }
    if (status === 202) return true;
    if (status !== 0)
      o.log(
        `register with ${o.doorUrl} answered ${status}${refusal ? ` (${refusal})` : ''}; trying again in ${REGISTER_RETRY_MS / 1000} s`,
      );
    if (!stopped) cancel = schedule(() => void register(), REGISTER_RETRY_MS);
    return false;
  };
  return {
    register,
    stop: () => {
      stopped = true;
      cancel?.();
    },
  };
}
