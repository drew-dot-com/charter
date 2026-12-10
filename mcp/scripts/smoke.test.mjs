// The smoke script spends from the key file's wallet unless --free is given, so an
// argument it does not know (a typoed --free above all) must be refused before it
// connects, never read as "not --free, so pay".
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const smoke = join(dirname(fileURLToPath(import.meta.url)), 'smoke.mjs');

for (const args of [['--frea'], ['--dry-run'], ['--free', 'extra'], ['--free', '--free']]) {
  test(`smoke refuses ${args.join(' ')} instead of making the paid call`, () => {
    const r = spawnSync(process.execPath, [smoke, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, `stderr: ${r.stderr}`);
    assert.match(r.stderr, /usage: node scripts\/smoke\.mjs \[--free\]/);
    assert.doesNotMatch(r.stdout, /tools:/);
  });
}
