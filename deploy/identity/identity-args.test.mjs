import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// A key path that does not exist: a refused command line exits 2 before the key is read,
// so nothing here can reach the network or send a transaction.
const run = (script, args) => spawnSync(process.execPath, [join(here, script), ...args], { encoding: 'utf8' });

test('register refuses a mistyped --dry-run instead of ignoring it and sending', () => {
  const r = run('register.mjs', ['/nonexistent/identity.key', 'https://example.com/agent.json', '--dryrun']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /usage: register\.mjs/);
});

test('register refuses an extra positional argument', () => {
  const r = run('register.mjs', ['/nonexistent/identity.key', 'https://example.com/agent.json', 'extra', '--dry-run']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /usage: register\.mjs/);
});

test('set-uri refuses a mistyped --dry-run instead of ignoring it and sending', () => {
  const r = run('set-uri.mjs', ['/nonexistent/identity.key', '1229952', 'https://example.com/agent.json', '--dryrun']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /usage: set-uri\.mjs/);
});

test('set-uri refuses an extra positional argument', () => {
  const r = run('set-uri.mjs', ['/nonexistent/identity.key', '1229952', 'https://example.com/agent.json', 'extra', '--dry-run']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /usage: set-uri\.mjs/);
});
