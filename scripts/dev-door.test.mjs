import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'dev-door.ts');
const runRefused = (env) =>
  spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: join(here, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });

// A mistyped knob is refused by name instead of starting on NaN: a bad port
// crashed inside listen(), and a bad interval made every offer's
// intervalSeconds NaN.
test('dev-door refuses a port or interval that is not a usable number', () => {
  for (const [env, name] of [
    [{ DEV_DOOR_PORT: 'abc' }, /DEV_DOOR_PORT=abc is not a port from 1 to 65535/],
    [{ DEV_DOOR_PORT: '99999' }, /DEV_DOOR_PORT=99999 is not a port from 1 to 65535/],
    [{ DEV_INTERVAL_SECONDS: 'abc' }, /DEV_INTERVAL_SECONDS=abc is not a positive number of seconds/],
    [{ DEV_RATTLE: 'yes' }, /DEV_RATTLE=yes is not 0 or 1/],
  ]) {
    const result = runRefused(env);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, name);
  }
});

// DEV_RATTLE=0 is off: the string '0' is truthy, so it used to add the
// Rattle offer the operator had just switched off.
test('dev-door with DEV_RATTLE=0 serves only the two plain offers', async () => {
  const port = 18_900 + (process.pid % 500);
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: join(here, '..'),
    env: { ...process.env, DEV_DOOR_PORT: String(port), DEV_RATTLE: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('dev door on')) resolve();
      });
      child.on('exit', (code) => reject(new Error(`dev door exited early with ${code}`)));
      setTimeout(() => reject(new Error('dev door did not start in time')), 30_000);
    });
    const offers = await (await fetch(`http://127.0.0.1:${port}/v1/offers`)).json();
    assert.equal(offers.length, 2);
    assert.ok(offers.every((offer) => Number.isFinite(offer.intervalSeconds)));
  } finally {
    child.kill();
  }
});
