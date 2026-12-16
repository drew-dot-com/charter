// The card server as boot.sh runs it: card.json present, config/resident-facts.md absent
// (the README allows that). A GET /about must answer 503 and leave the server up, so the
// card the door reads hourly keeps answering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

async function freePort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

test('a missing resident-facts.md answers 503 on /about and the card keeps answering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-card-'));
  await copyFile(join(here, 'card-server.mjs'), join(dir, 'card-server.mjs'));
  await writeFile(join(dir, 'card.json'), '{"name":"resident"}\n');
  const port = await freePort();
  const child = spawn(process.execPath, [join(dir, 'card-server.mjs')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const base = `http://127.0.0.1:${port}`;
  try {
    let card;
    for (let i = 0; i < 50 && !card; i++) {
      try {
        card = await fetch(`${base}/.well-known/charter-card.json`);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(card, `card server never answered: ${stderr}`);
    assert.equal(card.status, 200);
    assert.equal(await card.text(), '{"name":"resident"}\n');

    const about = await fetch(`${base}/about`);
    assert.equal(about.status, 503);
    assert.equal(await about.text(), 'unavailable\n');
    assert.equal(child.exitCode, null, `card server died on /about: ${stderr}`);

    const again = await fetch(`${base}/.well-known/charter-card.json`);
    assert.equal(again.status, 200);
    assert.equal(await again.text(), '{"name":"resident"}\n');

    // Files are read per request: facts added later serve without a restart.
    await mkdir(join(dir, 'config'));
    await writeFile(join(dir, 'config', 'resident-facts.md'), 'about this resident\n');
    const later = await fetch(`${base}/about`);
    assert.equal(later.status, 200);
    assert.equal(await later.text(), 'about this resident\n');
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a mistyped PORT is refused, instead of listening on a random port or throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-card-'));
  await copyFile(join(here, 'card-server.mjs'), join(dir, 'card-server.mjs'));
  await writeFile(join(dir, 'card.json'), '{"name":"resident"}\n');
  try {
    for (const bad of ['', 'abc', '99999', '8080.5']) {
      const child = spawn(process.execPath, [join(dir, 'card-server.mjs')], {
        env: { ...process.env, PORT: bad },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      const code = await Promise.race([
        new Promise((resolve) => child.on('exit', resolve)),
        new Promise((resolve) => setTimeout(() => resolve('still running'), 3000)),
      ]);
      child.kill();
      assert.equal(code, 2, `PORT=${JSON.stringify(bad)}: ${stderr}`);
      assert.match(stderr, /PORT must be a port number/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
