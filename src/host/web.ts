import { request, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { isLive, webOff, webStatic } from '../lease.js';
import { asleep } from '../sleep.js';
import type { Lease } from '../types.js';
import { HOME_WEB_PORT, homeIdOfWebName, webPortOf, type HomeStore } from './homes.js';
import { serveSite, type SiteRead } from './site.js';
import type { LeaseStore } from './store.js';

export interface HomeWebDeps {
  /** The DNS name the homes' web names live under (CHARTER_HOME_WEB_DOMAIN). */
  domain: string;
  /**
   * The loopback port of a home's web server when a lease is running in it, 'stopped' when this host
   * holds the home but nothing runs in it, 'off' when the running lease has no web address (webOff),
   * `asleep` while the running lease's home sleeps, whatever its address serves when awake,
   * 'static' when it serves the home's published files and nothing else (webStatic),
   * undefined when it is no home of this host.
   */
  lookup: (homeId: string) => { port: number } | { asleep: true; wakeAt?: number } | 'static' | 'stopped' | 'off' | undefined;
  /** The files published in the home now (site.ts). Left out: there are none. */
  site?: (homeId: string) => Promise<SiteRead>;
  /** How long a home may take to start answering, in ms. Default 60 s. */
  timeoutMs?: number;
  /**
   * How often an in-flight request re-reads `lookup`, in ms. Default 5 s. A home taken down
   * (or stopped, or gone) mid-request has its stream cut at the next re-read, so a slow drip
   * cannot keep a taken-down address serving past the takedown.
   */
  recheckMs?: number;
  log?: (m: string) => void;
}

/** Headers that belong to one connection, not to the request or the answer. */
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade']);

function note(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`${text}\n`);
}

type Looked = ReturnType<HomeWebDeps['lookup']>;
/** What a home answers while nothing in it may be read or asked. */
type NotServing = 'off' | 'stopped' | { asleep: true; wakeAt?: number };

function notServing(home: Looked): home is NotServing {
  return home === 'off' || home === 'stopped' || (typeof home === 'object' && 'asleep' in home);
}

/** Answers for a home that is not serving. A request never wakes one: anyone can send it, and the renter pays for the time awake. */
function refuse(res: ServerResponse, home: NotServing): void {
  if (home === 'off') return note(res, 404, 'This home has no web address.');
  if (home === 'stopped') return note(res, 503, 'This home is not running.');
  if (home.wakeAt === undefined) return note(res, 503, 'This home is asleep.');
  if (!res.headersSent) res.setHeader('retry-after', String(Math.max(1, Math.ceil((home.wakeAt - Date.now()) / 1000))));
  return note(res, 503, `This home is asleep until ${new Date(home.wakeAt).toISOString()}.`);
}

function passed(headers: IncomingMessage['headers'], status?: number): Record<string, string | string[]> {
  const skip = new Set(HOP);
  // No body follows a 204 or a 304, whatever its head says, so its length is not passed on: the
  // Rattle host drops it too. Handed to Node with the status, it cuts the answer off whole.
  if (status === 204 || status === 304) {
    skip.add('content-length');
    skip.add('transfer-encoding');
  }
  const conn = headers.connection;
  const connRaw = Array.isArray(conn) ? conn.join(',') : (conn ?? '');
  for (const token of connRaw.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) skip.add(name);
  }
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !skip.has(k.toLowerCase())) out[k] = v;
  return out;
}

/** Whether a TLS certificate may be issued for `name`: only a home this host holds (Caddy's on-demand `ask`). */
export function webAsk(deps: HomeWebDeps, name: string | undefined): boolean {
  const id = homeIdOfWebName(name, deps.domain);
  if (id === undefined) return false;
  const home = deps.lookup(id);
  return home !== undefined && home !== 'off';
}

/** The lease running in a home, or undefined. */
export function runningLease(store: LeaseStore, homeId: string): Lease | undefined {
  return store.all().find((l) => l.homeId === homeId && isLive(l) && l.state === 'running');
}

/** `lookup` over the host's own records: a home answers only while a lease is running in it. */
export function homeWebLookup(store: LeaseStore, homes: HomeStore): HomeWebDeps['lookup'] {
  return (homeId) => {
    const rec = homes.get(homeId);
    if (!rec) return undefined;
    const running = runningLease(store, homeId);
    if (!running) return 'stopped';
    if (webOff(running)) return 'off';
    if (asleep(running)) return { asleep: true, ...(running.sleep!.wakeAt !== undefined ? { wakeAt: running.sleep!.wakeAt } : {}) };
    return webStatic(running) ? 'static' : { port: webPortOf(rec) };
  };
}

/**
 * The host's web router: the Host header names a home, and the request goes to that home's web port on
 * the host's loopback. It listens on loopback behind the host's TLS front, which is the only caller.
 * The home sees the public name as Host. Plain HTTP requests only: no WebSocket upgrade.
 * A home whose address is static is never connected to, whatever it runs: the answer is a file from the host's
 * copy of its published folder. With full web the same files answer a GET while nothing in the home does.
 * On any name that is no home, `GET /ask?domain=<name>` answers Caddy's on-demand TLS question (webAsk).
 */
export function homeWebHandler(deps: HomeWebDeps): RequestListener {
  return (req, res) => {
    const id = homeIdOfWebName(req.headers.host, deps.domain);
    const home = id === undefined ? undefined : deps.lookup(id);
    if (id === undefined) {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://router');
      } catch {
        return note(res, 400, 'Bad request.');
      }
      if (url.pathname === '/ask') {
        const ok = webAsk(deps, url.searchParams.get('domain') ?? undefined);
        return note(res, ok ? 200 : 404, ok ? 'ok' : 'There is no home at this name.');
      }
    }
    if (id === undefined || home === undefined) return note(res, 404, 'There is no home at this name.');
    if (notServing(home)) return refuse(res, home);
    // The lookup above is not the last word: it is re-read while the request is in flight, and the answer is cut
    // once this home no longer answers the same way (taken down, stopped, gone, or static now). Without this, a
    // slow stream keeps serving a taken-down address for as long as the client holds the connection.
    const same = (now: Looked): boolean =>
      typeof home === 'object' ? typeof now === 'object' && 'port' in now && now.port === home.port : now === home;
    const look = (): Looked => {
      try {
        return deps.lookup(id);
      } catch {
        return undefined;
      }
    };
    const recheck = setInterval(() => {
      if (same(look())) return;
      clearInterval(recheck);
      // With a home's server behind it, 'close' below releases that too.
      res.destroy();
    }, deps.recheckMs ?? 5_000);
    recheck.unref();
    res.on('close', () => clearInterval(recheck));

    /** Answers from the published files; with none to serve, `otherwise`. */
    const serve = async (otherwise?: () => void): Promise<void> => {
      // Asleep, stopped or taken down since: there is no box to read the files from.
      const before = look();
      if (!same(before)) return refuse(res, notServing(before) ? before : 'stopped');
      let site: SiteRead | undefined;
      try {
        site = deps.site ? await deps.site(id) : 'none';
      } catch (e) {
        deps.log?.(`home ${id}: published files not read: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (res.destroyed) return;
      // Reading took a while: an address taken down meanwhile is not answered.
      const now = look();
      if (!same(now)) return refuse(res, notServing(now) ? now : 'stopped');
      if (otherwise && (site === undefined || site === 'none')) return otherwise();
      if (site === undefined) return note(res, 503, 'The files published here cannot be read right now.');
      serveSite(site, req, res);
    };
    if (home === 'static') {
      req.resume();
      return void serve();
    }
    // An answer with no body to come: a 204, a 304, or any answer to HEAD. Bytes a home sends
    // after such a head are no body, and Node's parser calls them an error on its connection;
    // the answer itself is whole by then, so it is ended, not cut, as the Rattle host has it.
    let whole = false;
    const up = request(
      { host: '127.0.0.1', port: home.port, method: req.method, path: req.url, headers: passed(req.headers), timeout: deps.timeoutMs ?? 60_000 },
      (answer) => {
        // The timeout is for starting to answer: a stream already under way (SSE, a slow
        // download) may idle far longer than that between chunks and must not be cut.
        up.setTimeout(0);
        whole = answer.statusCode === 204 || answer.statusCode === 304 || req.method === 'HEAD';
        res.writeHead(answer.statusCode ?? 502, passed(answer.headers, answer.statusCode));
        answer.pipe(res);
        answer.on('error', () => (whole && !res.writableEnded ? res.end() : res.destroy()));
      },
    );
    up.on('timeout', () => {
      timedOut = true;
      up.destroy(new Error('timeout'));
    });
    let timedOut = false;
    up.on('error', () => {
      if (whole && !res.writableEnded && !res.destroyed) return void res.end();
      if (res.headersSent || res.destroyed) return void res.destroy();
      const nothing = () => note(res, 502, `Nothing in this home is answering on port ${HOME_WEB_PORT}.`);
      if (timedOut || (req.method !== 'GET' && req.method !== 'HEAD')) return nothing();
      void serve(nothing);
    });
    req.on('aborted', () => up.destroy());
    // Once answering starts there is no socket timeout left to reap an abandoned stream, and
    // 'aborted' does not fire for a completed GET: if the caller goes away mid-answer, release
    // the home. On a normal finish this fires after the answer has ended, so it is a no-op.
    res.on('close', () => up.destroy());
    req.pipe(up);
  };
}
