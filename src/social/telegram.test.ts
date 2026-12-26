import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from './state.js';
import { XError } from './x.js';
import { handleCommand, runBot, telegramClient, COMMAND_MAX_AGE_MS, HEARTBEAT_MAX_AGE_MS, type Telegram } from './telegram.js';

const NOW = Date.UTC(2026, 10, 24, 12);
const store = (): StateStore => new StateStore(join(mkdtempSync(join(tmpdir(), 'social-tg-')), 'state.json'), () => NOW);
const secs = (agoMs: number): number => Math.floor((NOW - agoMs) / 1000);

function deps(state: StateStore, deleted: string[] = [], fail?: Error) {
  return {
    state,
    chatId: '42',
    now: NOW,
    status: () => 'all quiet',
    x: {
      delete: async (id: string) => {
        if (fail) throw fail;
        deleted.push(id);
      },
    },
  };
}

test('constants', () => {
  assert.equal(COMMAND_MAX_AGE_MS, 600_000);
  assert.equal(HEARTBEAT_MAX_AGE_MS, 900_000);
});

test('a command from another chat is ignored', async () => {
  const state = store();
  const out = await handleCommand({ text: '/pause', chatId: '7', date: secs(0) }, deps(state));
  assert.equal(out, null);
  assert.equal(state.get().paused, false);
});

test('/pause sets paused even when an hour old', async () => {
  const state = store();
  const out = await handleCommand({ text: '/pause', chatId: '42', date: secs(3_600_000) }, deps(state));
  assert.match(out ?? '', /paused/i);
  assert.equal(state.get().paused, true);
});

test('/pause@BotName works', async () => {
  const state = store();
  await handleCommand({ text: '/pause@CharterBot', chatId: '42', date: secs(0) }, deps(state));
  assert.equal(state.get().paused, true);
});

test('/resume older than 10 minutes is refused with "stale command, resend"', async () => {
  const state = store();
  state.update((s) => void (s.paused = true));
  const out = await handleCommand({ text: '/resume', chatId: '42', date: secs(11 * 60_000) }, deps(state));
  assert.equal(out, 'stale command, resend');
  assert.equal(state.get().paused, true);
});

test('/resume when fresh unpauses', async () => {
  const state = store();
  state.update((s) => void (s.paused = true));
  await handleCommand({ text: '/resume', chatId: '42', date: secs(60_000) }, deps(state));
  assert.equal(state.get().paused, false);
});

test('/delete accepts a post id or an x.com status URL', async () => {
  const state = store();
  const deleted: string[] = [];
  const d = deps(state, deleted);
  const at = secs(1000);
  await handleCommand({ text: '/delete 123456', chatId: '42', date: at }, d);
  await handleCommand({ text: '/delete https://x.com/charter/status/789?s=20', chatId: '42', date: at }, d);
  await handleCommand({ text: '/delete https://twitter.com/charter/status/555', chatId: '42', date: at }, d);
  // Links copied from X on mobile use a mobile subdomain; they name the same post.
  await handleCommand({ text: '/delete https://mobile.x.com/charter/status/333', chatId: '42', date: at }, d);
  await handleCommand({ text: '/delete https://mobile.twitter.com/charter/status/444', chatId: '42', date: at }, d);
  await handleCommand({ text: '/delete https://m.twitter.com/charter/status/666', chatId: '42', date: at }, d);
  assert.deepEqual(deleted, ['123456', '789', '555', '333', '444', '666']);
});

test('/delete with neither answers usage', async () => {
  const deleted: string[] = [];
  const d = deps(store(), deleted);
  for (const text of ['/delete', '/delete soon', '/delete https://evil.com/a/status/9']) {
    const out = await handleCommand({ text, chatId: '42', date: secs(0) }, d);
    assert.match(out ?? '', /usage/i);
  }
  assert.deepEqual(deleted, []);
});

test('a failed delete answers with the status, not a throw', async () => {
  const out = await handleCommand({ text: '/delete 5', chatId: '42', date: secs(0) }, deps(store(), [], new XError('nope', 403)));
  assert.match(out ?? '', /403/);
});

test('/status returns deps.status()', async () => {
  assert.equal(await handleCommand({ text: '/status', chatId: '42', date: secs(0) }, deps(store())), 'all quiet');
});

function fakeTg(script: Array<() => Promise<{ updateId: number; chatId: string; text: string; date: number }[]>>, ac: AbortController, endThrows = false) {
  const sent: string[] = [];
  const offsets: Array<number | undefined> = [];
  let i = 0;
  const tg: Telegram = {
    send: async (t) => void sent.push(t),
    updates: async (offset) => {
      offsets.push(offset);
      const step = script[i++];
      if (!step) {
        ac.abort();
        if (endThrows) throw new Error('aborted');
        return [];
      }
      return step();
    },
  };
  return { tg, sent, offsets };
}

test('runBot writes heartbeatAt after an empty poll', async () => {
  const state = store();
  const ac = new AbortController();
  const { tg } = fakeTg([async () => []], ac);
  await runBot({ tg, state, x: { delete: async () => {} }, chatId: '42', now: () => NOW, status: () => 's', signal: ac.signal, retryMs: 0 });
  assert.equal(state.get().heartbeatAt, NOW);
});

test('runBot keeps polling after updates() throws, with no heartbeat for the failed poll', async () => {
  const state = store();
  const ac = new AbortController();
  const { tg, offsets } = fakeTg(
    [
      async () => {
        throw new Error('boom');
      },
    ],
    ac,
    true,
  );
  await runBot({ tg, state, x: { delete: async () => {} }, chatId: '42', now: () => NOW, status: () => 's', signal: ac.signal, retryMs: 0 });
  assert.equal(offsets.length, 2);
  assert.equal(state.get().heartbeatAt, undefined);
});

test('runBot advances the offset, replies, and survives a bad update', async () => {
  const state = store();
  const ac = new AbortController();
  let calls = 0;
  const { tg, sent, offsets } = fakeTg(
    [
      async () => [
        { updateId: 10, chatId: '42', text: '/delete 9', date: secs(0) },
        { updateId: 11, chatId: '42', text: '/status', date: secs(0) },
      ],
    ],
    ac,
  );
  await runBot({
    tg,
    state,
    x: {
      delete: async () => {
        calls++;
        throw new Error('not an XError');
      },
    },
    chatId: '42',
    now: () => NOW,
    status: () => 'ok',
    signal: ac.signal,
    retryMs: 0,
  });
  assert.equal(calls, 1);
  assert.deepEqual(offsets, [undefined, 12]);
  assert.ok(sent.includes('ok'));
});

test('runBot persists the offset, so a restarted bot does not replay handled commands', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'social-tg-')), 'state.json');
  const state = new StateStore(file, () => NOW);
  const ac = new AbortController();
  const { tg } = fakeTg(
    [
      async () => [
        { updateId: 10, chatId: '42', text: '/pause', date: secs(3_600_000) },
        { updateId: 11, chatId: '42', text: '/resume', date: secs(0) },
      ],
    ],
    ac,
  );
  await runBot({ tg, state, x: { delete: async () => {} }, chatId: '42', now: () => NOW, status: () => 's', signal: ac.signal, retryMs: 0 });
  assert.equal(state.get().paused, false);
  assert.equal(state.get().telegramOffset, 12);
  // A restart before any poll confirmed the batch to Telegram: the new run asks from the
  // persisted offset, so the old /pause is not redelivered over the /resume.
  const restarted = new StateStore(file, () => NOW);
  const ac2 = new AbortController();
  const again = fakeTg([async () => []], ac2);
  await runBot({ tg: again.tg, state: restarted, x: { delete: async () => {} }, chatId: '42', now: () => NOW, status: () => 's', signal: ac2.signal, retryMs: 0 });
  assert.equal(again.offsets[0], 12);
  assert.deepEqual(again.sent, []);
  assert.equal(restarted.get().paused, false);
});

test('runBot stops promptly when aborted mid-poll', async () => {
  const state = store();
  const ac = new AbortController();
  const tg: Telegram = { send: async () => {}, updates: () => new Promise(() => {}) };
  const p = runBot({ tg, state, x: { delete: async () => {} }, chatId: '42', now: () => NOW, status: () => 's', signal: ac.signal, retryMs: 0 });
  setTimeout(() => ac.abort(), 10);
  await p;
});

test('telegramClient never leaks the token in errors', async () => {
  const bad = (async () => {
    throw new Error('connect failed https://api.telegram.org/botSECRET/getUpdates');
  }) as unknown as typeof fetch;
  const tg = telegramClient('SECRET', '42', bad);
  await assert.rejects(tg.updates(), (e: Error) => !e.message.includes('SECRET'));
  await assert.rejects(tg.send('x'), (e: Error) => !e.message.includes('SECRET'));
  const notOk = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(telegramClient('SECRET', '42', notOk).send('x'), (e: Error) => !e.message.includes('SECRET') && /401/.test(e.message));
});

test('telegramClient parses updates and keeps non-text ones as empty text', async () => {
  let url = '';
  const f = (async (u: string) => {
    url = u;
    return new Response(
      JSON.stringify({
        ok: true,
        result: [
          { update_id: 1, message: { text: '/pause', date: 100, chat: { id: 42 } } },
          { update_id: 2, edited_message: {} },
        ],
      }),
    );
  }) as unknown as typeof fetch;
  const out = await telegramClient('T', '42', f).updates(5, 30);
  assert.deepEqual(out, [
    { updateId: 1, chatId: '42', text: '/pause', date: 100 },
    { updateId: 2, chatId: '', text: '', date: 0 },
  ]);
  assert.match(url, /offset=5/);
  assert.match(url, /timeout=30/);
});

test('telegramClient.send posts the right chat_id and text; empty token or chatId throws', async () => {
  let body = '';
  const f = (async (_u: string, init?: RequestInit) => {
    body = String(init?.body);
    return new Response('{}');
  }) as unknown as typeof fetch;
  await telegramClient('T', '42', f).send('hi');
  assert.deepEqual(JSON.parse(body), { chat_id: '42', text: 'hi' });
  assert.throws(() => telegramClient('T', '', f));
  assert.throws(() => telegramClient('', '42', f));
});

test('a failing state write answers PAUSE FAILED / RESUME FAILED instead of throwing', async () => {
  const state = store();
  state.update = () => {
    throw new Error('disk full');
  };
  const d = deps(state);
  assert.equal(await handleCommand({ text: '/pause', chatId: '42', date: secs(0) }, d), 'PAUSE FAILED, retry /pause');
  assert.equal(await handleCommand({ text: '/resume', chatId: '42', date: secs(0) }, d), 'RESUME FAILED');
});

test('runBot logs one line per failed poll and per failed handler, without the token', async () => {
  const state = store();
  const ac = new AbortController();
  const lines: string[] = [];
  const { tg } = fakeTg(
    [
      async () => {
        throw new Error('telegram getUpdates: HTTP 502');
      },
      async () => [{ updateId: 1, chatId: '42', text: '/status', date: secs(0) }],
    ],
    ac,
    true,
  );
  await runBot({
    tg,
    state,
    x: { delete: async () => {} },
    chatId: '42',
    now: () => NOW,
    status: () => {
      throw new Error('status broke');
    },
    signal: ac.signal,
    retryMs: 0,
    log: (l) => lines.push(l),
  });
  assert.equal(lines.length, 3);
  assert.ok(lines.some((l) => l.includes('HTTP 502')));
  assert.ok(lines.some((l) => l.includes('status broke')));
  assert.ok(lines.every((l) => !l.includes('SECRET')));
});

test('telegramClient stops an endless answer at the cap instead of buffering it whole', async () => {
  const flag: { cancelled?: boolean } = {};
  const endless = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        type: 'bytes',
        pull(controller) {
          const view = controller.byobRequest?.view;
          if (view) {
            new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x20);
            controller.byobRequest.respond(view.byteLength);
          } else {
            controller.enqueue(new TextEncoder().encode(' '.repeat(16 * 1024)));
          }
        },
        cancel() {
          flag.cancelled = true;
        },
      }),
    )) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', endless).updates(), /telegram getUpdates: answer over the cap; the offset was not advanced/);
  assert.equal(flag.cancelled, true, 'the reader is cancelled once the cap is crossed');
  const declared = (async () =>
    new Response(JSON.stringify({ ok: true, result: [] }), { headers: { 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', declared).updates(), /telegram getUpdates: answer over the cap/, 'a declared length over the cap is refused before reading');
  const respelled = (async () =>
    new Response(JSON.stringify({ ok: true, result: [] }), { headers: { 'content-encoding': 'Identity', 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', respelled).updates(), /telegram getUpdates: answer over the cap/, 'a respelled Identity encoding still refuses a declared length over the cap before reading');
});

test('telegramClient clamps a non-finite or negative long-poll timeout instead of throwing', async () => {
  const urls: string[] = [];
  const ok = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ ok: true, result: [] }));
  }) as unknown as typeof fetch;
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
    assert.deepEqual(await telegramClient('tok', '42', ok).updates(undefined, bad), []);
  }
  assert.equal(urls.length, 3);
  assert.ok(urls.every((u) => u.includes('timeout=30')), 'the stated timeout falls back to the default');
  assert.deepEqual(await telegramClient('tok', '42', ok).updates(undefined, 0.5), []);
  assert.ok(urls[3].includes('timeout=0&') || urls[3].endsWith('timeout=0'), 'a fractional timeout floors to integer seconds');
  assert.deepEqual(await telegramClient('tok', '42', ok).updates(undefined, 30.5), []);
  assert.ok(urls[4].includes('timeout=30'), '30.5 floors to 30');
  assert.deepEqual(await telegramClient('tok', '42', ok).updates(-1), []);
  assert.ok(urls[5].includes('offset=-1'), 'a negative offset keeps its forget-pending meaning');
  await assert.rejects(telegramClient('tok', '42', ok).updates(Number.NaN), /offset must be an integer/);
  await assert.rejects(telegramClient('tok', '42', ok).updates(1.5), /offset must be an integer/);
  assert.deepEqual(await telegramClient('tok', '42', ok).updates(42), []);
  assert.ok(urls[6].includes('offset=42'), 'a valid offset is sent');
});

test('telegramClient pulls one oversized chunk in bounded reads, and an identity list refuses a declared length', async () => {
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
  });
  const fn = (async () => new Response(body)) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', fn).updates(), /telegram getUpdates: answer over the cap/);
  assert.ok(pulled <= 4 * 1024 * 1024 + 64 * 1024, `pulled ${pulled}, bounded by the cap plus one read view`);
  let defaultPulls = 0;
  let defaultCancelled = false;
  const defaultBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      defaultPulls += 1;
      controller.enqueue(new Uint8Array(64 * 1024 * 1024).fill(0x61));
    },
    cancel() {
      defaultCancelled = true;
    },
  });
  const defaultFn = (async () => new Response(defaultBody)) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', defaultFn).updates(), /telegram getUpdates: answer could not be read within bounds/, 'a non-BYOB answer is refused unread and not mislabelled over-cap');
  assert.equal(defaultCancelled, true, 'the non-BYOB body is cancelled without being read');
  assert.ok(defaultPulls <= 1, `pulled ${defaultPulls} times, the oversized chunk is never drained`);
  const listed = (async () =>
    new Response(JSON.stringify({ ok: true, result: [] }), { headers: { 'content-encoding': 'identity, identity', 'content-length': String(64 * 1024 * 1024) } })) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', listed).updates(), /telegram getUpdates: answer over the cap/, 'an identity list still refuses a declared length over the cap before reading');
});

test('telegramClient keeps the ambiguity warning when the fetch itself times out before headers', async () => {
  const timedOut = (async () => {
    const e = new Error('The operation was aborted due to timeout');
    e.name = 'TimeoutError';
    throw e;
  }) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', timedOut).send('hi'), /telegram sendMessage: timed out; the message may already have been sent/);
  await assert.rejects(telegramClient('tok', '42', timedOut).updates(), /telegram getUpdates: timed out; the offset was not advanced/);
  const aborted = (async () => {
    const e = new Error('This operation was aborted');
    e.name = 'AbortError';
    throw e;
  }) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', aborted).send('hi'), /telegram sendMessage: timed out; the message may already have been sent/);
  const refused = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  await assert.rejects(telegramClient('tok', '42', refused).send('hi'), /telegram sendMessage: request failed/, 'a plain transport failure keeps the plain wording');
});
