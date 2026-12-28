import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRattlePage } from '../../scripts/rattle-page.mjs';
import { CLOSING } from '../../web/rattle.js';
import { listedRegistry } from '../tenant/test-host.js';
import { rattlePageOn } from './config.js';
import { DoorLedger } from './ledger.js';
import { doorApp } from './server.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function start(rattlePage?: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'door-rattle-'));
  const webDir = join(dir, 'web');
  await buildRattlePage(root, webDir);
  writeFileSync(join(webDir, 'other.html'), 'another page');
  const server = doorApp({
    offers: async () => [],
    api: () => assert.fail('no host is called'),
    registry: listedRegistry(dir),
    ledger: new DoorLedger(join(dir, 'ledger.json')),
    x402: 'free-for-tests',
    dataDir: dir,
    webDir,
    ...(rattlePage === undefined ? {} : { rattlePage }),
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('on: GET /rattle is HTML with the fixed paragraph, and GET /v1/rattle-checks is the checks file', async (t) => {
  const { server, base } = await start(true);
  t.after(() => void server.close());

  const page = await fetch(`${base}/rattle`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type')!, /^text\/html/);
  assert.ok((await page.text()).replaceAll('&#39;', "'").includes(CLOSING));

  const rows = await fetch(`${base}/v1/rattle-checks`);
  assert.equal(rows.status, 200);
  assert.match(rows.headers.get('content-type')!, /^application\/json/);
  assert.deepEqual(await rows.json(), JSON.parse(readFileSync(join(root, 'docs', 'rattle-checks.json'), 'utf8')));
});

test('off, the default: the page, its file and its rows are 404 under every name, and the rest of the site is served', async (t) => {
  for (const off of [undefined, false]) {
    const { server, base } = await start(off);
    t.after(() => void server.close());
    const port = Number(new URL(base).port);
    // Sent as written: fetch would tidy the path first.
    const raw = (path: string) => new Promise<number>((done, fail) => request({ host: '127.0.0.1', port, path }, (res) => (res.resume(), done(res.statusCode!))).on('error', fail).end());
    for (const p of ['/rattle', '/rattle/', '/rattle?x=1', '/rattle.html', '/rattle.HTML', '/Rattle', '/rattle%2Ehtml', '/%72attle', '//rattle.html', '/./rattle', '/x/../rattle', '/rattle-checks.json', '/v1/rattle-checks', '/v1/rattle-checks/']) {
      assert.equal(await raw(p), 404, p);
    }
    assert.equal(await raw('/other'), 200);
  }
});

test('CHARTER_RATTLE_PAGE: only `on` serves the page', () => {
  assert.equal(rattlePageOn({ CHARTER_RATTLE_PAGE: 'on' }), true);
  assert.equal(rattlePageOn({ CHARTER_RATTLE_PAGE: ' on ' }), true);
  for (const v of [undefined, '', 'off', 'ON', 'yes', '1', 'true']) assert.equal(rattlePageOn(v === undefined ? {} : { CHARTER_RATTLE_PAGE: v }), false, String(v));
});
