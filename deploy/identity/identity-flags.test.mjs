// A mistyped flag must be refused before the key file is even read: ignoring
// an unknown --flag would turn `--dryrun` into the real on-chain transaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

for (const [script, argv] of [
  ['register.mjs', ['/no/such/key', 'https://example.com/agent.json', '--dryrun']],
  ['register.mjs', ['/no/such/key', 'https://example.com/agent.json', '--dry-run', 'extra']],
  ['set-uri.mjs', ['/no/such/key', '1229952', 'https://example.com/agent.json', '--dryrun']],
  ['set-uri.mjs', ['/no/such/key', '1229952', 'https://example.com/agent.json', '--dry-run', 'extra']],
]) {
  test(`${script} refuses ${argv.at(-1)} instead of ignoring it`, () => {
    const r = spawnSync(process.execPath, [join(here, script), ...argv], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /usage:/);
  });
}
