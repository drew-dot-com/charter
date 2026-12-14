import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A port nothing is listening on right now, for the card server child to take. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

test('the resident card server sends Access-Control-Allow-Origin: * on the card, so the /residents page can read it', async () => {
  // Run the deploy script as boot.sh does: copied beside its card.json and config/resident-facts.md.
  const dir = mkdtempSync(join(tmpdir(), 'card-server-'));
  writeFileSync(join(dir, 'card-server.mjs'), readFileSync(new URL('../../deploy/resident/card-server.mjs', import.meta.url), 'utf8'));
  writeFileSync(join(dir, 'card.json'), '{"name":"charterresident","about":"a resident","services":[]}');
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config', 'resident-facts.md'), 'facts\n');
  const port = await freePort();
  const child = spawn(process.execPath, [join(dir, 'card-server.mjs')], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    let card: Response | undefined;
    for (let i = 0; i < 100 && !card; i++) {
      try {
        card = await fetch(`${base}/.well-known/charter-card.json`);
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(card, 'the card server answered');
    assert.equal(card.status, 200);
    assert.equal(card.headers.get('access-control-allow-origin'), '*');
    assert.equal(((await card.json()) as { name: string }).name, 'charterresident');
    assert.equal((await fetch(`${base}/about`)).status, 200);
  } finally {
    child.kill();
  }
});
