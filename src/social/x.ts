import { createHmac, randomBytes } from 'node:crypto';
import type { SocialConfig } from './config.js';

export interface Mention {
  id: string;
  text: string;
  authorId: string;
  authorHandle: string;
  conversationId: string;
  /** Epoch ms. */
  createdAt: number;
}

/**
 * X pay-per-use prices in USD per call. Source: docs.x.com pricing page, read 2026-11-24.
 * Create post 0.015, create post with URL 0.20, read 0.005 per returned post (the general
 * Posts: Read rate; mentions are other accounts' posts, and over-estimating keeps the spend
 * cap safe. The owned-reads rate of 0.001 is deliberately not used). Prices change: recheck
 * the Developer Console.
 */
export const X_PRICE_USD = { post: 0.015, postWithUrl: 0.2, readPost: 0.005 };

export function costOf(kind: 'post' | 'read', opts: { hasUrl?: boolean; count?: number } = {}): number {
  if (kind === 'post') return opts.hasUrl ? X_PRICE_USD.postWithUrl : X_PRICE_USD.post;
  return X_PRICE_USD.readPost * (opts.count ?? 1);
}

export class XError extends Error {
  constructor(message: string, readonly status: number, readonly ambiguous = false) {
    super(message);
    this.name = 'XError';
  }
}

/** RFC 3986 percent-encoding, as OAuth 1.0a requires. */
function enc(s: string): string {
  return encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function oauth1Header(
  method: string,
  url: string,
  params: Record<string, string>,
  keys: SocialConfig['x'],
  nonce: string,
  timestamp: number,
): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: keys.consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp),
    oauth_token: keys.accessToken,
    oauth_version: '1.0',
  };
  const all = { ...params, ...oauth };
  const paramString = Object.entries(all)
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const base = [method.toUpperCase(), enc(url), enc(paramString)].join('&');
  const signingKey = `${enc(keys.consumerSecret)}&${enc(keys.accessSecret)}`;
  const signature = createHmac('sha1', signingKey).update(base).digest('base64');
  const header = { ...oauth, oauth_signature: signature };
  return (
    'OAuth ' +
    Object.entries(header)
      .map(([k, v]) => `${enc(k)}="${enc(v)}"`)
      .join(', ')
  );
}

const BASE = 'https://api.x.com';

/** The most of an X answer read: a post, a delete, 100 mentions or 10 search results, never megabytes. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The most of an error answer read: only its first 200 characters are ever kept. */
const MAX_ERROR_BYTES = 64 * 1024;

/** `res`'s text up to `cap` bytes, read a chunk at a time instead of buffered whole; `over` past the cap, reader cancelled. */
async function answerText(res: Response, cap: number, keepHead = false): Promise<{ text: string; over: boolean; unreadable?: boolean }> {
  const declaredText = res.headers.get('content-length')?.trim() ?? '';
  const declared = /^\d+$/.test(declaredText) ? BigInt(declaredText) : null;
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  const identity = !encoding || encoding.split(',').every((part) => part.trim() === 'identity');
  if (identity && declared !== null && declared > BigInt(cap) && !keepHead) {
    await Promise.race([
      res.body?.cancel().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, 250); }),
    ]);
    return { text: '', over: true };
  }
  if (!res.body) return { text: '', over: false };
  // A BYOB reader bounds each read itself, so one oversized chunk is
  // never pulled whole. A body without BYOB is refused unread
  // (cancelled) rather than counted after the pull, and reported
  // unreadable, not over-cap, so the caller does not misdiagnose a
  // small valid answer as past the cap.
  let reader: {
    read(view?: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  try {
    reader = res.body.getReader({ mode: 'byob' }) as typeof reader;
  } catch {
    await Promise.race([
      res.body.cancel().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, 250); }),
    ]);
    return { text: '', over: false, unreadable: true };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let empty = 0;
  try {
    for (;;) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = await reader.read(new Uint8Array(Math.min(64 * 1024, cap - size + 1))));
      } catch (error) {
        await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
        throw error;
      }
      if (done) break;
      if (value === undefined) {
        // A read that is neither done nor carrying bytes is a
        // truncated body, not a clean end: never accept the prefix.
        await Promise.race([reader.cancel().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 250); })]);
        throw new Error('X answer stream ended without a value');
      }
      if (value.length === 0) {
        // Empty reads resolve in microtasks: yield so timers run, and
        // bound them so an endless-empty body fails instead of spinning.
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
      chunks.push(Uint8Array.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  // TextDecoder strips a leading BOM, as res.json() did; Buffer.toString keeps it.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: false };
}

interface MentionsBody {
  data?: { id: string; text: string; author_id: string; conversation_id: string; created_at: string }[];
  includes?: { users?: { id: string; username: string }[] };
  meta?: { newest_id?: string };
}

export class XClient {
  constructor(
    private readonly keys: SocialConfig['x'],
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async call(method: string, path: string, query: Record<string, string> = {}, body?: unknown): Promise<unknown> {
    const url = BASE + path;
    const auth = oauth1Header(method, url, query, this.keys, randomBytes(16).toString('hex'), Math.floor(Date.now() / 1000));
    const qs = new URLSearchParams(query).toString();
    const headers: Record<string, string> = { Authorization: auth };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    let answer: { text: string; over: boolean; unreadable?: boolean };
    try {
      res = await this.fetchFn(qs ? `${url}?${qs}` : url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        // The status is the signal; a slow or broken error body must not
        // mask it (429 stays 429) behind a timeout classification.
        // The detail reaches logs and Telegram alerts: strip control/format/bidi
        // characters and truncate on a code-point boundary, never mid-surrogate.
        const rawDetail = (await answerText(res, MAX_ERROR_BYTES, true).catch(() => ({ text: '', over: false }))).text;
        const detail = [...rawDetail.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d182}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, ' ')].slice(0, 200).join('');
        throw new XError(`X ${method} ${path} failed with ${res.status}: ${detail}`, res.status);
      }
      answer = await answerText(res, MAX_ANSWER_BYTES);
    } catch (error) {
      if (error instanceof XError) throw error;
      const ambiguous = method !== 'GET';
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new XError(`X ${method} ${path} timed out after 20s${ambiguous ? '; the request may already have been processed' : ''}`, 504, ambiguous);
      }
      throw new XError(
        `X ${method} ${path} failed before an answer was read${ambiguous ? '; the request may already have been processed' : ''}`,
        502,
        ambiguous,
      );
    }
    const ambiguous = method !== 'GET';
    if (answer.unreadable)
      throw new XError(`X ${method} ${path} answered in a body that cannot be read within ${MAX_ANSWER_BYTES} bytes${ambiguous ? '; the request may already have been processed' : ''}`, 502, ambiguous);
    if (answer.over)
      throw new XError(`X ${method} ${path} answered past ${MAX_ANSWER_BYTES} bytes${ambiguous ? '; the request may already have been processed' : ''}`, 502, ambiguous);
    if (!answer.text.trim())
      throw new XError(`X ${method} ${path} answered with an empty body${ambiguous ? '; the request may already have been processed' : ''}`, 502, ambiguous);
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.text) as unknown;
    } catch {
      throw new XError(`X ${method} ${path} answered with unreadable JSON`, 502, ambiguous);
    }
    // A valid-JSON null (or array/primitive) is not an answer shape any
    // caller can read: it must take the same ambiguous-502 path as a
    // missing id, not escape as a raw TypeError at r.data/r.includes.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new XError(`X ${method} ${path} answered with a non-object JSON body${ambiguous ? '; the request may already have been processed' : ''}`, 502, ambiguous);
    return parsed;
  }

  /** The mentions/search shape callers dereference, or the same 502 a non-object answer takes. */
  private mentionsBody(r: MentionsBody, path: string): MentionsBody {
    const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
    const bad =
      (r.data !== undefined && (!Array.isArray(r.data) || r.data.some((t) => !isObject(t)))) ||
      (r.includes !== undefined &&
        (!isObject(r.includes) ||
          (r.includes.users !== undefined && (!Array.isArray(r.includes.users) || r.includes.users.some((u) => !isObject(u))))));
    if (bad) throw new XError(`X GET ${path} answered with a malformed mentions body`, 502, false);
    return r;
  }

  async post(text: string, replyTo?: string): Promise<string> {
    const body: { text: string; reply?: { in_reply_to_tweet_id: string } } = { text };
    if (replyTo) body.reply = { in_reply_to_tweet_id: replyTo };
    const r = (await this.call('POST', '/2/tweets', {}, body)) as { data?: { id?: string } };
    // A 200 without an id may still have created the tweet: flag it
    // ambiguous like every other post-send failure, or a caller
    // trusting ambiguous === false retries into a double post.
    if (!r.data?.id) throw new XError('X POST /2/tweets returned no id; the request may already have been processed', 502, true);
    return r.data.id;
  }

  async delete(id: string): Promise<void> {
    await this.call('DELETE', `/2/tweets/${encodeURIComponent(id)}`);
  }

  async mentions(sinceId?: string): Promise<{ mentions: Mention[]; newestId?: string }> {
    const q: Record<string, string> = {
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: '100',
    };
    if (sinceId) q.since_id = sinceId;
    const r = this.mentionsBody((await this.call('GET', `/2/users/${encodeURIComponent(this.keys.userId)}/mentions`, q)) as MentionsBody, 'mentions');
    const handles = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
    const mentions = (r.data ?? []).map((t) => ({
      id: t.id,
      text: t.text,
      authorId: t.author_id,
      authorHandle: handles.get(t.author_id) ?? '',
      conversationId: t.conversation_id,
      createdAt: Date.parse(t.created_at),
    }));
    return { mentions, newestId: r.meta?.newest_id };
  }

  /**
   * Recent search (the last 7 days): original posts in English that match `query`, never a repost or a reply.
   * Ten posts at most, the endpoint's smallest page, since every returned post is charged as a read.
   */
  async search(query: string, sinceId?: string): Promise<{ posts: Mention[]; newestId?: string }> {
    const q: Record<string, string> = {
      query: `(${query}) -is:retweet -is:reply lang:en`,
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: '10',
    };
    if (sinceId) q.since_id = sinceId;
    const r = this.mentionsBody((await this.call('GET', '/2/tweets/search/recent', q)) as MentionsBody, 'search');
    const handles = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
    const posts = (r.data ?? []).map((t) => ({
      id: t.id,
      text: t.text,
      authorId: t.author_id,
      authorHandle: handles.get(t.author_id) ?? '',
      conversationId: t.conversation_id,
      createdAt: Date.parse(t.created_at),
    }));
    return { posts, newestId: r.meta?.newest_id };
  }
}
