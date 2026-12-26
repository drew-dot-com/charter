import type { StateStore } from './state.js';
import { XError, type XClient } from './x.js';

/** The most of a Telegram answer read: a batch of updates or one sent message, never megabytes. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** `res`'s text up to `cap` bytes, read a chunk at a time instead of buffered whole; `over` past the cap, reader cancelled. */
async function answerText(res: Response, cap: number): Promise<{ text: string; over: boolean; unreadable?: boolean }> {
  const declaredText = res.headers.get('content-length')?.trim() ?? '';
  const declared = /^\d+$/.test(declaredText) ? BigInt(declaredText) : null;
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  const identity = !encoding || encoding.split(',').every((part) => part.trim() === 'identity');
  if (identity && declared !== null && declared > BigInt(cap)) {
    await Promise.race([res.body?.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
    return { text: '', over: true };
  }
  if (!res.body) return { text: '', over: false };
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
    return { text: '', over: false, unreadable: true };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let empty = 0;
  try {
  for (;;) {
    const { done, value } = await reader.read(new Uint8Array(Math.min(64 * 1024, cap - size + 1)));
    if (done) break;
    if (value.length === 0) {
      if (++empty > 100) {
        await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
        return { text: '', over: false, unreadable: true };
      }
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      continue;
    }
    empty = 0;
    if (size + value.length > cap) {
      const keep = Uint8Array.from(value.subarray(0, cap - size));
      if (keep.length) chunks.push(keep);
      await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
      return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: true };
    }
    size += value.length;
    // Copy: retaining the view would pin its whole 64 KiB read buffer,
    // so many tiny reads would retain far past the cap.
    chunks.push(Uint8Array.from(value));
  }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  // TextDecoder strips a leading BOM, as res.json() did; Buffer.toString keeps it.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: false };
}

export const COMMAND_MAX_AGE_MS = 10 * 60_000;
export const HEARTBEAT_MAX_AGE_MS = 15 * 60_000;

export interface TgUpdate { updateId: number; chatId: string; text: string; date: number }

export interface Telegram {
  send(text: string): Promise<void>;
  /** `date` is in seconds. An update with no text message comes back with empty chatId and text so the offset can still move past it. */
  updates(offset?: number, timeoutS?: number): Promise<TgUpdate[]>;
}

/** Telegram Bot API over fetch. The token sits in the URL path, so no URL or token ever goes into an error. */
export function telegramClient(token: string, chatId: string, fetchFn: typeof fetch = fetch): Telegram {
  if (!token) throw new Error('telegram: token is required');
  if (!chatId) throw new Error('telegram: chatId is required');
  const base = `https://api.telegram.org/bot${token}`;
  async function call(method: string, init?: RequestInit, query = '', timeoutMs = 20_000): Promise<unknown> {
    let res: Response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      res = await fetchFn(`${base}/${method}${query}`, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    } catch (e) {
      // A timeout before headers arrive is as ambiguous as one during
      // the body read: keep the same warning instead of a plain
      // failure a caller might blindly retry into a duplicate.
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        throw new Error(`telegram ${method}: timed out${method === 'getUpdates' ? '; the offset was not advanced' : '; the message may already have been sent'}`);
      throw new Error(`telegram ${method}: request failed`);
    }
    if (!res.ok) {
      await Promise.race([res.body?.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
      throw new Error(`telegram ${method}: HTTP ${res.status}`);
    }
    try {
      const answer = await answerText(res, MAX_ANSWER_BYTES);
      if (answer.unreadable) throw new Error('unreadable');
      if (answer.over) throw new Error('over the cap');
      return JSON.parse(answer.text) as unknown;
    } catch (e) {
      if (e instanceof Error && e.message === 'unreadable')
        throw new Error(`telegram ${method}: answer could not be read within bounds and was refused unread`);
      if (e instanceof Error && e.message === 'over the cap' && method === 'getUpdates')
        throw new Error('telegram getUpdates: answer over the cap; the offset was not advanced, so the same batch will be redelivered');
      if (e instanceof Error && e.message === 'over the cap')
        throw new Error(`telegram ${method}: answer over the cap; the message may already have been sent`);
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        throw new Error(`telegram ${method}: timed out${method === 'getUpdates' ? '; the offset was not advanced' : '; the message may already have been sent'}`);
      throw new Error(`telegram ${method}: bad response`);
    }
  }
  return {
    async send(text) {
      await call(
        'sendMessage',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text }) },
      );
    },
    async updates(offset, timeoutS = 30) {
      const waitS = Number.isFinite(timeoutS) && timeoutS >= 0 ? Math.min(Math.floor(timeoutS), 86_400) : 30;
      const q = new URLSearchParams({ timeout: String(waitS) });
      // A negative integer offset has defined Telegram meaning (forget pending); a non-integer is a caller bug, said loudly.
      if (offset !== undefined && !Number.isSafeInteger(offset)) throw new Error('telegram getUpdates: offset must be an integer');
      if (offset !== undefined) q.set('offset', String(offset));
      const body = (await call('getUpdates', undefined, `?${q}`, (waitS + 15) * 1000)) as { ok?: boolean; result?: unknown };
      if (!body || body.ok !== true || !Array.isArray(body.result)) throw new Error('telegram getUpdates: not ok');
      const out: TgUpdate[] = [];
      for (const u of body.result as Array<Record<string, any>>) {
        if (typeof u?.update_id !== 'number') continue;
        const m = u.message;
        if (m && typeof m.text === 'string' && m.chat?.id !== undefined && typeof m.date === 'number') {
          out.push({ updateId: u.update_id, chatId: String(m.chat.id), text: m.text, date: m.date });
        } else {
          out.push({ updateId: u.update_id, chatId: '', text: '', date: 0 });
        }
      }
      return out;
    },
  };
}

const USAGE = 'usage: /delete <post id or https://x.com/<handle>/status/<id>>';
const ID = /^\d+$/;
const URL_RE = /^https?:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/[^/\s]+\/status\/(\d+)(?:[/?#]\S*)?$/i;

export interface CommandDeps {
  state: StateStore;
  x: Pick<XClient, 'delete'>;
  chatId: string;
  now: number;
  status: () => string;
}

/** Returns the reply, or null to ignore (another chat, or not a command). */
export async function handleCommand(cmd: { text: string; chatId: string; date: number }, deps: CommandDeps): Promise<string | null> {
  if (cmd.chatId !== deps.chatId) return null;
  const [head = '', arg = ''] = cmd.text.trim().split(/\s+/, 2);
  if (!head.startsWith('/')) return null;
  const name = head.split('@')[0]!.toLowerCase();

  // /pause always works, however old.
  if (name === '/pause') {
    try {
      deps.state.update((s) => void (s.paused = true));
    } catch {
      return 'PAUSE FAILED, retry /pause';
    }
    return 'Paused. Nothing will post or reply until /resume.';
  }
  if (deps.now - cmd.date * 1000 > COMMAND_MAX_AGE_MS) return 'stale command, resend';

  switch (name) {
    case '/resume':
      try {
        deps.state.update((s) => void (s.paused = false));
      } catch {
        return 'RESUME FAILED';
      }
      return 'Resumed.';
    case '/status':
      return deps.status();
    case '/delete': {
      const id = ID.test(arg) ? arg : URL_RE.exec(arg)?.[1];
      if (!id) return USAGE;
      try {
        await deps.x.delete(id);
        return `Deleted ${id}.`;
      } catch (e) {
        return e instanceof XError ? `Delete failed: X status ${e.status}` : 'Delete failed.';
      }
    }
    default:
      return 'commands: /pause /resume /status /delete';
  }
}

export interface BotDeps {
  tg: Telegram;
  state: StateStore;
  x: Pick<XClient, 'delete'>;
  chatId: string;
  now: () => number;
  status: () => string;
  signal: AbortSignal;
  /** Wait after a failed poll. Default 5000. */
  retryMs?: number;
  /** One line per failure, error message only. Default console.error. */
  log?: (line: string) => void;
}

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });

/** Long-polls until aborted. The heartbeat is written after every successful poll, even an empty one. */
export async function runBot(deps: BotDeps): Promise<void> {
  const { tg, state, signal } = deps;
  const log = deps.log ?? ((l: string) => console.error(l));
  const msg = (e: unknown): string => (e instanceof Error ? e.message : 'unknown error');
  const aborted = new Promise<'abort'>((resolve) => {
    if (signal.aborted) resolve('abort');
    else signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });
  // Start where the last run left off: Telegram redelivers every update no poll has confirmed,
  // so an offset kept only in memory replays the last handled batch after a restart.
  let offset = state.get().telegramOffset;
  while (!signal.aborted) {
    let batch: TgUpdate[];
    try {
      const poll = tg.updates(offset, 30);
      poll.catch(() => {});
      const r = await Promise.race([poll, aborted]);
      if (r === 'abort') return;
      batch = r;
    } catch (e) {
      log(`telegram poll failed: ${msg(e)}`);
      await wait(deps.retryMs ?? 5000, signal);
      continue;
    }
    try {
      state.update((s) => void (s.heartbeatAt = deps.now()));
    } catch (e) {
      // A failed write must not stop the bot; the next poll retries it.
      log(`heartbeat write failed: ${msg(e)}`);
    }
    for (const u of batch) {
      // Move past this update first, so a bad one is never re-processed.
      offset = Math.max(offset ?? 0, u.updateId + 1);
      try {
        const reply = await handleCommand(u, { state, x: deps.x, chatId: deps.chatId, now: deps.now(), status: deps.status });
        if (reply !== null) await tg.send(reply);
      } catch (e) {
        // One bad update never stops the loop.
        log(`telegram update ${u.updateId} failed: ${msg(e)}`);
      }
      try {
        // Persist after handling, before the next poll confirms it to Telegram: a stop in
        // between must not redeliver a command that already ran (an old /pause would re-pause
        // after a /resume the staleness check then refuses).
        state.update((s) => void (s.telegramOffset = offset));
      } catch (e) {
        // A failed write must not stop the bot; the next update retries it.
        log(`telegram offset write failed: ${msg(e)}`);
      }
    }
  }
}
