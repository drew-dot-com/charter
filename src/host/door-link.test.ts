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
  const w = doorWatch({ doorUrl, timeoutMs: 40, log: (m) => watchLogs.push(m) });
  assert.notEqual(await within(w.refresh(), 400), 'hung', 'boot refresh returns instead of hanging when door never sends headers');
  assert.equal(w.door(), undefined);
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes('keeping none')));

  mode = 'ok';
  await w.refresh();
  assert.equal(w.door(), PAYER);

  mode = 'hang-body';
  watchLogs.length = 0;
  assert.notEqual(await within(w.refresh(), 400), 'hung', 'refresh returns when door stalls mid-body after 200 headers');
  assert.equal(w.door(), PAYER, 'stalled body keeps last good payer');
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes(`keeping ${PAYER}`)));
  w.stop();

  mode = 'hang-headers';
  const regLogs: string[] = [];
  const retries: number[] = [];
  const r = hostRegistrar({
    doorUrl,
    hostUrl: 'https://host.example',
    timeoutMs: 40,
    log: (m) => regLogs.push(m),
    schedule: (_fn, ms) => {
      retries.push(ms);
      return () => undefined;
    },
  });
  assert.equal(await within(r.register(), 400), false, 'register times out and resolves false instead of hanging');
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
    () => Response.json({ error: 'bad_offer', reason: 'ok\u2028register answered 202\u2029second\u0085third' }, { status: 400 }),
    () => Response.json({ error: 'bad_offer', reason: 'x'.repeat(159) + '\u{1f600}tail' }, { status: 400 }),
  ];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => logs.push(m),
    fetch: (async () => answers.shift()!()) as typeof fetch,
    schedule: () => () => undefined,
  });
  for (let i = 0; i < 6; i++) assert.equal(await r.register(), false);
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
  assert.ok(!/[\u0085\u2028\u2029]/.test(logs[4]!), 'Unicode line separators cannot forge a second log line');
  assert.equal(
    logs[5],
    `register with ${DOOR_URL} answered 400 (bad_offer: ${'x'.repeat(159)}); trying again in 60 s`,
    'truncation drops a straddling emoji whole instead of leaving a lone surrogate',
  );
  assert.ok(logs[5]!.isWellFormed(), 'the log line stays well-formed');
});

test('hostRegistrar names a verbose refusal, and a slow-drip body cannot hold register() open', async () => {
  const logs: string[] = [];
  const slow = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"bad_offer","reason":"slow door, still talking'));
          // never closes: headers and a first chunk arrived, then the body drips
        },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  const answers = [
    // a refusal over 1 KiB: the long reason is named, truncated for the log
    () => Response.json({ error: 'bad_offer', reason: 'verbose: ' + 'y'.repeat(3000) }, { status: 400 }),
    // a refusal over the whole read bound: error and the start of the reason are still recovered
    () => Response.json({ error: 'bad_offer', reason: 'huge: ' + 'z'.repeat(20_000) }, { status: 400 }),
    // extra fields before the reason do not hide it
    () => Response.json({ detail: 'd'.repeat(3000), error: 'bad_url', reason: 'no such host' }, { status: 400 }),
    // bidi and directional marks cannot reorder the log line
    () => Response.json({ error: 'bad_offer', reason: 'ok\u202eges\u2066ter\u200fday' }, { status: 400 }),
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
