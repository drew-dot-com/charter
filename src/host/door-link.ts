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
const REFUSAL_READ_BYTES = 1024;

/**
 * The door's named refusal (`{error, reason}`) from a register answer body, for the operator's log:
 * `bad_offer: openPrice must be a positive amount`. Only a bounded prefix is read, and each field is
 * stripped of control characters and truncated, because the body is remote input. Anything that is
 * not that shape gives undefined, and the log line stays exactly as it was.
 */
async function refusalDetail(res: Response): Promise<string | undefined> {
  try {
    return await refusalDetailInner(res);
  } catch {
    return undefined; // total: a locked body or decode failure logs the status alone
  }
}

async function refusalDetailInner(res: Response): Promise<string | undefined> {
  if (!res.body) return undefined;
  // A BYOB reader bounds each read itself, so one oversized chunk is
  // never pulled whole. A default reader ignores the view and would
  // return the next queued chunk whole, so a body without BYOB is
  // refused unread instead of counted after the pull.
  let reader: {
    read(view?: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  try {
    reader = res.body.getReader({ mode: 'byob' }) as typeof reader;
  } catch {
    await Promise.race([res.body.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
    return undefined;
  }
  // A dedicated deadline: a trickling body must not delay retry scheduling.
  const deadline = Date.now() + 1500;
  const readChunk = (viewBytes: number) =>
    Promise.race([
      reader.read(new Uint8Array(viewBytes)),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('refusal read deadline')), Math.max(0, deadline - Date.now()));
        t.unref?.();
      }),
    ]);
  const chunks: Uint8Array[] = [];
  let read = 0;
  let empty = 0;
  try {
    while (read < REFUSAL_READ_BYTES) {
      // Check the deadline explicitly: an empty read resolves in a
      // microtask and always beats the race timer, and interleaving
      // single bytes resets the empty bound, so the timer alone
      // never enforces the deadline against that body.
      if (Date.now() >= deadline) break;
      const { done, value } = await readChunk(REFUSAL_READ_BYTES - read);
      if (done) break;
      if (value.length === 0) {
        // Empty reads resolve in microtasks and would starve the
        // deadline timer: yield, and bound them.
        if (++empty > 100) break;
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        continue;
      }
      empty = 0;
      const kept = value.subarray(0, REFUSAL_READ_BYTES - read);
      chunks.push(Uint8Array.from(kept)); // copy: a view would retain the whole chunk
      read += kept.length;
    }
  } catch {
    return undefined; // the timeout, or a body that broke mid-read: the status alone is logged
  } finally {
    // A cancel that never settles must not hang register() past the deadline.
    await Promise.race([
      reader.cancel().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, 250); }),
    ]);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined; // the bounded prefix may have cut a long refusal mid-string; extract below
  }
  const field = (name: string): unknown => {
    if (body !== undefined) return (body as Record<string, unknown> | null)?.[name];
    // The bounded prefix cut the body mid-string: scan string tokens and
    // only accept a key at the top level (depth 1), so a nested
    // detail.error/reason can never be logged as the door's own refusal.
    let depth = 0;
    let found: unknown;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '"') {
        let j = i + 1;
        let rawKey = '';
        while (j < text.length) {
          if (text[j] === '\\') { rawKey += text.slice(j, j + 2); j += 2; continue; }
          if (text[j] === '"') break;
          rawKey += text[j]; j++;
        }
        if (depth === 1) {
          let k = j + 1;
          while (k < text.length && /\s/.test(text[k]!)) k++;
          let key: unknown;
          try { key = JSON.parse(`"${rawKey}"`); } catch { key = rawKey; }
          if (key === name && text[k] === ':') {
            let v = k + 1;
            while (v < text.length && /\s/.test(text[v]!)) v++;
            if (text[v] !== '"') { found = undefined; i = j; continue; }
            let m = v + 1;
            let raw = '';
            while (m < text.length) {
              if (text[m] === '\\') { raw += text.slice(m, m + 2); m += 2; continue; }
              if (text[m] === '"') break;
              raw += text[m]; m++;
            }
            const trimmed = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, ''); // a trailing incomplete escape
            // Last top-level occurrence wins, matching JSON.parse on
            // duplicate keys; keep scanning instead of returning first.
            try {
              found = JSON.parse(`"${trimmed}"`);
            } catch {
              found = trimmed;
            }
            i = m; continue;
          }
        }
        i = j;
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
    }
    return found;
  };
  const clean = (v: unknown): string =>
    typeof v === 'string' ? v.replace(/[();\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d182}\u{e0000}-\u{e007f}]/gu, ' ').trim().slice(0, 160).replace(/[\ud800-\udbff]$/, '') : '';
  const error = clean(field('error'));
  const reason = clean(field('reason'));
  if (error && reason) return `${error}: ${reason}`;
  return error || reason || undefined;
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
      if (status === 202) await Promise.race([res.body?.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
      // A 4xx body is read as the door's refusal shape; a proxy 5xx body is not attributed to it. (A 4xx from an authenticating proxy in the same shape would still read as the door's.)
      else if (status >= 400 && status < 500) refusal = await refusalDetail(res);
      else await Promise.race([res.body?.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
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
