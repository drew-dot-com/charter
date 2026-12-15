import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// This script spends real USDC when it is not a dry run, and it used to decide that with
// argv.includes('--dry-run') alone: a mistyped flag (--dryrun, --help, --rentt) was not a
// dry run, so with BAZAAR_KEY_FILE set it fell through to the paid tick. An argument the
// script does not know must be refused before it reads offers or touches a key.
const script = fileURLToPath(new URL('./bazaar-tick.mjs', import.meta.url));

for (const flag of ['--dryrun', '--help', '--rentt', 'dry-run']) {
  test(`bazaar-tick refuses the unknown argument ${flag} instead of paying`, () => {
    const env = { ...process.env, CHARTER_DOOR_URL: 'http://127.0.0.1:1' };
    delete env.BAZAAR_KEY_FILE;
    const run = spawnSync(process.execPath, [script, flag], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /unknown argument/);
    assert.match(run.stderr, /usage: node scripts\/bazaar-tick\.mjs \[--dry-run\] \[--rent\]/);
  });
}
