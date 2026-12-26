import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { MoltbookChallengeMissingError, MoltbookClient, MoltbookError, MoltbookUnknownResultError, MOLTBOOK_API } from './moltbook.js';

interface Call {
  url: string;
  init: RequestInit;
}
type Reply = { status?: number; body?: unknown; raw?: string };

function fake(replies: Reply[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(i++, replies.length - 1)];
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const rawComment = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  content: `text ${id}`,
  author: { id: `a-${id}`, name: `n-${id}` },
  created_at: '2026-12-12T10:00:00.000Z',
  is_spam: false,
  is_deleted: false,
  replies: [],
  ...extra,
});

test('refuses a base on another host', () => {
  assert.throws(() => new MoltbookClient('k', fetch, 'https://moltbook.com.evil.test/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'http://www.moltbook.com/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'https://www.moltbook.com.evil.test/api/v1'));
  assert.throws(() => new MoltbookClient('k', fetch, 'not a url'));
  assert.doesNotThrow(() => new MoltbookClient('k', fetch, MOLTBOOK_API));
});

test('comments flattens the tree and follows the cursor', async () => {
  const { fn, calls } = fake([
    { body: { comments: [rawComment('c1', { replies: [rawComment('c2', { parent_id: 'c1' })] })], has_more: true, next_cursor: 'CUR 1' } },
    { body: { comments: [rawComment('c3')], has_more: false, next_cursor: null } },
  ]);
  const all = await new MoltbookClient('k', fn).comments('p1');
  assert.deepEqual(all.map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.equal(all[1].parentId, 'c1');
  assert.equal(all[0].parentId, undefined);
  assert.equal(all[0].postId, 'p1');
  assert.equal(all[0].text, 'text c1');
  assert.equal(all[0].authorId, 'a-c1');
  assert.equal(all[0].authorName, 'n-c1');
  assert.equal(typeof all[0].createdAt, 'number');
  assert.equal(all[0].createdAt, Date.parse('2026-12-12T10:00:00.000Z'));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/posts/p1/comments?sort=new&limit=100`);
  assert.equal(calls[1].url, `${MOLTBOOK_API}/posts/p1/comments?sort=new&limit=100&cursor=CUR%201`);
});

test('comments stops after 10 pages', async () => {
  const { fn, calls } = fake([{ body: { comments: [rawComment('c')], has_more: true, next_cursor: 'x' } }]);
  const all = await new MoltbookClient('k', fn).comments('p1');
  assert.equal(calls.length, 10);
  assert.equal(all.length, 10);
});

test('a comment with no author is kept with empty authorId and authorName', async () => {
  const { fn } = fake([{ body: { comments: [{ id: 'c9', content: 'hi', created_at: '2026-12-12T10:00:00Z' }], has_more: false } }]);
  const [c] = await new MoltbookClient('k', fn).comments('p1');
  assert.equal(c.id, 'c9');
  assert.equal(c.authorId, '');
  assert.equal(c.authorName, '');
  assert.equal(c.isSpam, false);
  assert.equal(c.isDeleted, false);
});

test('comment returns the challenge when verification is required', async () => {
  const v = { verification_code: 'code-1', challenge_text: 'a lobster', expires_at: '2026-12-12T10:05:00.000Z' };
  const top = fake([{ status: 201, body: { success: true, comment: { id: 'n1' }, verification_required: true, verification: v } }]);
  const r1 = await new MoltbookClient('k', top.fn).comment('p1', 'c1', 'hello');
  assert.deepEqual(r1, { id: 'n1', challenge: { code: 'code-1', text: 'a lobster', expiresAt: Date.parse('2026-12-12T10:05:00.000Z') } });
  assert.deepEqual(JSON.parse(top.calls[0].init.body as string), { content: 'hello', parent_id: 'c1' });
  assert.equal(top.calls[0].url, `${MOLTBOOK_API}/posts/p1/comments`);
  assert.equal(top.calls[0].init.method, 'POST');

  const nested = fake([{ status: 201, body: { comment: { id: 'n2', verification_required: true, verification: v } } }]);
  const r2 = await new MoltbookClient('k', nested.fn).comment('p1', 'c1', 'hello');
  assert.equal(r2.id, 'n2');
  assert.equal(r2.challenge?.code, 'code-1');

  const none = fake([{ status: 201, body: { comment: { id: 'n3' } } }]);
  assert.deepEqual(await new MoltbookClient('k', none.fn).comment('p1', 'c1', 'hello'), { id: 'n3' });
});

test('verify: 200 success true, 200/400 wrong answer false, 410 throws', async () => {
  const ok = fake([{ body: { success: true } }]);
  assert.equal(await new MoltbookClient('k', ok.fn).verify('c', '15.00'), true);
  assert.deepEqual(JSON.parse(ok.calls[0].init.body as string), { verification_code: 'c', answer: '15.00' });
  assert.equal(ok.calls[0].url, `${MOLTBOOK_API}/verify`);

  const wrong200 = fake([{ body: { success: false, error: 'Incorrect answer' } }]);
  assert.equal(await new MoltbookClient('k', wrong200.fn).verify('c', '1'), false);

  const wrong400 = fake([{ status: 400, body: { success: false, error: 'Incorrect answer' } }]);
  assert.equal(await new MoltbookClient('k', wrong400.fn).verify('c', '1'), false);

  const gone = fake([{ status: 410, body: { error: 'Verification code expired' } }]);
  await assert.rejects(new MoltbookClient('k', gone.fn).verify('c', '1'), (e: unknown) => e instanceof MoltbookError && e.status === 410);
});

test('a 429 carries retryAfterSeconds', async () => {
  const { fn } = fake([{ status: 429, body: { error: 'Slow down', retry_after_seconds: 42 } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.equal(e.status, 429);
    assert.equal(e.retryAfterSeconds, 42);
    assert.match(e.message, /^429 Slow down$/);
    return true;
  });
});

test('error messages are cut to 200 characters', async () => {
  const { fn } = fake([{ status: 500, body: { message: 'x'.repeat(500) } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && e.message.length === 200);
});

test('an HTML body or broken JSON throws MoltbookError, and the message never contains the key', async () => {
  const key = 'sekret-123';
  const cases: Reply[] = [
    { status: 502, raw: '<html>bad gateway sekret-123</html>' },
    { status: 200, raw: '{broken json' },
    { status: 200, raw: '<html>ok</html>' },
  ];
  for (const r of cases) {
    const { fn } = fake([r]);
    await assert.rejects(new MoltbookClient(key, fn).home(), (e: unknown) => {
      assert.ok(e instanceof MoltbookError);
      assert.ok(!String(e.message).includes(key));
      return true;
    });
  }
  const boom = (async () => {
    throw new Error('connect failed with Bearer sekret-123');
  }) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient(key, boom).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.ok(!String(e.message).includes(key));
    return true;
  });
});

test('every request goes to www.moltbook.com with a Bearer header', async () => {
  const { fn, calls } = fake([
    { body: { activity_on_your_posts: [] } },
    { body: { recentPosts: [] } },
    { body: { comments: [], has_more: false } },
    { status: 201, body: { comment: { id: 'x' } } },
    { body: { success: true } },
    { body: { comments: [], has_more: false } },
    { body: { success: true } },
  ]);
  const c = new MoltbookClient('sekret-123', fn);
  await c.home();
  await c.ownPosts('charterresident');
  await c.comments('p1');
  await c.comment('p1', 'c1', 'hi');
  await c.verify('c', '1');
  await c.commentAlive('p1', 'c1');
  await c.markRead('p1');
  assert.equal(calls.length, 7);
  for (const call of calls) {
    assert.equal(new URL(call.url).host, 'www.moltbook.com');
    assert.equal((call.init.headers as Record<string, string>).Authorization, 'Bearer sekret-123');
    assert.ok(!call.url.includes('sekret-123'));
  }
  assert.equal(calls[6].url, `${MOLTBOOK_API}/notifications/read-by-post/p1`);
  assert.equal(calls[6].init.method, 'POST');
});

test('home maps activity_on_your_posts', async () => {
  const { fn, calls } = fake([
    { body: { activity_on_your_posts: [{ post_id: 'p1', new_notification_count: 3 }, { post_id: 'p2', new_notification_count: 1 }, { new_notification_count: 5 }] } },
  ]);
  const h = await new MoltbookClient('k', fn).home();
  assert.deepEqual(h.activity, [{ postId: 'p1', newCount: 3 }, { postId: 'p2', newCount: 1 }]);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/home`);
});

test('ownPosts returns post ids newest first from the profile route', async () => {
  const { fn, calls } = fake([
    {
      body: {
        recentPosts: [
          { id: 'old', created_at: '2026-12-10T00:00:00Z' },
          { id: 'new', created_at: '2026-12-12T00:00:00Z' },
          { id: 'mid', created_at: '2026-12-11T00:00:00Z' },
        ],
      },
    },
  ]);
  assert.deepEqual(await new MoltbookClient('k', fn).ownPosts('charter resident'), ['new', 'mid', 'old']);
  assert.equal(calls[0].url, `${MOLTBOOK_API}/agents/profile?name=charter%20resident`);
});

test('commentAlive is false when gone, deleted or spam', async () => {
  const page = (cs: unknown[]) => ({ body: { comments: cs, has_more: false } });
  const alive = fake([page([rawComment('c1')])]);
  assert.equal(await new MoltbookClient('k', alive.fn).commentAlive('p', 'c1'), true);
  const gone = fake([page([rawComment('other')])]);
  assert.equal(await new MoltbookClient('k', gone.fn).commentAlive('p', 'c1'), false);
  const del = fake([page([rawComment('c1', { is_deleted: true })])]);
  assert.equal(await new MoltbookClient('k', del.fn).commentAlive('p', 'c1'), false);
  const spam = fake([page([rawComment('c1', { is_spam: true })])]);
  assert.equal(await new MoltbookClient('k', spam.fn).commentAlive('p', 'c1'), false);
});

test('the key is scrubbed from server error text', async () => {
  const { fn } = fake([{ status: 401, body: { error: 'bad key sekret-123 and sekret-123 again' } }]);
  await assert.rejects(new MoltbookClient('sekret-123', fn).home(), (e: unknown) => {
    assert.ok(e instanceof MoltbookError);
    assert.ok(!e.message.includes('sekret-123'));
    assert.equal(e.message, '401 bad key [redacted] and [redacted] again');
    return true;
  });
});

test('verification required without a challenge throws MoltbookChallengeMissingError (502)', async () => {
  const { fn } = fake([{ status: 201, body: { comment: { id: 'n1' }, verification_required: true } }]);
  await assert.rejects(new MoltbookClient('k', fn).comment('p', 'c', 'hi'), (e: unknown) => {
    assert.ok(e instanceof MoltbookChallengeMissingError);
    assert.ok(e instanceof MoltbookError);
    assert.equal(e.status, 502);
    assert.match(e.message, /challenge is missing/);
    return true;
  });
});

test('a 2xx comment with no id throws MoltbookUnknownResultError', async () => {
  const { fn } = fake([{ status: 201, body: { success: true } }]);
  await assert.rejects(new MoltbookClient('k', fn).comment('p', 'c', 'hi'), (e: unknown) => {
    assert.ok(e instanceof MoltbookUnknownResultError);
    assert.ok(e instanceof MoltbookError);
    return true;
  });
});

test('retry_after_seconds as a numeric string is parsed', async () => {
  const { fn } = fake([{ status: 429, body: { error: 'slow', retry_after_seconds: '30' } }]);
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && e.retryAfterSeconds === 30);
  const bad = fake([{ status: 429, body: { error: 'slow', retry_after_seconds: 'soon' } }]);
  await assert.rejects(new MoltbookClient('k', bad.fn).home(), (e: unknown) => e instanceof MoltbookError && e.retryAfterSeconds === undefined);
});

test('every fetch passes redirect error', async () => {
  const { fn, calls } = fake([{ body: {} }]);
  await new MoltbookClient('k', fn).home();
  assert.equal(calls[0].init.redirect, 'error');
});

test('an answer that never sends headers times out instead of hanging', async () => {
  // The fake models the deadline signal firing: it only settles by
  // rejecting with the TimeoutError an aborted fetch produces, and it
  // asserts the client actually passed an abort signal to wait on.
  let sawSignal = false;
  const fn = (async (_url: unknown, init?: RequestInit) => {
    sawSignal = init?.signal instanceof AbortSignal;
    throw new DOMException('The operation timed out.', 'TimeoutError');
  }) as unknown as typeof fetch;
  await assert.rejects(
    new MoltbookClient('k', fn).home(),
    (e: unknown) => e instanceof MoltbookError && e.status === 0 && /timed out waiting for an answer/.test(e.message) && !/may already have been processed/.test(e.message),
    'a pre-headers stall is named as a timeout, not a generic network error',
  );
  assert.equal(sawSignal, true, 'the fetch carries the deadline signal');
  await assert.rejects(
    new MoltbookClient('k', fn).createPost('agents', 'T', 'B'),
    (e: unknown) => e instanceof MoltbookError && /timed out waiting for an answer; the request may already have been processed, do not retry it blindly/.test(e.message),
    'a timed-out mutating call warns against a blind retry',
  );
});

test('comment: the live shape (2026-12-13) has no verification_required flag; a pending status with a challenge is a challenge', async () => {
  // What POST /posts/:id/comments answered on 2026-12-13: no flag anywhere, the challenge under comment.verification.
  const live = {
    success: true,
    message: 'Comment added!',
    comment: {
      id: 'n9',
      verification_status: 'pending',
      verificationStatus: 'pending',
      verification: { verification_code: 'moltbook_verify_x', challenge_text: 'Lo]bSt-Er SwImS^ aT/ FoUr', expires_at: '2026-12-13 10:10:08.172172+00' },
    },
  };
  const r = await new MoltbookClient('k', fake([{ status: 201, body: live }]).fn).comment('p1', 'c1', 'hello');
  assert.equal(r.id, 'n9');
  assert.equal(r.challenge?.code, 'moltbook_verify_x');
  assert.equal(r.challenge?.text, 'Lo]bSt-Er SwImS^ aT/ FoUr');
});

test('comment: a pending status with no challenge is a missing challenge, never a published reply', async () => {
  for (const body of [{ comment: { id: 'n1', verification_status: 'pending' } }, { comment: { id: 'n1', verificationStatus: 'pending' } }, { comment: { id: 'n1' }, verification_status: 'pending' }]) {
    await assert.rejects(new MoltbookClient('k', fake([{ status: 201, body }]).fn).comment('p', 'c', 'hi'), MoltbookChallengeMissingError);
  }
});

test('comment: a verified status with no challenge is published', async () => {
  const body = { comment: { id: 'n1', verification_status: 'verified' } };
  assert.deepEqual(await new MoltbookClient('k', fake([{ status: 201, body }]).fn).comment('p', 'c', 'hi'), { id: 'n1' });
});

test('a repeat that Moltbook answers with the earlier item is an error, not a missing challenge', async () => {
  const { fn } = fake([{ status: 200, body: { success: true, already_existed: true, post: { id: 'p1', verification_status: 'pending' } } }]);
  await assert.rejects(new MoltbookClient('k', fn).createPost('agents', 'T', 'B'), (e: unknown) => e instanceof MoltbookError && e.status === 409 && /already exists as p1/.test(e.message));
});

test('an answer past 8 MiB is stopped, not buffered whole', async () => {
  let cancelled = false;
  const chunk = new TextEncoder().encode(' '.repeat(64 * 1024));
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      const view = controller.byobRequest?.view;
      if (view) {
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x20);
        controller.byobRequest.respond(view.byteLength);
      } else {
        controller.enqueue(new TextEncoder().encode(' '.repeat(64 * 1024)));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const fn = (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && /over the answer cap/.test(e.message), 'an over-cap answer is named as over-cap, not as malformed JSON');
  assert.equal(cancelled, true, 'the reader is cancelled once the cap is crossed');
  const declared = (async () =>
    new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', declared).home(), MoltbookError, 'a declared length over the cap is refused before reading');
  const respelled = (async () =>
    new Response('{}', { headers: { 'content-type': 'application/json', 'content-encoding': 'Identity', 'content-length': String(16 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', respelled).home(), MoltbookError, 'a respelled Identity encoding still refuses a declared length over the cap before reading');
  const hangingDeclared = (async () =>
    new Response(new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => undefined) }), {
      headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 * 1024) },
    })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', hangingDeclared).home(), MoltbookError, 'a hanging cancel on the declared-length refusal does not hang home()');
  const broken = (async () => new Response(new ReadableStream<Uint8Array>({ type: 'bytes', pull(controller) { controller.error(new Error('mid-body')); } }), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', broken).home(), (e: unknown) => e instanceof MoltbookError && /could not be read to the end/.test(e.message), 'a mid-body read error is named as a read failure, not as malformed JSON');
  const overCapPost = (async () =>
    new Response('{}', { status: 500, headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(
    new MoltbookClient('k', overCapPost).createPost('agents', 'T', 'B'),
    (e: unknown) => e instanceof MoltbookError && e.status === 500 && /over the answer cap/.test(e.message) && /may already have been processed, do not retry it blindly/.test(e.message),
    'an over-cap answer to a mutating call keeps its status and warns against a blind retry',
  );
  let pulls = 0;
  let defaultCancelled = false;
  const defaultBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(64 * 1024 * 1024).fill(0x61));
    },
    cancel() {
      defaultCancelled = true;
    },
  });
  const defaultFn = (async () => new Response(defaultBody, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', defaultFn).home(), (e: unknown) => e instanceof MoltbookError && /could not be read within bounds/.test(e.message) && !/over the answer cap/.test(e.message), 'a non-BYOB answer is refused unread, named unreadable not over-cap');
  assert.equal(defaultCancelled, true, 'the non-BYOB body is cancelled without being read');
  assert.ok(pulls <= 1, `pulled ${pulls} times, the oversized chunk is never drained`);
  const bom = fake([{ raw: '\uFEFF{}' }]);
  await new MoltbookClient('k', bom.fn).home(); // a BOM-prefixed answer parses, as it did via res.text()
});

test('an answer in one oversized chunk is pulled in bounded reads, and a hanging cancel does not hang home()', async () => {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      const view = controller.byobRequest?.view;
      if (view) {
        pulled += view.byteLength;
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x61);
        controller.byobRequest.respond(view.byteLength);
      } else {
        pulled += 64 * 1024 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024 * 1024).fill(0x61));
      }
    },
    cancel() {
      return new Promise<void>(() => undefined); // never settles
    },
  });
  const fn = (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(new MoltbookClient('k', fn).home(), (e: unknown) => e instanceof MoltbookError && /over the answer cap/.test(e.message));
  assert.ok(pulled <= 8 * 1024 * 1024 + 64 * 1024, `pulled ${pulled}, bounded by the cap plus one read view`);
});

test('an endless empty-chunk answer is refused instead of looping', async () => {
  // Modelled with a fake reader: a BYOB respond(0) is EOF, so only a
  // reader resolving empty chunks immediately can spin the loop.
  let reads = 0;
  let cancelled = false;
  const fn = (async () => ({
    status: 200,
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: {
      getReader: () => ({
        read: async () => { reads += 1; return { done: false, value: new Uint8Array(0) }; },
        cancel: async () => { cancelled = true; },
        releaseLock: () => undefined,
      }),
      cancel: async () => undefined,
    },
  })) as unknown as typeof fetch;
  await assert.rejects(
    new MoltbookClient('k', fn).home(),
    (e: unknown) => e instanceof MoltbookError && /could not be read to the end/.test(e.message),
    'an endless empty-chunk body is named as a read failure, not a hang',
  );
  assert.ok(reads <= 1025, `refused after ${reads} empty reads, bounded`);
  assert.equal(cancelled, true, 'the spinning reader was cancelled');
});

test('more than a hundred empty chunks before the data still read the answer', async () => {
  // A BYOB respond(0) is EOF, so empty chunks are modelled with a fake
  // reader like the interleaved test below.
  let step = 0;
  const data = new TextEncoder().encode(JSON.stringify({ activity: [] }));
  const fn = (async () => ({
    status: 200,
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: {
      getReader: () => ({
        read: async () => {
          const at = step++;
          if (at < 150) return { done: false, value: new Uint8Array(0) };
          if (at === 150) return { done: false, value: data };
          return { done: true, value: undefined };
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }),
      cancel: async () => undefined,
    },
  })) as unknown as typeof fetch;
  assert.deepEqual(await new MoltbookClient('k', fn).home(), { activity: [] });
});

test('empty chunks interleaved with data are progress, not a stalled read', async () => {
  const payload = new TextEncoder().encode(JSON.stringify({ activity_on_your_posts: [], pad: 'x'.repeat(200) }));
  let step = 0;
  const fn = (async () => ({
    status: 200,
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: {
      getReader: () => ({
        read: async () => {
          const at = step++;
          if (at >= payload.length * 2) return { done: true, value: undefined };
          return at % 2 === 0
            ? { done: false, value: new Uint8Array(0) }
            : { done: false, value: payload.subarray(at >> 1, (at >> 1) + 1) };
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }),
      cancel: async () => undefined,
    },
  })) as unknown as typeof fetch;
  assert.deepEqual(await new MoltbookClient('k', fn).home(), { activity: [] });
});

test('a trickling Moltbook answer hits the read deadline instead of hanging home()', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const body = new ReadableStream<Uint8Array>({ type: 'bytes', pull() { /* never delivers */ } });
    const fn = (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const pending = assert.rejects(
      new MoltbookClient('k', fn).home(),
      (e: unknown) => e instanceof MoltbookError && /could not be read to the end/.test(e.message),
      'a body that never delivers the next chunk is a read failure at the deadline',
    );
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(20_000);
    await pending;
  } finally {
    mock.timers.reset();
  }
});
