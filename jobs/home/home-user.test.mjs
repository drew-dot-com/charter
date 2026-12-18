import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'home-user.sh');

test('a planted authorized_keys/environment symlink is replaced, not followed', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'charter-home-user-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ssh'));
  const victim = join(home, 'victim');
  writeFileSync(victim, 'ORIGINAL');
  symlinkSync(victim, join(home, '.ssh', 'authorized_keys'));
  symlinkSync(victim, join(home, '.ssh', 'environment'));
  const r = spawnSync('sh', [SCRIPT], {
    env: { PATH: process.env.PATH, HOME: home, SSH_KEYS: 'ssh-ed25519 AAAA test', CHARTER_LEASE_ID: 'abc' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL');
  assert.equal(lstatSync(join(home, '.ssh', 'authorized_keys')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(home, '.ssh', 'authorized_keys'), 'utf8'), 'ssh-ed25519 AAAA test\n');
  assert.match(readFileSync(join(home, '.ssh', 'environment'), 'utf8'), /CHARTER_LEASE_ID=abc/);
  assert.equal(statSync(join(home, '.ssh', 'authorized_keys')).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, '.ssh')).mode & 0o777, 0o700);
});
