// The host's link to its door: who the door is (its payer address), and registering with it.

/** How often the host reads the door's address again. */
export const DOOR_READ_EVERY_MS = 10 * 60_000;
/** A registration the door did not accept is tried again after this long. */
export const REGISTER_RETRY_MS = 60_000;
/** And after this long when it answered 429: it takes one a host in an hour, so a try each minute is refused up to 60 times. */
export const REGISTER_LIMITED_RETRY_MS = 10 * 60_000;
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
  // Scan string tokens tracking brace depth and accept only a key of the top-level object, so a
  // nested {"detail":{"error":"forged"}} is never logged as the door's own refusal. A duplicated
  // top-level key keeps the last value, matching JSON.parse on a body that fits the prefix.
  const decode = (raw: string): string | undefined => {
    // Strip only a genuinely incomplete trailing escape: an odd run of
    // backslashes (the last one cut mid-escape) or a cut \u sequence.
    // A complete value ending in an escaped backslash (even run) parses.
    let trimmed = raw;
    const cutU = /\\u[0-9a-fA-F]{0,3}$/.exec(trimmed);
    if (cutU && ((trimmed.slice(0, cutU.index).match(/\\+$/)?.[0].length ?? 0) % 2 === 0)) {
      trimmed = trimmed.slice(0, cutU.index);
    } else if ((trimmed.match(/\\+$/)?.[0].length ?? 0) % 2 === 1) {
      trimmed = trimmed.slice(0, -1);
    }
    try {
      return JSON.parse(`"${trimmed}"`) as string;
    } catch {
      return undefined;
    }
  };
  const readString = (start: number): { raw: string; end: number } => {
    let i = start + 1;
    while (i < prefix.length) {
      if (prefix[i] === '\\') i += 2;
      else if (prefix[i] === '"') return { raw: prefix.slice(start + 1, i), end: i + 1 };
      else i++;
    }
    return { raw: prefix.slice(start + 1), end: prefix.length };
  };
  const stack: string[] = [];
  let result: string | undefined;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]!;
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      // A mismatched closer means the prefix is not a plausible truncation
      // of valid JSON; stop, so a later key cannot be shifted to top level.
      if (stack.pop() !== (ch === '}' ? '{' : '[')) break;
    }
    else if (ch === '"') {
      const token = readString(i);
      i = token.end - 1;
      if (stack.length !== 1 || stack[0] !== '{' || decode(token.raw) !== field) continue;
      let j = token.end;
      while (j < prefix.length && /\s/.test(prefix[j]!)) j++;
      if (prefix[j] !== ':') continue;
      j++;
      while (j < prefix.length && /\s/.test(prefix[j]!)) j++;
      if (prefix[j] === '"') {
        const value = readString(j);
        // A duplicate whose value does not decode keeps the earlier value,
        // like a duplicate cut off before its value.
        const decoded = decode(value.raw);
        if (decoded !== undefined) result = decoded;
        i = value.end - 1;
      } else if (j < prefix.length) {
        result = undefined;
      }
    }
  }
  return result;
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
  let reader: ReadableStreamDefaultReader<Uint8Array> | ReadableStreamBYOBReader;
  let byob = false;
  try {
    reader = res.body.getReader({ mode: 'byob' });
    byob = true;
  } catch {
    // No BYOB reader: a default reader ignores any view and pulls the next queued chunk
    // whole, so reading here would not be bounded. Cancel unread; the status alone is logged.
    void res.body.cancel().catch(() => undefined);
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let read = 0;
  let emptyReads = 0;
  let reads = 0;
  const deadline = Date.now() + REFUSAL_READ_MS;
  try {
    while (read < REFUSAL_READ_BYTES) {
      const left = deadline - Date.now();
      if (left <= 0) break; // slow-drip: name what arrived, do not hold register() open
      let timer: NodeJS.Timeout | undefined;
      const next = await Promise.race([
        byob
          ? (reader as ReadableStreamBYOBReader).read(new Uint8Array(REFUSAL_READ_BYTES - read))
          : (reader as ReadableStreamDefaultReader<Uint8Array>).read(),
        new Promise<'slow'>((resolve) => {
          timer = setTimeout(() => resolve('slow'), left);
          timer.unref();
        }),
      ]).finally(() => clearTimeout(timer));
      if (next === 'slow') break;
      if (next.done || !next.value) break;
      if (next.value.length === 0) {
        // Empty reads resolve as microtasks; without a yield they spin
        // until the deadline and starve timers and other hosts. Bound
        // consecutive empties and yield to the macrotask queue.
        if (++emptyReads > 64) break;
        await new Promise((resolve) => setTimeout(resolve, 0));
        continue;
      }
      emptyReads = 0;
      // Single-byte reads spin the same way empty ones do: yield
      // periodically so timers and other hosts are never starved.
      if (++reads % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      chunks.push(Uint8Array.from(next.value.subarray(0, REFUSAL_READ_BYTES - read)));
      read += Math.min(next.value.length, REFUSAL_READ_BYTES - read);
    }
  } catch {
    // A body that broke mid-read still names what arrived, like the
    // slow-drip deadline path; only an empty read logs status alone.
    if (chunks.length === 0) return undefined;
  } finally {
    // Not awaited: a cancel that never settles must not hold register() open either.
    void reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Already released or errored: nothing retained either way.
    }
  }
  let prefix: string;
  try {
    prefix = new TextDecoder().decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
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
    // C1 controls, the Unicode line separators, bidi/directional marks, zero-width characters
    // (U+200B-U+200D, U+FEFF) and tag characters go too: left in, a remote reason could forge a
    // second log line, reorder the one it is in, or hide text inside it. Each field is capped at
    // 160 chars, so the combined detail is at most ~322 chars (160 + ': ' + 160). Truncation
    // drops a trailing high surrogate rather than splitting a pair.
    const cut = v
      // Interior lone surrogates go too: only the trailing one was
      // dropped before, leaving the log line ill-formed.
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ' ')
      .replace(/[();]/g, ' ')
      .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180f\u2000-\u200d\u200e\u200f\u2028\u2029\u202a-\u202e\u202f\u205f\u2060-\u206f\u2800\u3000\u3164\ufe00-\ufe0f\uffa0\ufff0-\ufff8\ufff9-\ufffb\ufeff\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}]/gu, ' ')
      .trim()
      .slice(0, 160)
      .trimEnd();
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  };
  // Either field alone still names the refusal: a truncated prefix may recover only one of them.
  const named = clean(error);
  const why = clean(reason);
  if (named && why) return `${named}: ${why}`;
  return named || why || undefined;
}

/**
 * Registers the host with its door: `POST {doorUrl}/v1/hosts {url}`, tried again every REGISTER_RETRY_MS
 * (REGISTER_LIMITED_RETRY_MS after a 429) until the door answers 202. `register()` tries at once (on boot, and when the offer changes), replacing a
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
      if (status >= 400 && status < 500) refusal = await refusalDetail(res);
      // Not awaited on any branch: a 202 or a proxy 502 whose body cancel never settles must
      // not hold register() open or delay the retry, exactly as on the refusal path.
      else void res.body?.cancel().catch(() => undefined);
    } catch (e) {
      o.log(`register with ${o.doorUrl} failed: ${String(e instanceof Error ? e.message : e).slice(0, 160)}`);
    }
    if (status === 202) return true;
    const wait = status === 429 ? REGISTER_LIMITED_RETRY_MS : REGISTER_RETRY_MS;
    if (status !== 0)
      o.log(
        `register with ${o.doorUrl} answered ${status}${refusal ? ` (${refusal})` : ''}; trying again in ${wait / 1000} s`,
      );
    if (!stopped) cancel = schedule(() => void register(), wait);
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
