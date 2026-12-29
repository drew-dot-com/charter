import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const scripts = [
  'deploy/allow/new-allow-key.mjs',
  'deploy/door/new-claim-key.mjs',
  'deploy/door/new-payer-key.mjs',
  'deploy/fund/new-fund-key.mjs',
];

test('a key script refuses a flag or an extra argument, and writes no key', () => {
  for (const script of scripts) {
    // `--force <path>` used to write the key to a file literally named `--force` in the
    // working directory and print that key's address to fund; a second path was ignored.
    for (const args of [['--force', 'key'], ['key', 'extra']]) {
      const cwd = mkdtempSync(join(tmpdir(), 'charter-new-key-'));
      const run = spawnSync(process.execPath, [join(root, script), ...args], { cwd, encoding: 'utf8' });
      assert.equal(run.status, 2, `${script} ${args.join(' ')}: ${run.stderr}`);
      assert.deepEqual(readdirSync(cwd), [], `${script} wrote a file for ${args.join(' ')}`);
    }
  }
});
