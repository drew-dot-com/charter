import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oauth1Header, XClient, XError, costOf, X_PRICE_USD } from './x.js';

const keys = { consumerKey: 'ck', consumerSecret: 'cs', accessToken: 'at', accessSecret: 'as', userId: '42' };

function fake(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test('oauth1Header matches X documented example', () => {
  const h = oauth1Header(
    'POST',
    'https://api.twitter.com/1.1/statuses/update.json',
    { include_entities: 'true', status: 'Hello Ladies + Gentlemen, a signed OAuth request!' },
    {
      consumerKey: 'xvz1evFS4wEEPTGEFPHBog',
      consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
      accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
      accessSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
      userId: '1',
    },
    'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
    1318622958,
  );
  assert.ok(h.includes('oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"'), h);
});

test('post sends text and reply id and returns the new id', async () => {
  const { fn, calls } = fake(201, { data: { id: '99', text: 'hi' } });
  const id = await new XClient(keys, fn).post('hi', '7');
  assert.equal(id, '99');
  assert.equal(calls[0].url, 'https://api.x.com/2/tweets');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { text: 'hi', reply: { in_reply_to_tweet_id: '7' } });
  const headers = calls[0].init.headers as Record<string, string>;
  assert.match(headers.Authorization, /^OAuth /);
});

test('post without replyTo omits reply', async () => {
  const { fn, calls } = fake(201, { data: { id: '1' } });
  await new XClient(keys, fn).post('hi');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { text: 'hi' });
});

test('delete calls DELETE on the tweet', async () => {
  const { fn, calls } = fake(200, { data: { deleted: true } });
  await new XClient(keys, fn).delete('55');
  assert.equal(calls[0].url, 'https://api.x.com/2/tweets/55');
  assert.equal(calls[0].init.method, 'DELETE');
});

const mentionsBody = {
  data: [{ id: '10', text: '@c hello', author_id: 'a1', conversation_id: '9', created_at: '2026-11-24T10:00:00.000Z' }],
  includes: { users: [{ id: 'a1', username: 'alice' }] },
  meta: { newest_id: '10', result_count: 1 },
};

test('mentions maps author handle from includes.users and passes since_id', async () => {
  const { fn, calls } = fake(200, mentionsBody);
  const r = await new XClient(keys, fn).mentions('5');
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, '/2/users/42/mentions');
  assert.equal(u.searchParams.get('since_id'), '5');
  assert.equal(u.searchParams.get('max_results'), '100');
  assert.equal(u.searchParams.get('expansions'), 'author_id');
  assert.equal(u.searchParams.get('user.fields'), 'username');
  assert.equal(u.searchParams.get('tweet.fields'), 'conversation_id,created_at,author_id');
  assert.deepEqual(r.mentions[0], {
    id: '10', text: '@c hello', authorId: 'a1', authorHandle: 'alice', conversationId: '9',
    createdAt: Date.parse('2026-11-24T10:00:00.000Z'),
  });
});

test('mentions returns newestId from meta.newest_id, and empty is fine', async () => {
  const a = await new XClient(keys, fake(200, mentionsBody).fn).mentions();
  assert.equal(a.newestId, '10');
  const b = await new XClient(keys, fake(200, { meta: { result_count: 0 } }).fn).mentions();
  assert.deepEqual(b, { mentions: [], newestId: undefined });
});

test('a non-2xx answer throws XError with the status and no secrets', async () => {
  const { fn } = fake(429, { title: 'Too Many Requests' });
  await assert.rejects(new XClient(keys, fn).post('x'), (e: unknown) => {
    assert.ok(e instanceof XError);
    assert.equal(e.status, 429);
    assert.ok(!e.message.includes('OAuth'));
    assert.ok(!e.message.includes('oauth_signature'));
    return true;
  });
});

test('costOf counts a URL post at postWithUrl', () => {
  assert.equal(costOf('post', { hasUrl: true }), X_PRICE_USD.postWithUrl);
  assert.equal(costOf('post', {}), X_PRICE_USD.post);
  assert.equal(costOf('read', { count: 3 }), 3 * X_PRICE_USD.readPost);
});

test('search asks recent search for original English posts and maps them like mentions', async () => {
  const seen: string[] = [];
  const fetchFn = (async (url: string | URL) => {
    seen.push(String(url));
    return new Response(JSON.stringify({
      data: [{ id: '7', text: 'where do I host my agent', author_id: 'u1', conversation_id: '7', created_at: '2026-11-26T10:00:00.000Z' }],
      includes: { users: [{ id: 'u1', username: 'ada' }] },
      meta: { newest_id: '7' },
    }), { status: 200 });
  }) as typeof fetch;
  const x = new XClient({ consumerKey: 'k', consumerSecret: 's', accessToken: 't', accessSecret: 'u', userId: '1' }, fetchFn);
  const r = await x.search('host my agent', '5');
  const u = new URL(seen[0]!);
  assert.equal(u.pathname, '/2/tweets/search/recent');
  assert.equal(u.searchParams.get('query'), '(host my agent) -is:retweet -is:reply lang:en');
  assert.equal(u.searchParams.get('since_id'), '5');
  assert.equal(u.searchParams.get('max_results'), '10');
  assert.deepEqual(r, { posts: [{ id: '7', text: 'where do I host my agent', authorId: 'u1', authorHandle: 'ada', conversationId: '7', createdAt: Date.parse('2026-11-26T10:00:00.000Z') }], newestId: '7' });
});

test('an endless X answer is stopped at the cap instead of buffered whole, and an endless error keeps only its head', async () => {
  const endless = (flag: { cancelled?: boolean }, status = 200) =>
    (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          type: 'bytes',
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(' '.repeat(16 * 1024)));
          },
          cancel() {
            flag.cancelled = true;
          },
        }),
        { status },
      )) as unknown as typeof fetch;
  const okFlag: { cancelled?: boolean } = {};
  await assert.rejects(new XClient(keys, endless(okFlag)).post('hi'), (e: unknown) => e instanceof XError && e.status === 502);
  assert.equal(okFlag.cancelled, true, 'the reader is cancelled once the cap is crossed');
  const errFlag: { cancelled?: boolean } = {};
  await assert.rejects(
    new XClient(keys, endless(errFlag, 500)).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 500 && e.message.length < 300,
  );
  assert.equal(errFlag.cancelled, true, 'an error body is stopped too, not read whole for 200 characters');
  const declared = (async () =>
    new Response(JSON.stringify({ data: { id: '1' } }), { headers: { 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, declared).post('hi'), (e: unknown) => e instanceof XError && e.status === 502);
  const respelled = (async () =>
    new Response(JSON.stringify({ data: { id: '1' } }), { headers: { 'content-length': String(64 * 1024 * 1024), 'content-encoding': 'Identity' } })) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, respelled).post('hi'), (e: unknown) => e instanceof XError && e.status === 502);
  const hangingDeclared = (async () =>
    new Response(new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => undefined) }), {
      headers: { 'content-length': String(64 * 1024 * 1024) },
    })) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, hangingDeclared).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 502,
    'a hanging cancel on the declared-length refusal does not hang the call',
  );
  const nonByobFlag: { cancelled?: boolean; pulled?: boolean } = {};
  const nonByob = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: (options?: unknown) => {
        if (options !== undefined) throw new TypeError('BYOB not supported');
        return {
          read: async () => { nonByobFlag.pulled = true; return { done: false, value: new Uint8Array(8 * 1024 * 1024) }; },
          cancel: async () => { nonByobFlag.cancelled = true; },
          releaseLock: () => undefined,
        };
      },
      cancel: async () => { nonByobFlag.cancelled = true; },
    },
  })) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, nonByob).post('hi'), (e: unknown) => e instanceof XError && e.status === 502 && /cannot be read within/.test(e.message));
  assert.equal(nonByobFlag.cancelled, true, 'a non-BYOB body is cancelled unread');
  assert.equal(nonByobFlag.pulled, undefined, 'no chunk is pulled whole before its length is counted');
});

test('a GET answer past the cap does not claim the request may already have been processed', async () => {
  const declared = (async () =>
    new Response(JSON.stringify({ data: [] }), { headers: { 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, declared).mentions(),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === false && !/may already have been processed/.test(e.message),
  );
});

test('a timed-out X answer is an XError with status 504, not a raw TimeoutError', async () => {
  const timeout = () => new DOMException('The operation timed out', 'TimeoutError');
  const fetchTimesOut = (async () => { throw timeout(); }) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, fetchTimesOut).post('hi'), (e: unknown) => e instanceof XError && e.status === 504);
  const forged = (async () =>
    new Response('bad\n\u001b[31mRED ' + 'x'.repeat(185) + '\u{1f600}tail', { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, forged).post('hi'), (e: unknown) => {
    if (!(e instanceof XError) || e.status !== 500) return false;
    return !/[\u0000-\u001f\u007f-\u009f]/.test(e.message) && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(e.message);
  });
  const bodyTimesOut = (async () =>
    new Response(new ReadableStream<Uint8Array>({ type: 'bytes', pull(controller) { controller.error(timeout()); } }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(new XClient(keys, bodyTimesOut).post('hi'), (e: unknown) => e instanceof XError && e.status === 504);
});

test('a transport failure and an empty X answer are XErrors, flagged ambiguous for a mutating call', async () => {
  const transport = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, transport).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === true,
    'a non-timeout transport failure is wrapped, not raw',
  );
  const empty = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, empty).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === true && /empty body/.test(e.message),
    'an empty success body is named, not a bare JSON parse failure',
  );
  const timeout = (async () => { throw new DOMException('The operation timed out', 'TimeoutError'); }) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, timeout).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 504 && e.ambiguous === true,
  );
  const noId = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, noId).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === true && /returned no id/.test(e.message),
    'a 200 without an id may still have created the tweet, so it is ambiguous',
  );
});

test('a null X answer is an ambiguous 502 XError, not a raw TypeError', async () => {
  const nullAnswer = (async () => new Response('null', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(
    new XClient(keys, nullAnswer).post('hi'),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === true,
  );
  await assert.rejects(
    new XClient(keys, nullAnswer).mentions(),
    (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === false,
  );
});

test('a malformed mentions shape is a 502 XError, not a raw TypeError', async () => {
  for (const body of ['{"data":{}}', '{"includes":{"users":{}}}', '{"data":[null]}', '{"includes":{"users":[null]}}']) {
    const answer = (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    await assert.rejects(
      new XClient(keys, answer).mentions(),
      (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === false,
      body,
    );
    await assert.rejects(
      new XClient(keys, answer).search('hi'),
      (e: unknown) => e instanceof XError && e.status === 502 && e.ambiguous === false,
      body,
    );
  }
});
