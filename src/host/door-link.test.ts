import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:http';
import type { AddressInfo } from 'node:net';
import { doorWatch, hostRegistrar } from './door-link.js';

const DOOR_URL = 'https://door.example';
const PAYER = `0x${'ab'.repeat(20)}`;

test('doorWatch reads the payer from GET {door}/v1/door, keeps the last good one on a failure', async () => {
  const asked: string[] = [];
  let answer: () => Response = () => Response.json({ payTo: PAYER, network: 'eip155:8453', payer: PAYER });
  const w = doorWatch({ doorUrl: DOOR_URL, log: () => undefined, fetch: (async (u: string) => (asked.push(String(u)), answer())) as typeof fetch });
  assert.equal(w.door(), undefined);
  await w.refresh();
  assert.equal(w.door(), PAYER);
  assert.deepEqual(asked, [`${DOOR_URL}/v1/door`]);
  answer = () => new Response('down', { status: 502 });
  await w.refresh();
  assert.equal(w.door(), PAYER, 'a failed read keeps the address');
  answer = () => Response.json({ payer: 'not an address' });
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

test('doorWatch and hostRegistrar attach a default AbortSignal to outbound fetches', async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const wDefault = doorWatch({
    doorUrl: DOOR_URL,
    log: () => undefined,
    fetch: (async (_u: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return Response.json({ payer: PAYER });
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
  // On a busy machine a door that does answer needs its time too, and what gives up after `LIMIT` may be late.
  const [LIMIT, LATE] = [1_000, 10_000];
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
  const w = doorWatch({ doorUrl, timeoutMs: LIMIT, log: (m) => watchLogs.push(m) });
  assert.notEqual(await within(w.refresh(), LATE), 'hung', 'boot refresh returns instead of hanging when door never sends headers');
  assert.equal(w.door(), undefined);
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes('keeping none')));

  mode = 'ok';
  await w.refresh();
  assert.equal(w.door(), PAYER);

  mode = 'hang-body';
  watchLogs.length = 0;
  assert.notEqual(await within(w.refresh(), LATE), 'hung', 'refresh returns when door stalls mid-body after 200 headers');
  assert.equal(w.door(), PAYER, 'stalled body keeps last good payer');
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes(`keeping ${PAYER}`)));
  w.stop();

  mode = 'hang-headers';
  const regLogs: string[] = [];
  const retries: number[] = [];
  const r = hostRegistrar({
    doorUrl,
    hostUrl: 'https://host.example',
    timeoutMs: LIMIT,
    log: (m) => regLogs.push(m),
    schedule: (_fn, ms) => {
      retries.push(ms);
      return () => undefined;
    },
  });
  assert.equal(await within(r.register(), LATE), false, 'register times out and resolves false instead of hanging');
  assert.deepEqual(retries, [60_000], 'timed-out registration still schedules the 1-minute retry');
  assert.ok(regLogs.some((m) => m.includes(`register with ${doorUrl} failed:`)));
  r.stop();
});

test('hostRegistrar logs the door\'s named refusal reason, and only that shape', async () => {
  const logs: string[] = [];
  const answers = [
    () => Response.json({ error: 'bad_offer', reason: 'openPrice must be a positive amount' }, { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'no\n\u0007such host' + 'x'.repeat(300) }, { status: 400 }),
    () => new Response('<html>proxy error</html>', { status: 502 }),
    () => Response.json({ error: 42, reason: null }, { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'bad\u009b[31mRED\u2028forged\u202ereversed\u200e\u200f\u061c' }, { status: 400 }),
    () => Response.json({ error: 'bad_offer', reason: 'y'.repeat(2000) }, { status: 400 }),
    () => new Response('{"detail":{"error":"forged","reason":"nested"},"error":"real_refusal","reason":"' + 'z'.repeat(2000) + '"}', { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'a\u200bb\u2060c\ufeffd\u00ade' }, { status: 400 }),
    () => new Response('{"error":"forged","error":"real","reason":"' + 'q'.repeat(2000) + '"}', { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'a\u206ab\u3164c\ufff9d\ufe0fe' }, { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'a'.repeat(159) + '\u{1f600}x' }, { status: 400 }),
    () => Response.json({ error: 'bad_offer', reason: 'proxy words' }, { status: 502 }),
    () => new Response('{ "error" : "bad_offer" , "reason" : "' + 's'.repeat(2000) + '" }', { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'a\u17b4b\u17b5c\ufff0d\u{1bca0}e\u{1d173}f' }, { status: 400 }),
    () => new Response('{\n  "error" : "bad_offer",\n  "reason" : "openPrice must be a positive amount",\n  "pad" : "' + 'p'.repeat(2000) + '"\n}', { status: 400 }),
    () => Response.json({ error: 'bad_url', reason: 'a\udc00b\ud800c' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 16; i++) assert.equal(await r.register(), false);
  r.stop();
  assert.equal(
    logs[0],
    `register with ${DOOR_URL} answered 400 (bad_offer: openPrice must be a positive amount); trying again in 60 s`,
  );
  assert.ok(logs[1]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_url: no  such host`), logs[1]);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(logs[1]!), 'control characters are stripped from the reason');
  assert.ok(logs[1]!.length < 260, `the reason is truncated: ${logs[1]!.length} chars`);
  assert.equal(logs[2], `register with ${DOOR_URL} answered 502; trying again in 60 s`, 'a body that is not the refusal shape logs as before');
  assert.equal(logs[3], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'non-string fields log as before');
  assert.ok(!/[\u0080-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(logs[4]!), 'C1, separator, directional marks and bidi controls are stripped from the reason');
  assert.ok(logs[5]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: ${'y'.repeat(160)}`), logs[5]);
  assert.ok(logs[5]!.length < 260, `a refusal longer than the bounded read still logs its first 160 reason chars: ${logs[5]!.length} chars`);
  assert.ok(logs[6]!.startsWith(`register with ${DOOR_URL} answered 400 (real_refusal: ${'z'.repeat(160)}`), logs[6]);
  assert.ok(!logs[6]!.includes('forged') && !logs[6]!.includes('nested'), 'a nested detail error/reason is never logged as the door refusal');
  assert.ok(!/[\u00ad\u200b\u2060\ufeff]/.test(logs[7]!), 'zero-width and invisible characters are stripped from the reason');
  assert.ok(logs[7]!.includes('(bad_url: a b c d e)'), logs[7]);
  assert.ok(logs[8]!.startsWith(`register with ${DOOR_URL} answered 400 (real: ${'q'.repeat(160)}`), logs[8]);
  assert.ok(!logs[8]!.includes('forged'), 'duplicate top-level keys resolve last-wins like JSON.parse');
  assert.ok(logs[9]!.includes('(bad_url: a b c d e)'), logs[9]);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(logs[10]!), 'truncation never leaves a lone surrogate');
  assert.equal(logs[11], `register with ${DOOR_URL} answered 502; trying again in 60 s`, 'a 5xx body is not logged as the door refusal');
  assert.ok(logs[12]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: ${'s'.repeat(160)}`), 'a spaced refusal past the bounded read still logs its reason');
  assert.ok(logs[13]!.includes('(bad_url: a b c d e f)'), logs[13]);
  assert.ok(logs[14]!.startsWith(`register with ${DOOR_URL} answered 400 (bad_offer: openPrice must be a positive amount)`), 'a pretty-printed refusal cut mid-pad still logs both fields');
  assert.ok(logs[15]!.isWellFormed(), 'a lone surrogate anywhere in the reason never reaches the log ill-formed');
  assert.ok(logs[15]!.includes('(bad_url: a\ufffdb\ufffdc)'), logs[15]);
});

test('a refusal in one oversized chunk is pulled in bounded reads, and a hanging cancel does not hang register()', async () => {
  const logs: string[] = [];
  let pulled = 0;
  const payload = new TextEncoder().encode('{"error":"bad_offer","reason":"' + 'y'.repeat(64 * 1024) + '"}');
  const oversized = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      const view = controller.byobRequest?.view;
      if (view) {
        pulled += view.byteLength;
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(payload.subarray(pulled - view.byteLength, pulled));
        controller.byobRequest.respond(view.byteLength);
      } else {
        pulled += payload.byteLength;
        controller.enqueue(payload);
      }
    },
  });
  const hangingCancel = new ReadableStream<Uint8Array>({
    type: 'bytes',
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":"bad_url","reason":"' + 'z'.repeat(4096) + '"}'));
    },
    cancel() {
      return new Promise<void>(() => undefined); // never settles
    },
  });
  const answers = [
    () => new Response(oversized, { status: 400 }),
    () => new Response(hangingCancel, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  assert.equal(await r.register(), false);
  assert.ok(pulled <= 1024, `pulled ${pulled}, bounded by the 1 KiB refusal read`);
  assert.ok(logs[0]!.includes('(bad_offer:'), logs[0]);
  assert.equal(await r.register(), false, 'a hanging cancel does not hang register()');
  assert.ok(logs[1]!.includes('(bad_url:'), logs[1]);
  r.stop();
});

test('a refusal interleaving empty reads with single bytes still settles at the deadline', async () => {
  const logs: string[] = [];
  let step = 0;
  const res = {
    status: 400,
    body: {
      getReader: () => ({
        read: async () => {
          const at = step++;
          return at % 100 === 99
            ? { done: false, value: new Uint8Array([0x78]) }
            : { done: false, value: new Uint8Array(0) };
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }),
      cancel: async () => undefined,
    },
  };
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => res) as unknown as typeof fetch,
    schedule: () => () => undefined,
  });
  const started = Date.now();
  assert.equal(await r.register(), false);
  assert.ok(Date.now() - started < 4000, `register settled in ${Date.now() - started} ms, near the 1.5 s deadline`);
  assert.equal(logs[0], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'the trickled refusal logs the status alone');
  r.stop();
});

test('a refusal without BYOB is not read through a default reader; the status alone is logged', async () => {
  const logs: string[] = [];
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(64 * 1024 * 1024).fill(0x61));
    },
    cancel() {
      cancelled = true;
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
  assert.equal(logs[0], `register with ${DOOR_URL} answered 400; trying again in 60 s`, 'no reason is read from a non-BYOB body');
  assert.equal(cancelled, true, 'the non-BYOB body is cancelled without being read');
  assert.ok(pulls <= 1, `pulled ${pulls} times, the oversized chunk is never drained`);
  r.stop();
});
