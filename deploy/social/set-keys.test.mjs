import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'set-keys.sh');

test('set-keys: an ssh host starting with - is refused before any secret is asked for', () => {
  // ssh would read -oProxyCommand=... as an option and run it locally, not as a destination.
  const r = spawnSync('bash', [SCRIPT, 'gemini', '-oProxyCommand=echo pwned'], { input: '', encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /must not start with '-'/);
  assert.doesNotMatch(r.stdout + r.stderr, /Paste|pwned\n/);
});

test('set-keys: an extra argument is refused instead of silently ignored', () => {
  const r = spawnSync('bash', [SCRIPT, 'gemini', 'toonbox', 'extra'], { input: '', encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: bash deploy\/social\/set-keys\.sh/);
});
