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

/** Posts per page on each paged read: the mentions endpoint's largest page, recent search's smallest. */
export const X_PAGE = { mentions: 100, search: 10 } as const;
/** Safety bound on pages followed in one read, whatever budget the caller allows. */
export const X_MAX_PAGES = { mentions: 10, search: 20 } as const;

/**
 * One paged read, whole. `truncated` is true when the page bound stopped the read while X still
 * offered a next page (or offered the same page again): the posts returned are then the newest
 * slice only, older posts since the cursor were never returned, and the caller must not move its
 * cursor past them.
 */
export interface PagedRead {
  posts: Mention[];
  newestId?: string;
  truncated: boolean;
  /** The next page's token when `truncated` stopped at the bound: pass it back to continue paging older. */
  nextToken?: string;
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
   * The one paged read behind mentions and search. X answers newest first, one page at a time, and
   * offers the next (older) page as `meta.next_token`; following it is the only way the posts past
   * the first page are ever returned, since the caller's cursor ends at the newest id. Pages are
   * followed until X offers no next page, up to `maxPages` (the caller's read budget, at least one
   * page) and the safety bound. A post returned twice across a page seam is kept once.
   */
  private async readPages(path: string, query: Record<string, string>, maxPages: number, startToken?: string): Promise<PagedRead> {
    const bound = Math.max(1, Math.floor(maxPages) || 1);
    const byId = new Map<string, Mention>();
    const seenTokens = new Set<string>(startToken ? [startToken] : []);
    let newestId: string | undefined;
    let token: string | undefined = startToken;
    let truncated = false;
    let nextToken: string | undefined;
    for (let page = 0; page < bound; page++) {
      const q = token ? { ...query, pagination_token: token } : query;
      const r = (await this.call('GET', path, q)) as MentionsBody;
      if (page === 0 && !startToken) newestId = r.meta?.newest_id;
      const handles = new Map((r.includes?.users ?? []).map((u) => [u.id, u.username]));
      for (const t of r.data ?? []) {
        if (!byId.has(t.id)) {
          byId.set(t.id, {
            id: t.id,
            text: t.text,
            authorId: t.author_id,
            authorHandle: handles.get(t.author_id) ?? '',
            conversationId: t.conversation_id,
            createdAt: Date.parse(t.created_at),
          });
        }
      }
      token = r.meta?.next_token;
      if (!token) break;
      if (seenTokens.has(token)) {
        // X offered a page already read: following it would loop, and what lies past it is unread.
        truncated = true;
        break;
      }
      seenTokens.add(token);
      if (page === bound - 1) {
        truncated = true;
        nextToken = token;
      }
    }
    return { posts: [...byId.values()], newestId, truncated, nextToken };
  }

  async mentions(sinceId?: string, maxPages: number = X_MAX_PAGES.mentions, startToken?: string): Promise<{ mentions: Mention[]; newestId?: string; truncated: boolean; nextToken?: string }> {
    const q: Record<string, string> = {
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: String(X_PAGE.mentions),
    };
    if (sinceId) q.since_id = sinceId;
    const r = await this.readPages(`/2/users/${encodeURIComponent(this.keys.userId)}/mentions`, q, Math.min(maxPages, X_MAX_PAGES.mentions), startToken);
    return { mentions: r.posts, newestId: r.newestId, truncated: r.truncated, nextToken: r.nextToken };
  }

  /**
   * Recent search (the last 7 days): original posts in English that match `query`, never a repost or a reply.
   * Ten posts a page, the endpoint's smallest, since every returned post is charged as a read; pages are
   * followed up to the caller's `maxPages` read budget, so a busy query's older posts are returned too.
   */
  async search(query: string, sinceId?: string, maxPages: number = X_MAX_PAGES.search, startToken?: string): Promise<PagedRead> {
    const q: Record<string, string> = {
      query: `(${query}) -is:retweet -is:reply lang:en`,
      'tweet.fields': 'conversation_id,created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
      max_results: String(X_PAGE.search),
    };
    if (sinceId) q.since_id = sinceId;
    return this.readPages('/2/tweets/search/recent', q, Math.min(maxPages, X_MAX_PAGES.search), startToken);
  }
}
