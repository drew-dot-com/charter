import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Lease } from '../types.js';
import type { Site } from './site.js';
import { HomeStore } from './homes.js';
import { LeaseStore } from './store.js';
import { homeWebHandler, homeWebLookup, note, webAsk, type HomeWebDeps } from './web.js';

const DOMAIN = 'homes.example.net';
const ID = '0123456789abcdef';
const NAME = `h${ID}.${DOMAIN}`;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** A port nothing listens on: bound once, then closed. */
async function deadPort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

function read(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

/** One request to the router with a chosen Host header, as Caddy would send it. */
function call(port: number, host: string, opts: { method?: string; path?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/', headers: { host, ...opts.headers } },
      (res) => void read(res).then((body) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }), reject),
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** A router in front of `lookup`, and a way to stop it. */
async function router(lookup: HomeWebDeps['lookup'], opts: Partial<HomeWebDeps> = {}) {
  const server = createServer(homeWebHandler({ domain: DOMAIN, lookup, ...opts }));
  const port = await listen(server);
  return { port, server, close: () => new Promise((r) => server.close(r)) };
}

test('a request for a running home\'s name reaches the server in that home, and its answer comes back', async () => {
  const seen: { method?: string; url?: string; host?: string; body: string }[] = [];
  const home = createServer((req, res) => {
    void read(req).then((body) => {
      seen.push({ method: req.method, url: req.url, host: req.headers.host, body });
      res.writeHead(201, { 'content-type': 'application/json', 'x-from-home': 'yes' });
      res.end('{"ok":true}');
    });
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined));
  try {
    const res = await call(r.port, NAME, { method: 'POST', path: '/pay?x=1', body: 'hello', headers: { 'content-type': 'text/plain' } });
    assert.equal(res.status, 201);
    assert.equal(res.headers['x-from-home'], 'yes');
    assert.equal(res.body, '{"ok":true}');
    // The home sees the public name as Host, so an app can build its own links and x402 resource URLs.
    assert.deepEqual(seen, [{ method: 'POST', url: '/pay?x=1', host: NAME, body: 'hello' }]);
  } finally {
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('a name that is no home of this host answers 404', async () => {
  const r = await router(() => undefined);
  try {
    for (const host of [`h${'f'.repeat(16)}.${DOMAIN}`, DOMAIN, 'example.com', `x.${NAME}`]) {
      const res = await call(r.port, host);
      assert.equal(res.status, 404, host);
      assert.match(res.body, /no home/);
    }
  } finally {
    await r.close();
  }
});

test('a home that is not running answers 503 with a plain note', async () => {
  const r = await router(() => 'stopped');
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 503);
    assert.match(res.body, /not running/);
  } finally {
    await r.close();
  }
});

test('a sleeping home answers 503 with when it wakes, whatever the request, and is never asked to wake', async () => {
  const wakeAt = Date.now() + 3_600_000;
  let looks = 0;
  let home: { asleep: true; wakeAt?: number } = { asleep: true, wakeAt };
  const r = await router(() => (looks++, home));
  try {
    const res = await call(r.port, NAME, { method: 'POST', path: '/wake?wake=1', body: 'wake up' });
    assert.equal(res.status, 503);
    assert.equal(res.body, `This home is asleep until ${new Date(wakeAt).toISOString()}.\n`);
    const after = Number(res.headers['retry-after']);
    assert.ok(after > 3_590 && after <= 3_600, String(after));
    home = { asleep: true, wakeAt: 1 };
    assert.equal((await call(r.port, NAME)).headers['retry-after'], '1', 'due but still waiting for a slot');
    home = { asleep: true };
    const bare = await call(r.port, NAME);
    assert.equal(bare.body, 'This home is asleep.\n');
    assert.equal(bare.headers['retry-after'], undefined);
    assert.equal(looks, 3, 'one lookup each: the router has no other way to the host');
  } finally {
    await r.close();
  }
});

test('a running home with nothing listening on its web port answers 502', async () => {
  const port = await deadPort();
  const r = await router(() => ({ port }));
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 502);
    assert.match(res.body, /8080/);
  } finally {
    await r.close();
  }
});

test('webAsk: a certificate may be issued only for the name of a home this host holds, running or not', () => {
  const lookup: HomeWebDeps['lookup'] = (id) => (id === ID ? 'stopped' : undefined);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, NAME), true);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, `h${'f'.repeat(16)}.${DOMAIN}`), false);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, DOMAIN), false);
  assert.equal(webAsk({ domain: DOMAIN, lookup }, undefined), false);
});

test('the certificate question is answered on the router itself, at /ask on a name that is no home', async () => {
  const r = await router((id) => (id === ID ? 'stopped' : undefined));
  try {
    assert.equal((await call(r.port, '127.0.0.1', { path: `/ask?domain=${NAME}` })).status, 200);
    assert.equal((await call(r.port, '127.0.0.1', { path: `/ask?domain=h${'f'.repeat(16)}.${DOMAIN}` })).status, 404);
    assert.equal((await call(r.port, '127.0.0.1', { path: '/ask' })).status, 404);
  } finally {
    await r.close();
  }
});

test('homeWebLookup: a running lease gives the home\'s loopback web port; a held home with none is stopped', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  const lookup = homeWebLookup(store, homes);
  assert.equal(lookup(ID), undefined, 'no record: no home of this host');
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  assert.equal(lookup(ID), 'stopped');
  const lease: Lease = { id: 'l1', offerId: 'o', job: { image: 'charter-home', args: {} }, state: 'awaiting_first_tick', createdAt: 1, paidIntervals: 0, homeId: ID };
  store.put(lease);
  assert.equal(lookup(ID), 'stopped', 'opened but not paid: nothing runs yet');
  store.put({ ...lease, state: 'running', paidIntervals: 1 });
  assert.deepEqual(lookup(ID), { port: 23003 });
  store.put({ ...lease, state: 'closed' });
  assert.equal(lookup(ID), 'stopped');
});

test('homeWebLookup: a lease opened with WEB=0 (the door\'s "no web address") is off, though it runs', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  store.put({ id: 'l1', offerId: 'o', job: { image: 'charter-home', args: { WEB: '0' } }, state: 'running', createdAt: 1, paidIntervals: 1, homeId: ID });
  assert.equal(homeWebLookup(store, homes)(ID), 'off');
});

test('a home whose web address is off answers 404, and no certificate is issued for it', async () => {
  const r = await router(() => 'off');
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 404);
    assert.match(res.body, /no web address/);
    assert.equal(webAsk({ domain: DOMAIN, lookup: () => 'off' }, NAME), false);
  } finally {
    await r.close();
  }
});

test('taking a home\'s web address down cuts a stream already in flight', async () => {
  let n = 0;
  const home = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    // A drip well inside any inactivity timeout: only the takedown can end this stream.
    const drip = setInterval(() => res.write(`chunk${++n}\n`), 20);
    res.on('close', () => clearInterval(drip));
  });
  const homePort = await listen(home);
  let off = false;
  const r = await router(() => (off ? 'off' : { port: homePort }), { recheckMs: 25 });
  let req: ReturnType<typeof request> | undefined;
  try {
    const chunks: string[] = [];
    let closed = false;
    req = request({ host: '127.0.0.1', port: r.port, path: '/', headers: { host: NAME } }, (res) => {
      res.on('data', (c: Buffer) => chunks.push(c.toString()));
      res.on('end', () => (closed = true));
      res.on('error', () => (closed = true));
      res.on('aborted', () => (closed = true));
    });
    req.on('error', () => (closed = true));
    req.end();
    // The stream runs while the address is up...
    for (let i = 0; i < 100 && chunks.length < 3; i++) await new Promise((x) => setTimeout(x, 20));
    assert.ok(chunks.length >= 3, 'stream flowed while the home was up');
    assert.equal(closed, false);
    // ...and is cut once the address is taken down, not left dripping.
    off = true;
    for (let i = 0; i < 100 && !closed; i++) await new Promise((x) => setTimeout(x, 20));
    assert.equal(closed, true, 'stream was cut after the takedown');
    const settled = chunks.length;
    await new Promise((x) => setTimeout(x, 120));
    assert.equal(chunks.length, settled, 'no chunk arrived after the cut');
  } finally {
    req?.destroy();
    r.server.closeAllConnections();
    home.closeAllConnections();
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('the answer timeout bounds how long a home takes to start answering, not a stream already under way', async () => {
  const home = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first');
    setTimeout(() => res.end('second'), 200);
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 200);
    assert.equal(res.body, 'firstsecond');
  } finally {
    await r.close();
    await new Promise((x) => home.close(x));
  }
});

test('a home that does not start answering within the timeout answers 502', async () => {
  const home = createServer((_req, res) => {
    setTimeout(() => res.end('too late'), 200);
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 502);
  } finally {
    await r.close();
    home.closeAllConnections();
    await new Promise((x) => home.close(x));
  }
});

test('a client that disconnects mid-stream releases the upstream connection to the home', async () => {
  let homeClosed = false;
  const home = createServer((_req, res) => {
    res.on('close', () => { homeClosed = true; });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first');
    setTimeout(() => { if (!res.destroyed) res.end('second'); }, 5000).unref();
  });
  const homePort = await listen(home);
  const r = await router((id) => (id === ID ? { port: homePort } : undefined), { timeoutMs: 50 });
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: r.port, path: '/', headers: { host: NAME } }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => { /* our own destroy */ });
      req.end();
      setTimeout(() => reject(new Error('never received the first chunk')), 2000).unref();
    });
    const deadline = Date.now() + 1000;
    while (!homeClosed && Date.now() < deadline) await new Promise((x) => setTimeout(x, 20));
    assert.equal(homeClosed, true, 'the home still holds the abandoned stream open after the client went away');
  } finally {
    await r.close();
    home.closeAllConnections();
    await new Promise((x) => home.close(x));
  }
});

test('malformed request URL on non-home host answers 400 instead of throwing', async () => {
  const r = await router(() => undefined);
  try {
    const res = await call(r.port, '127.0.0.1', { path: '//[invalid' });
    assert.equal(res.status, 400);
  } finally {
    await r.close();
  }
});

test('headers named in Connection are stripped as hop-by-hop in both directions', async () => {
  let seenHeaders: Record<string, string | string[] | undefined> = {};
  const up = createServer((req, res) => {
    seenHeaders = req.headers;
    res.writeHead(200, { connection: 'x-up-secret', 'x-up-secret': 'drop', 'x-keep': 'yes' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => up.listen(0, '127.0.0.1', resolve));
  const upPort = (up.address() as AddressInfo).port;
  const r = await router(() => ({ port: upPort }));
  try {
    const res = await call(r.port, NAME, {
      headers: { connection: 'x-req-secret, keep-alive', 'x-req-secret': 'drop', 'x-pass': 'ok' },
    });
    assert.equal(res.status, 200);
    assert.equal(seenHeaders['x-req-secret'], undefined);
    assert.equal(seenHeaders['x-pass'], 'ok');
    assert.equal(res.headers['x-up-secret'], undefined);
    assert.equal(res.headers['x-keep'], 'yes');
  } finally {
    await r.close();
    await new Promise<void>((resolve) => up.close(() => resolve()));
  }
});

/** A home's own web server that counts what reaches it: in static mode nothing may. */
async function tenantServer() {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.end('dynamic');
  });
  const port = await listen(server);
  return { port, seen, close: () => new Promise((r) => server.close(r)) };
}

const SITE: Site = new Map([
  ['index.html', Buffer.from('<h1>home</h1>')],
  ['docs/index.html', Buffer.from('docs')],
  ['app.js', Buffer.from('1')],
  ['a b.txt', Buffer.from('space')],
  ['.well-known/card.json', Buffer.from('{}')],
]);

test('static: the router answers from the published files and the home\'s own server is never asked', async () => {
  const home = await tenantServer();
  const r = await router(() => 'static', { site: async () => SITE });
  try {
    const index = await call(r.port, NAME);
    assert.equal(index.status, 200);
    assert.equal(index.body, '<h1>home</h1>');
    assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(index.headers['x-content-type-options'], 'nosniff');
    assert.equal((await call(r.port, NAME, { path: '/app.js?v=1' })).headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal((await call(r.port, NAME, { path: '/a%20b.txt' })).body, 'space');
    assert.equal((await call(r.port, NAME, { path: '/.well-known/card.json' })).body, '{}');
    assert.equal((await call(r.port, NAME, { path: '/docs/' })).body, 'docs');
    const dir = await call(r.port, NAME, { path: '/docs?x=1' });
    assert.deepEqual([dir.status, dir.headers.location], [308, '/docs/?x=1']);
    const head = await call(r.port, NAME, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers['content-length'], head.body], [200, '13', '']);
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await call(r.port, NAME, { method, path: '/' });
      assert.deepEqual([res.status, res.headers.allow], [405, 'GET, HEAD'], method);
    }
    assert.equal(webAsk({ domain: DOMAIN, lookup: () => 'static' }, NAME), true, 'it has a certificate');
    assert.deepEqual(home.seen, []);
  } finally {
    await r.close();
    await home.close();
  }
});

test('static: a path that climbs, is hidden, is malformed or is not published answers 404', async () => {
  const r = await router(() => 'static', { site: async () => SITE });
  try {
    for (const path of ['/../secret', '/%2e%2e/secret', '/docs/..%2f..%2fetc/passwd', '/.env', '/nope', '/%zz', '/a%00b', '//evil.example/..', '/docs//']) {
      assert.equal((await call(r.port, NAME, { path })).status, 404, path);
    }
  } finally {
    await r.close();
  }
});

test('static: nothing published is 404 and says where files go; a site over the cap is refused whole; an unreadable one is 503', async () => {
  let site: () => Promise<Site | 'none' | 'too_big'> = async () => 'none';
  const r = await router(() => 'static', { site: () => site() });
  try {
    const none = await call(r.port, NAME);
    assert.equal(none.status, 404);
    assert.match(none.body, /\/home\/tenant\/charter-public/);
    site = async () => 'too_big';
    const big = await call(r.port, NAME, { path: '/index.html' });
    assert.equal(big.status, 503);
    assert.match(big.body, /20 MiB/);
    site = async () => { throw new Error('docker'); };
    assert.equal((await call(r.port, NAME)).status, 503);
  } finally {
    await r.close();
  }
});

test('static: an address taken down while the files are read is not answered', async () => {
  let mode: 'static' | 'off' = 'static';
  const r = await router(() => mode, { site: async () => { mode = 'off'; return SITE; } });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 404);
    assert.match(res.body, /no web address/);
  } finally {
    await r.close();
  }
});

test('full web: the home\'s own server answers first; with nothing on its port the published files do, for GET and HEAD', async () => {
  const home = await tenantServer();
  let port = home.port;
  const r = await router(() => ({ port }), { site: async () => SITE });
  try {
    assert.equal((await call(r.port, NAME)).body, 'dynamic');
    port = await deadPort();
    assert.equal((await call(r.port, NAME)).body, '<h1>home</h1>');
    assert.equal((await call(r.port, NAME, { method: 'POST', body: 'x' })).status, 502);
  } finally {
    await r.close();
    await home.close();
  }
  const bare = await router(() => ({ port }), { site: async () => 'none' });
  try {
    assert.equal((await call(bare.port, NAME)).status, 502, 'nothing published either');
  } finally {
    await bare.close();
  }
});

test('homeWebLookup: a lease with WEB=static is static', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  store.put({ id: 'l1', offerId: 'o', job: { image: 'charter-home', args: { WEB: 'static' } }, state: 'running', createdAt: 1, paidIntervals: 1, homeId: ID });
  assert.equal(homeWebLookup(store, homes)(ID), 'static');
});

test('a static home asleep answers 503 and its files are never read: there is no box to read them from', async () => {
  let reads = 0;
  const r = await router(() => ({ asleep: true }), { site: async () => (reads++, SITE) });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 503);
    assert.equal(res.body, 'This home is asleep.\n');
    assert.equal(reads, 0);
  } finally {
    await r.close();
  }
});

test('static: a home that falls asleep while its files are read says so, with when it wakes', async () => {
  const wakeAt = Date.now() + 600_000;
  let mode: 'static' | { asleep: true; wakeAt: number } = 'static';
  const r = await router(() => mode, { site: async () => { mode = { asleep: true, wakeAt }; return SITE; } });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 503);
    assert.match(res.body, /asleep until/);
    assert.ok(Number(res.headers['retry-after']) > 590);
  } finally {
    await r.close();
  }
});

test('full web: a home that falls asleep before its port refuses is not read for files', async () => {
  const port = await deadPort();
  let looks = 0;
  let reads = 0;
  const r = await router(() => (looks++ === 0 ? { port } : { asleep: true }), { site: async () => (reads++, SITE) });
  try {
    const res = await call(r.port, NAME);
    assert.equal(res.status, 503);
    assert.equal(res.body, 'This home is asleep.\n');
    assert.equal(reads, 0);
  } finally {
    await r.close();
  }
});

test('homeWebLookup: asleep wins over static and full web, an operator block wins over both, and static is back once awake', () => {
  const store = new LeaseStore();
  const homes = new HomeStore();
  homes.put({ homeId: ID, port: 22003, createdAt: 1, paidOnce: true });
  const look = homeWebLookup(store, homes);
  const put = (WEB: string | undefined, phase?: 'stopping' | 'asleep' | 'waking' | 'awake') =>
    store.put({ id: 'l1', offerId: 'o', job: { image: 'charter-home', args: WEB === undefined ? {} : { WEB } }, state: 'running', createdAt: 1, paidIntervals: 1, homeId: ID, ...(phase ? { sleep: { phase, hoursPerPaidHour: 12, wakeAt: 99 } } : {}) });
  for (const phase of ['stopping', 'asleep', 'waking'] as const) {
    for (const web of ['static', undefined]) {
      put(web, phase);
      assert.deepEqual(look(ID), { asleep: true, wakeAt: 99 }, `${web} ${phase}`);
    }
    put('0', phase);
    assert.equal(look(ID), 'off', phase);
  }
  put('static', 'awake');
  assert.equal(look(ID), 'static');
  put(undefined, 'awake');
  assert.deepEqual(look(ID), { port: 23003 });
});

/** A response that only records what note() does to it. */
function fakeRes(headersSent = false) {
  const seen: { status?: number; headers?: Record<string, string | number>; body?: string; destroyed?: boolean } = {};
  const res = {
    headersSent,
    writeHead(status: number, headers: Record<string, string | number>) { seen.status = status; seen.headers = headers; return res; },
    end(body?: string) { seen.body = body; return res; },
    destroy() { seen.destroyed = true; return res; },
  };
  return { seen, res: res as unknown as import('node:http').ServerResponse };
}

test('note: a short answer says its own byte length, and the note headers win over a caller in any casing', () => {
  const { seen, res } = fakeRes();
  note(res, 503, 'été', { 'retry-after': '30', 'Content-Length': '999', 'Content-Type': 'text/html', 'Cache-Control': 'public' });
  assert.equal(seen.status, 503);
  assert.equal(seen.body, 'été\n');
  assert.deepEqual(seen.headers, {
    'retry-after': '30',
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength('été\n'),
  });
});

test('note: 204 and 304 carry no body and no length, but keep the caller headers that are not the note own', () => {
  for (const status of [204, 304]) {
    const { seen, res } = fakeRes();
    note(res, status, 'gone', { 'retry-after': '30', 'Content-Length': '5' });
    assert.equal(seen.status, status);
    assert.equal(seen.body, undefined);
    assert.deepEqual(seen.headers, { 'retry-after': '30', 'cache-control': 'no-store' });
  }
});

test('note: headers already sent means the answer is cut, not written over', () => {
  const { seen, res } = fakeRes(true);
  note(res, 404, 'There is no home at this name.');
  assert.deepEqual(seen, { destroyed: true });
});

test('a HEAD for a name that is no home says the length of the answer it would have sent, with no body', async () => {
  const r = await router(() => undefined);
  try {
    const head = await call(r.port, `h${'f'.repeat(16)}.${DOMAIN}`, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers['content-length'], head.body], [404, String(Buffer.byteLength('There is no home at this name.\n')), '']);
  } finally {
    await r.close();
  }
});
