import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEED = join(dirname(fileURLToPath(import.meta.url)), 'seed.sh');

test('a symlink planted on the home disk is refused, instead of seed following it as root', (t) => {
  const disk = mkdtempSync(join(tmpdir(), 'charter-seed-disk-'));
  const victim = mkdtempSync(join(tmpdir(), 'charter-seed-victim-'));
  t.after(() => { rmSync(disk, { recursive: true, force: true }); rmSync(victim, { recursive: true, force: true }); });
  writeFileSync(join(victim, 'keep'), 'ORIGINAL');
  mkdirSync(join(disk, 'sys'));
  symlinkSync(victim, join(disk, 'sys', 'charter-home'));
  const r = spawnSync('sh', [SEED, 'charter-home'], {
    env: { PATH: process.env.PATH, CHARTER_SEED_DISK: disk },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /symlink/);
  assert.equal(readFileSync(join(victim, 'keep'), 'utf8'), 'ORIGINAL');
  assert.equal(existsSync(join(victim, '.seeded')), false);
});
