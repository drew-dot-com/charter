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
  constructor(message: string, readonly status: number) {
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

interface MentionsBody {
  data?: { id: string; text: string; author_id: string; conversation_id: string; created_at: string }[];
  includes?: { users?: { id: string; username: string }[] };
  meta?: { newest_id?: string; next_token?: string };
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
    const res = await this.fetchFn(qs ? `${url}?${qs}` : url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new XError(`X ${method} ${path} failed with ${res.status}: ${detail}`, res.status);
    }
    return res.json();
  }

  async post(text: string, replyTo?: string): Promise<string> {
    const body: { text: string; reply?: { in_reply_to_tweet_id: string } } = { text };
    if (replyTo) body.reply = { in_reply_to_tweet_id: replyTo };
    const r = (await this.call('POST', '/2/tweets', {}, body)) as { data?: { id?: string } };
    if (!r.data?.id) throw new XError('X POST /2/tweets returned no id', 502);
    return r.data.id;
  }

  async delete(id: string): Promise<void> {
    await this.call('DELETE', `/2/tweets/${encodeURIComponent(id)}`);
  }

  /**
   * One newest-first list, paged to a bound. A page is not the whole list: `meta.next_token` is followed
   * until it runs out or `maxPages` pages were read (every returned post is charged as a read, so the bound
   * is the caller's budget). `complete` is false when the bound was hit with older posts still unread, so a
   * caller never mistakes the pages it got for everything since its cursor. Pages can overlap as new posts
   * arrive, so posts are kept once, by id.
   */
  private async paged(
    path: string,
    q: Record<string, string>,
    maxPages: number,
  ): Promise<{ posts: Mention[]; newestId?: string; complete: boolean }> {
    const posts: Mention[] = [];
    const seen = new Set<string>();
    const tokens = new Set<string>();
    let newestId: string | undefined;
    let token: string | undefined;
    // A budget that buys no pages buys none: flooring at one would spend reads past the caller's cap.
    const bound = Math.floor(maxPages);
    if (!(bound > 0)) return { posts, newestId, complete: false };
    for (let page = 0; page < bound; page++) {
      const query = token ? { ...q, pagination_token: token } : q;
      const r = (await this.call('GET', path, query)) as MentionsBody;
      if (page === 0) newestId = r.meta?.newest_id;
      const handles = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
      for (const t of r.data ?? []) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        posts.push({
          id: t.id,
          text: t.text,
          authorId: t.author_id,
          authorHandle: handles.get(t.author_id) ?? '',
          conversationId: t.conversation_id,
          createdAt: Date.parse(t.created_at),
        });
      }
      token = r.meta?.next_token;
      if (!token) return { posts, newestId, complete: true };
      if (tokens.has(token)) break; // a token that repeats would page forever; the read is not complete
      tokens.add(token);
    }
    return { posts, newestId, complete: false };
  }

  async mentions(sinceId?: string): Promise<{ mentions: Mention[]; newestId?: string; complete?: boolean }> {
    const q: Record<string, string> = {
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: '100',
    };
    if (sinceId) q.since_id = sinceId;
    // Five pages: a burst or a pause that piled up more than one page is read whole, oldest included,
    // instead of the cursor jumping past the oldest mentions (opt-ins among them) unread.
    const r = await this.paged(`/2/users/${encodeURIComponent(this.keys.userId)}/mentions`, q, 5);
    return { mentions: r.posts, newestId: r.newestId, complete: r.complete };
  }

  /**
   * Recent search (the last 7 days): original posts in English that match `query`, never a repost or a reply.
   * Ten posts a page, the endpoint's smallest page, since every returned post is charged as a read;
   * `maxPages` bounds how many pages one search may buy.
   */
  async search(
    query: string,
    sinceId?: string,
    maxPages = 5,
  ): Promise<{ posts: Mention[]; newestId?: string; complete?: boolean }> {
    const q: Record<string, string> = {
      query: `(${query}) -is:retweet -is:reply lang:en`,
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: '10',
    };
    if (sinceId) q.since_id = sinceId;
    // Paged like mentions: more than one page since the cursor is read whole (within the caller's page
    // bound, which is its read budget), not jumped past.
    return this.paged('/2/tweets/search/recent', q, maxPages);
  }
}
