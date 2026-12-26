// Unlisted behavioral differences between the Rattle host (rattle/host/, rattle/base/src/http/relay.rt)
// and the TypeScript host (src/host/, src/jobs.ts) for drew-dot-com/charter#3171.
// None of these are listed in rattle/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signDoorRequest } from '../door-auth.js';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { DOOR, ORIGIN } from './programs.js';
import { PRICE, offerOf } from './tills.js';
import { archive, keyOf, raw, rawHome, up, webHost } from './webs.js';
import { World } from './world.js';

const skip = coreRunsHere();

const FILES = { 'index.html': '<h1>home</h1>' };

// Helper: open a home, tick once, publish a static site, and configure WEB='1' (live proxy + static fallback).
async function upWithSite(t: Parameters<Parameters<typeof test>[2]>[0], kind: 'ours' | 'theirs') {
  const { w, port } = await webHost(t, kind);
  const a = await up(w, 0);
  w.town.published.set(`charter-${a.id}`, archive(FILES));
  const set = await w.ask('POST', `/v1/leases/${a.id}/web`, { web: true });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  return { w, port, a };
}

// 1. Web router serves /home/tenant/charter-public instead of returning 502 (or relaying)
//    when a live home rejects the request via a response head Rattle refuses.
//    - Rattle: rattle/base/src/http/relay.rt:550-589 maps rejected head to Relayed::NoAnswer { is_late: false };
//      rattle/host/src/web.rt:402-404 treats that identically to ECONNREFUSED and calls serve().
//    - TS: src/host/web.ts:168-189 relays the home's response directly.
//    - Which host is right: Rattle's design intent is 502 for rejected/ambiguous response heads
//      (rattle/README.md:923-925), never substituting unrelated static files from charter-public.
test('unlisted #1: rejected home response head falls back to charter-public on Rattle instead of 502', { skip, timeout: 60_000 }, async (t) => {
  const rejectedHeads: Record<string, string> = {
    'connection names host': 'HTTP/1.1 200 OK\r\nConnection: host\r\nContent-Length: 2\r\n\r\nhi',
    'connection names content-length': 'HTTP/1.1 200 OK\r\nConnection: content-length\r\nContent-Length: 2\r\n\r\nhi',
    'connection names transfer-encoding': 'HTTP/1.1 200 OK\r\nConnection: transfer-encoding\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n',
    'duplicate chunked': 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n',
    'non-ascii reason byte': 'HTTP/1.1 200 \xe9\r\nContent-Length: 2\r\n\r\nhi',
    'http 1.0 chunked': 'HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n',
    'leading-zero length': 'HTTP/1.1 200 OK\r\nContent-Length: 00000000000000000002\r\n\r\nhi',
  };
  const runKind = async (kind: 'ours' | 'theirs') => {
    const out: Record<string, string> = {};
    await t.test(kind, async (st) => {
      const { port, a } = await upWithSite(st, kind);
      let answer = '';
      await rawHome(st, a.port, (s) => s.end(answer, 'latin1'));
      for (const [about, bytes] of Object.entries(rejectedHeads)) {
        answer = bytes;
        out[about] = (await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`)).text;
      }
    });
    return out;
  };
  const ours = await runKind('ours');
  const theirs = await runKind('theirs');
  for (const about of Object.keys(rejectedHeads)) {
    // TS relays the home response (200 with body "hi"); Rattle serves charter-public/index.html ("<h1>home</h1>") with 200.
    assert.ok(ours[about]!.includes('<h1>home</h1>'), `ours (${about}): expected static fallback, got ${ours[about]}`);
    assert.match(theirs[about]!, /^HTTP\/1\.1 200 /, `theirs (${about}): expected live 200 relay, got ${theirs[about]}`);
    assert.ok(theirs[about]!.includes('hi'), `theirs (${about}): expected home body, got ${theirs[about]}`);
  }
});

// 1b. Isolated case for home status 099: Rattle falls back to charter-public/index.html,
//     while TS passes 99 straight to res.writeHead() (src/host/web.ts:174), throwing an uncaught
//     ERR_HTTP_INVALID_STATUS_CODE and exiting the TS host process.
test('unlisted #1b: home status 099 falls back to charter-public on Rattle and crashes TS host', { skip, timeout: 60_000 }, async (t) => {
  const status099 = 'HTTP/1.1 099 x\r\nContent-Length: 2\r\n\r\nhi';
  let oursText = '';
  let theirsText = '';
  let theirsErrors = '';
  await t.test('ours', async (st) => {
    const { port, a } = await upWithSite(st, 'ours');
    await rawHome(st, a.port, (s) => s.end(status099, 'latin1'));
    oursText = (await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`)).text;
  });
  await t.test('theirs', async (st) => {
    const { w, port, a } = await upWithSite(st, 'theirs');
    await rawHome(st, a.port, (s) => s.end(status099, 'latin1'));
    const res = await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`);
    await w.ended;
    theirsText = res.text;
    theirsErrors = w.errors;
  });
  assert.ok(oursText.includes('<h1>home</h1>'), `ours (status 099): expected static fallback, got ${oursText}`);
  assert.equal(theirsText, '', `theirs (status 099): expected dropped socket on host exit, got ${theirsText}`);
  assert.ok(theirsErrors.includes('ERR_HTTP_INVALID_STATUS_CODE'), `theirs (status 099): expected ERR_HTTP_INVALID_STATUS_CODE, got ${theirsErrors}`);
});

// 2. Web router connects to the home first and turns rejected client chunked request bodies
//    into 502 (POST) or charter-public fallback (GET/HEAD) instead of 400 (or forwarding).
//    - Rattle: rattle/base/src/http/relay.rt:105, 453-455, 550-552; rattle/host/src/web.rt:402-405.
//    - TS: src/host/web.ts:168-195 (Node parses chunk framing before invoking homeWebHandler).
//    - Which host is right: 400 Bad Request without connecting to the home for invalid chunk syntax.
test('unlisted #2: rejected client chunked request body returns 502 or static site on Rattle', { skip, timeout: 60_000 }, async (t) => {
  const runKind = async (kind: 'ours' | 'theirs') => {
    let getText = '', postText = '', extText = '';
    await t.test(kind, async (st) => {
      const { port, a } = await upWithSite(st, kind);
      await rawHome(st, a.port, (s) => s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
      getText = (await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nzz\r\n\r\n`)).text;
      postText = (await raw(port, `POST / HTTP/1.1\r\nHost: ${a.name}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nzz\r\n\r\n`)).text;
      extText = (await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0;e=${'a'.repeat(8300)}\r\n\r\n`)).text;
    });
    return { getText, postText, extText };
  };
  const ours = await runKind('ours');
  const theirs = await runKind('theirs');
  assert.ok(ours.getText.includes('<h1>home</h1>'), `ours bad_chunk_get: ${ours.getText}`);
  assert.match(theirs.getText, /^HTTP\/1\.1 400 /, `theirs bad_chunk_get: ${theirs.getText}`);
  assert.match(ours.postText, /^HTTP\/1\.1 502 /, `ours bad_chunk_post: ${ours.postText}`);
  assert.match(theirs.postText, /^HTTP\/1\.1 400 /, `theirs bad_chunk_post: ${theirs.postText}`);
  assert.ok(ours.extText.includes('<h1>home</h1>'), `ours big_ext_get: ${ours.extText}`);
  assert.match(theirs.extText, /^HTTP\/1\.1 200 /, `theirs big_ext_get: ${theirs.extText}`);
});

// 3. POST /v1/leases/:id/ticks with non-canonical integer index (0.0) credits on TS; Rattle returns 400.
//    - Rattle: rattle/host/src/leasing.rt:189-192 + rattle/base/src/json.rt:372-376 require Json::Int.
//    - TS: src/host/server.ts:38-40, 253-256 uses Number.isSafeInteger(v) && v >= 0.
//    - Which host is right: TS per RFC 8259, or Rattle if canonical integer JSON is the contract (matching /sleep).
test('unlisted #3: POST /v1/leases/:id/ticks rejects non-canonical index 0.0 on Rattle', { skip, timeout: 60_000 }, async (t) => {
  const ours = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
  const theirs = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '3' });
  await ours.start('ours');
  await theirs.start('theirs');
  const oo = await ours.open(homeJob(keyOf(0)));
  const to = await theirs.open(homeJob(keyOf(0)));
  const postRawTick = async (w: World, leaseId: string, text: string) => {
    const path = `/v1/leases/${leaseId}/ticks`;
    const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, text, Date.now());
    const paidFetch = w.payer.paidFetch(offerOf(), PRICE);
    const r = await paidFetch(ORIGIN + path, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: text,
    });
    return r.status;
  };
  const o = await postRawTick(ours, String(oo.json.leaseId), '{"index":0.0}');
  const th = await postRawTick(theirs, String(to.json.leaseId), '{"index":0.0}');
  assert.equal(o, 400, `ours tick 0.0: ${o}`);
  assert.equal(th, 200, `theirs tick 0.0: ${th}`);
});
