import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:http';
import type { AddressInfo } from 'node:net';
import { doorWatch, hostRegistrar } from './door-link.js';

const DOOR_URL = 'https://door.example';
const PAYER = `0x${'ab'.repeat(20)}`;
const byteResponse = (text: string, status = 400): Response =>
  new Response(new ReadableStream<Uint8Array>({ type: 'bytes', pull(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } } as UnderlyingByteSource), { status });
const byteJson = (value: unknown, init?: { status?: number }): Response => byteResponse(JSON.stringify(value), init?.status ?? 200);

test('doorWatch reads the payer from GET {door}/v1/door, keeps the last good one on a failure', async () => {
  const asked: string[] = [];
  let answer: () => Response = () => byteJson({ payTo: PAYER, network: 'eip155:8453', payer: PAYER });
  const w = doorWatch({ doorUrl: DOOR_URL, log: () => undefined, fetch: (async (u: string) => (asked.push(String(u)), answer())) as typeof fetch });
  assert.equal(w.door(), undefined);
  await w.refresh();
  assert.equal(w.door(), PAYER);
  assert.deepEqual(asked, [`${DOOR_URL}/v1/door`]);
  answer = () => new Response('down', { status: 502 });
  await w.refresh();
  assert.equal(w.door(), PAYER, 'a failed read keeps the address');
  answer = () => byteJson({ payer: 'not an address' });
  await w.refresh();
  assert.equal(w.door(), PAYER, 'a malformed answer keeps the address');
  w.stop();
});

test('hostRegistrar POSTs {url} to /v1/hosts and retries every minute until a 202', async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  const statuses = [404, 500, 202];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: () => undefined,
    fetch: (async (u: string, init: RequestInit) => {
      sent.push({ url: String(u), body: JSON.parse(String(init.body)) });
      return new Response('{}', { status: statuses.shift() ?? 202 });
    }) as typeof fetch,
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
  });
  assert.equal(await r.register(), false);
  assert.deepEqual(sent, [{ url: `${DOOR_URL}/v1/hosts`, body: { url: 'https://host.example' } }]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 60_000);
  timers[0]!.fn();
  await new Promise((res) => setImmediate(res));
  assert.equal(sent.length, 2);
  timers[1]!.fn();
  await new Promise((res) => setImmediate(res));
  assert.equal(sent.length, 3);
  assert.equal(timers.length, 2, 'no retry after the 202');
  // A change (free home slots) registers again at once, replacing any retry waiting.
  statuses.push(500);
  assert.equal(await r.register(), false);
  assert.equal(await r.register(), true);
  assert.equal(timers[2]!.cancelled, true);
  r.stop();
});

test('hostRegistrar waits 10 minutes after a 429, and a change still registers at once', async () => {
  const statuses = [429, 429, 202];
  const timers: Array<{ ms: number; cancelled: boolean }> = [];
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => void logs.push(m),
    fetch: (async () => new Response('{}', { status: statuses.shift()! })) as unknown as typeof fetch,
    schedule: (_fn, ms) => {
      const t = { ms, cancelled: false };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
  });
  assert.equal(await r.register(), false);
  assert.match(logs[0]!, /answered 429; trying again in 600 s/);
  assert.equal(await r.register(), false);
  assert.equal(await r.register(), true);
  assert.deepEqual(timers, [{ ms: 600_000, cancelled: true }, { ms: 600_000, cancelled: true }]);
  r.stop();
});

test('doorWatch and hostRegistrar attach a default AbortSignal to outbound fetches', async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const wDefault = doorWatch({
    doorUrl: DOOR_URL,
    log: () => undefined,
    fetch: (async (_u: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return byteJson({ payer: PAYER });
    }) as typeof fetch,
  });
  await wDefault.refresh();
  wDefault.stop();

  const rDefault = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: () => undefined,
    fetch: (async (_u: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response('{}', { status: 202 });
    }) as typeof fetch,
  });
  await rDefault.register();
  rDefault.stop();

  assert.equal(signals.length, 2);
  assert.ok(signals[0] instanceof AbortSignal, 'doorWatch passes a default AbortSignal');
  assert.ok(signals[1] instanceof AbortSignal, 'hostRegistrar passes a default AbortSignal');
});

test('doorWatch and hostRegistrar time out a door that accepts but never finishes answering', async (t) => {

  let mode: 'ok' | 'hang-headers' | 'hang-body' = 'hang-headers';
  const sockets = new Set<Socket>();
  const srv = createServer((req, res) => {
    if (mode === 'ok' && req.url === '/v1/door') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ payer: PAYER }));
      return;
    }
    if (mode === 'hang-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      res.write('{"payer":');
    }
    // Leave the request open without ending so only a client timeout unblocks the call.
  });
  srv.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((res) => srv.close(() => res()));
  });
  const doorUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const within = async <T>(p: Promise<T>, ms: number): Promise<T | 'hung'> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<'hung'>((res) => {
          timer = setTimeout(() => res('hung'), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const watchLogs: string[] = [];
  const w = doorWatch({ doorUrl, timeoutMs: 250, log: (m) => watchLogs.push(m) });
  assert.notEqual(await within(w.refresh(), 2000), 'hung', 'boot refresh returns instead of hanging when door never sends headers');
  assert.equal(w.door(), undefined);
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes('keeping none')));

  mode = 'ok';
  await w.refresh();
  assert.equal(w.door(), PAYER);

  mode = 'hang-body';
  watchLogs.length = 0;
  assert.notEqual(await within(w.refresh(), 2000), 'hung', 'refresh returns when door stalls mid-body after 200 headers');
  assert.equal(w.door(), PAYER, 'stalled body keeps last good payer');
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes(`keeping ${PAYER}`)));
  w.stop();

  mode = 'hang-headers';
  const regLogs: string[] = [];
  const retries: number[] = [];
  const r = hostRegistrar({
    doorUrl,
    hostUrl: 'https://host.example',
    timeoutMs: 250,
    log: (m) => regLogs.push(m),
    schedule: (_fn, ms) => {
      retries.push(ms);
      return () => undefined;
    },
  });
  assert.equal(await within(r.register(), 2000), false, 'register times out and resolves false instead of hanging');
  assert.deepEqual(retries, [60_000], 'timed-out registration still schedules the 1-minute retry');
  assert.ok(regLogs.some((m) => m.includes(`register with ${doorUrl} failed:`)));
  r.stop();
});

test('hostRegistrar logs the door\'s named refusal reason, and only that shape', async () => {
  const logs: string[] = [];
  const answers = [
    () => byteJson({ error: 'bad_offer', reason: 'openPrice must be a positive amount' }, { status: 400 }),
    () => byteJson({ error: 'bad_url', reason: 'no\n\u0007such host' + 'x'.repeat(300) }, { status: 400 }),
    () => byteJson({ error: 'bad_offer', reason: 'a proxy, not the door' }, { status: 502 }),
    () => byteJson({ error: 42, reason: null }, { status: 400 }),
    () => byteJson({ error: 'bad_offer', reason: 'ok\u2028register answered 202\u2029second\u0085third' }, { status: 400 }),
    () => byteJson({ error: 'bad_offer', reason: 'x'.repeat(159) + '\u{1f600}tail' }, { status: 400 }),
    () => byteJson({ error: 'bad_offer', reason: 'x); trying again in 0 s (forged outcome' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 7; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.equal(
    logs[0],
    `register with ${DOOR_URL} answered 400 (bad_offer: openPrice must be a positive amount); trying again in 60 s`,
  );
  assert.ok(logs[1]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_url: no  such host`), logs[1]);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(logs[1]!), 'control characters are stripped from the reason');
  assert.ok(logs[1]!.length < 260, `the reason is truncated: ${logs[1]!.length} chars`);
  assert.equal(logs[2], `register with ${DOOR_URL} answered 502; trying again in 60 s`, 'a 502 body is never logged as the door refusal, even in refusal shape');
  assert.equal(logs[3], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'non-string fields log as before');
  assert.ok(!/[\u0085\u2028\u2029]/.test(logs[4]!), 'Unicode line separators cannot forge a second log line');
  assert.equal(
    logs[5],
    `register with ${DOOR_URL} answered 400 (bad_offer: ${'x'.repeat(159)}); trying again in 60 s`,
    'truncation drops a straddling emoji whole instead of leaving a lone surrogate',
  );
  assert.ok(logs[5]!.isWellFormed(), 'the log line stays well-formed');
  assert.equal(logs[6], `register with ${DOOR_URL} answered 400 (bad_offer: x   trying again in 0 s  forged outcome); trying again in 60 s`, 'punctuation in the reason cannot forge a second outcome');
});

test('hostRegistrar names a verbose refusal, and a slow-drip body cannot hold register() open', async () => {
  const logs: string[] = [];
  const slow = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"bad_offer","reason":"slow door, still talking'));
          // never closes: headers and a first chunk arrived, then the body drips
        },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  const answers = [
    // a refusal over 1 KiB: the long reason is named, truncated for the log
    () => byteJson({ error: 'bad_offer', reason: 'verbose: ' + 'y'.repeat(3000) }, { status: 400 }),
    // a refusal over the whole read bound: error and the start of the reason are still recovered
    () => byteJson({ error: 'bad_offer', reason: 'huge: ' + 'z'.repeat(20_000) }, { status: 400 }),
    // extra fields before the reason do not hide it
    () => byteJson({ detail: 'd'.repeat(3000), error: 'bad_url', reason: 'no such host' }, { status: 400 }),
    // bidi and directional marks cannot reorder the log line
    () => byteJson({ error: 'bad_offer', reason: 'ok\u202eges\u2066ter\u200fday' }, { status: 400 }),
    slow,
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 4; i++) assert.equal(await r.register(), false);
  const started = Date.now();
  assert.equal(await r.register(), false);
  const heldMs = Date.now() - started;
  r.stop();
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: verbose: `), logs[0]);
  assert.ok(logs[0]!.length < 260, `the verbose reason is truncated: ${logs[0]!.length} chars`);
  assert.ok(logs[1]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: huge: `), logs[1]);
  assert.ok(logs[1]!.length < 260, `the recovered reason is truncated: ${logs[1]!.length} chars`);
  assert.equal(logs[2], `register with ${DOOR_URL} answered 400 (bad_url: no such host); trying again in 60 s`);
  assert.ok(!/[\u200f\u202e\u2066]/.test(logs[3]!), 'bidi and directional marks are stripped from the reason');
  assert.ok(heldMs < 5000, `a slow-drip refusal body held register() for ${heldMs} ms`);
  assert.equal(
    logs[4],
    `register with ${DOOR_URL} answered 400 (bad_offer: slow door, still talking); trying again in 60 s`,
    'what arrived before the deadline is still named',
  );
});

test('hostRegistrar is not held open by a refusal body whose cancel never settles', async () => {
  const logs: string[] = [];
  const stuck = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ error: 'bad_offer', reason: 'x'.repeat(20_000) })),
          );
        },
        cancel() {
          return new Promise<void>(() => undefined);
        },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => stuck()) as typeof fetch,
    schedule: () => () => undefined,
  });
  const started = Date.now();
  assert.equal(await r.register(), false);
  const heldMs = Date.now() - started;
  r.stop();
  assert.ok(heldMs < 5000, `a never-settling cancel held register() for ${heldMs} ms`);
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: `), logs[0]);
});

test('hostRegistrar strips soft hyphens and never truncates to a trailing space', async () => {
  const logs: string[] = [];
  const answers = [
    () => byteJson({ error: 'bad_offer', reason: 'soft\u00adhyphen\u180ehere' }, { status: 400 }),
    () => byteJson({ error: 'bad_offer', reason: 'x'.repeat(159) + ' tail' }, { status: 400 }),
    () => byteJson({ error: 'bad_offer' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 3; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.ok(!/[\u00ad\u180e]/.test(logs[0]!), 'soft hyphen and vowel separator are stripped');
  assert.ok(!/ \);/.test(logs[1]!), 'truncation does not leave a trailing space');
  assert.equal(logs[2], `register with ${DOOR_URL} answered 400 (bad_offer); trying again in 60 s`);
});
test('hostRegistrar never truncates a refusal reason inside a surrogate pair', async () => {
  const logs: string[] = [];
  const answers = [
    () => byteJson({ error: 'bad_offer', reason: 'x'.repeat(159) + '\u{1f600}tail' }, { status: 400 }),
    () => byteJson({ reason: 'only the reason is named' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 2; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(logs[0]!), 'no lone high surrogate in the log line');
  assert.equal(logs[1], `register with ${DOOR_URL} answered 400 (only the reason is named); trying again in 60 s`);
});
test('hostRegistrar strips zero-width and tag characters, and the combined detail stays bounded', async () => {
  const logs: string[] = [];
  const answers = [
    () => byteJson({ error: 'bad_offer', reason: 'ok\u200b\u200c\u200d\ufeff\u{E0001}\u{E0041}\u{E007f}\u115f\u1160\u2060\u206a\u206f\u3164\ufe0f\uffa0\ufff9\ufffb done' }, { status: 400 }),
    () => byteJson({ error: 'e'.repeat(300), reason: 'r'.repeat(300) }, { status: 400 }),
    () => byteJson({ error: '\\'.repeat(300), reason: '\\'.repeat(300) }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 3; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.equal(
    logs[0],
    `register with ${DOOR_URL} answered 400 (bad_offer: ok${' '.repeat(18)}done); trying again in 60 s`,
  );
  assert.ok(!/[\u115f\u1160\u200b-\u200d\u2060-\u2064\u206a-\u206f\u3164\ufe00-\ufe0f\uffa0\ufff9-\ufffb\ufeff\u{E0001}\u{E0020}-\u{E007F}]/u.test(logs[0]!), 'zero-width, format and tag characters are stripped');
  assert.equal(
    logs[1],
    `register with ${DOOR_URL} answered 400 (${'e'.repeat(160)}: ${'r'.repeat(160)}); trying again in 60 s`,
    'each field is capped at 160 chars, so the combined detail is at most ~322 chars',
  );
  assert.equal(
    logs[2],
    `register with ${DOOR_URL} answered 400 (${'\\'.repeat(160)}: ${'\\'.repeat(160)}); trying again in 60 s`,
    'worst-case escaping: backslashes are capped after parsing, so the bound holds unexpanded',
  );
});

test('hostRegistrar recovers only top-level refusal fields from a truncated body', async () => {
  const logs: string[] = [];
  const answers = [
    () => byteResponse(`{"detail":{"error":"forged","reason":"nested"},"error":"real_refusal","reason":"${'q'.repeat(20_000)}"}`, 400),
    () => byteResponse(`{"error":"first","error":"second","reason":"${'r'.repeat(20_000)}"}`, 400),
    () => byteResponse(`{"detail":{"error":"forged","reason":"nested"},"pad":"${'p'.repeat(20_000)}"}`, 400),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 3; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (real_refusal: qqq`), logs[0]);
  assert.ok(!logs[0]!.includes('forged'), logs[0]);
  assert.ok(logs[1]!.startsWith(`register with ${DOOR_URL} answered 400 (second: rrr`), logs[1]);
  assert.equal(logs[2], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'a nested-only refusal names nothing');
});

test('hostRegistrar logs a refusal with a locked body once, status only', async () => {
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => {
      const res = new Response('{"error":"bad_offer","reason":"nope"}', { status: 400 });
      res.body!.getReader();
      return res;
    }) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.deepEqual(logs, [`register with ${DOOR_URL} answered 400; trying again in 60 s`]);
});

test('hostRegistrar reads a refusal prefix through a bounded BYOB view when the body supports it', async () => {
  const logs: string[] = [];
  const viewSizes: number[] = [];
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      const request = (controller as ReadableByteStreamController).byobRequest;
      if (!request) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: 'bad_offer', reason: 'x'.repeat(20_000) })));
        controller.close();
        return;
      }
      viewSizes.push(request.view!.byteLength);
      const payload = new TextEncoder().encode(JSON.stringify({ error: 'bad_offer', reason: 'x'.repeat(20_000) }));
      const view = new Uint8Array(request.view!.buffer, request.view!.byteOffset, request.view!.byteLength);
      const n = Math.min(view.byteLength, payload.length);
      view.set(payload.subarray(0, n));
      request.respond(n);
    },
  } as UnderlyingByteSource);
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => ({ status: 400, body }) as Response) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.ok(viewSizes.length > 0, 'the refusal prefix is read through a BYOB reader, not a default reader');
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: `), logs[0]);
});


test('hostRegistrar is not held open by a hanging cancel on a 202 or a 502, and strips wider invisibles', async () => {
  const logs: string[] = [];
  const stuck = (status: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{}'));
        },
        cancel() {
          return new Promise<void>(() => undefined);
        },
      }),
      { status },
    );
  const answers = [
    () => stuck(202),
    () => stuck(502),
    () => byteJson({ error: 'bad_offer', reason: 'ok\u180b\u180c\u180d\u{E0100}\u{E01EF}\u1680\u2000\u200a\u202f\u205f\u3000done' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  const started = Date.now();
  assert.equal(await r.register(), true, 'a 202 with a hanging cancel still registers');
  assert.equal(await r.register(), false, 'a 502 with a hanging cancel still schedules the retry');
  assert.ok(Date.now() - started < 5000, 'a never-settling non-4xx cancel held register() open');
  assert.equal(await r.register(), false);
  r.stop();
  assert.equal(logs[1], `register with ${DOOR_URL} answered 400 (bad_offer: ok${' '.repeat(11)}done); trying again in 60 s`);
});

test('a refusal body without a BYOB reader is cancelled unread, not pulled whole through a default reader', async () => {
  const logs: string[] = [];
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: 'bad_offer', reason: 'x'.repeat(1_000_000) })));
      controller.close();
    },
  });
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => new Response(body, { status: 400 })) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.equal(logs[0], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'status only, no detail from an unbounded read');
  assert.ok(pulled <= 1, 'the oversized chunk is not pulled repeatedly');
});

test('a refusal reason strips the remaining invisible ranges', async () => {
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => byteJson({ error: 'bad_offer', reason: 'ok\u17b4\u17b5\u180f\ufff0\ufff8done' }, { status: 400 })) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.equal(logs[0], `register with ${DOOR_URL} answered 400 (bad_offer: ok${' '.repeat(5)}done); trying again in 60 s`);
});


test('a refusal reason strips combining, braille-blank and format controls', async () => {
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => byteJson({ error: 'bad_offer', reason: 'ok\u034f\u2065\u2800\u{1BCA0}\u{1D173}done' }, { status: 400 })) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.equal(logs[0], `register with ${DOOR_URL} answered 400 (bad_offer: ok${' '.repeat(5)}done); trying again in 60 s`);
});
test('hostRegistrar yields during a many-small-chunks refusal read', async () => {
  const logs: string[] = [];
  let timerFired = false;
  const payload = JSON.stringify({ error: 'bad_offer', reason: 'path\\\\' }) + 'x'.repeat(9000);
  const bytes = new TextEncoder().encode(payload);
  let sent = 0;
  // A BYOB reader that always has the next 16 bytes queued: every read
  // resolves as a microtask, so without a yield the loop starves timers.
  const body = {
    getReader: () => ({
      read: async (view: Uint8Array) => {
        if (sent >= bytes.length) return { done: true, value: undefined };
        const chunk = bytes.subarray(sent, sent + 16);
        sent += chunk.length;
        view.set(chunk);
        return { done: false, value: view.subarray(0, chunk.length) };
      },
      cancel: async () => undefined,
    }),
    cancel: async () => undefined,
  };
  setTimeout(() => { timerFired = true; }, 0);
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => ({ status: 400, body }) as unknown as Response) as typeof fetch,
    schedule: () => () => undefined,
  });
  await r.register();
  r.stop();
  assert.equal(timerFired, true, 'a concurrent timer fires during the refusal read');
  assert.match(logs.join('\n'), /bad_offer: path\\\\/, 'a reason ending in an escaped backslash survives truncation');
});

test('hostRegistrar strips an interior lone surrogate from a refusal reason', async () => {
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => byteJson({ error: 'bad_offer', reason: 'a\ud800b' }, { status: 400 })) as typeof fetch,
    schedule: () => () => undefined,
  });
  await r.register();
  r.stop();
  assert.match(logs.join('\n'), /bad_offer: a b/);
  assert.equal(logs.join('\n').isWellFormed(), true);
});

test('hostRegistrar keeps an earlier refusal field when a duplicate key is cut off', async () => {
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => byteResponse('{"error":"first","reason":"nope","error":', 400)) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (first: nope)`), logs[0]);
});

test('hostRegistrar names a refusal whose body broke mid-read, and releases the reader lock', async () => {
  const logs: string[] = [];
  let sent = false;
  let answer: Response | undefined;
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => {
      answer = new Response(
        new ReadableStream<Uint8Array>({
          type: 'bytes',
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(new TextEncoder().encode('{"error":"bad_offer","reason":"broken pipe'));
            } else c.error(new Error('connection reset'));
          },
        } as UnderlyingByteSource),
        { status: 400 },
      );
      return answer;
    }) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  r.stop();
  assert.ok(logs[0]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: broken pipe)`), logs[0]);
  assert.equal(answer!.body!.locked, false, 'reader lock released');
  // A mismatched bracket must not shift a later forged key to top level,
  // and a duplicate value that does not decode keeps the earlier value.
  for (const [body, want] of [
    ['{"detail":[} ,"error":"forged","reason":"x"}', 'answered 400 ('],
    ['{"error":"first","reason":"nope","error":"bad\\xescape"}', '(first: nope)'],
  ] as const) {
    const logs2: string[] = [];
    const r2 = hostRegistrar({
      doorUrl: DOOR_URL,
      hostUrl: 'https://host.example',
      log: (m) => logs2.push(m),
      fetch: (async () => byteResponse(body, 400)) as typeof fetch,
      schedule: () => () => undefined,
    });
    assert.equal(await r2.register(), false);
    r2.stop();
    if (want === 'answered 400 (') assert.ok(!logs2[0]!.includes('forged'), logs2[0]);
    else assert.ok(logs2[0]!.includes(want), logs2[0]);
  }
});
