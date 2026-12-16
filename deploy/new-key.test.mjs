// The key-making scripts take exactly one argument, the out file. A mistyped flag in front of it
// (--dry-run, --help) or an extra argument after it is a usage error that writes nothing: before
// this, the first argument was the path whatever it said, so `--dry-run /path` wrote a fresh key
// to a file named --dry-run in the working directory and printed its address as if all was well.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = ['allow/new-allow-key.mjs', 'door/new-claim-key.mjs', 'door/new-payer-key.mjs', 'fund/new-fund-key.mjs'];

test('a key script refuses a flag or an extra argument instead of writing a key', () => {
  for (const script of SCRIPTS) {
    const dir = mkdtempSync(join(tmpdir(), 'charter-new-key-'));
    try {
      const out = join(dir, 'key');
      for (const args of [['--dry-run', out], ['--help'], [out, 'extra'], []]) {
        const r = spawnSync(process.execPath, [join(here, script), ...args], { cwd: dir, encoding: 'utf8' });
        assert.equal(r.status, 2, `${script} ${args.join(' ')}: ${r.stdout} ${r.stderr}`);
        assert.match(r.stderr, /usage:/, `${script} ${args.join(' ')}`);
        assert.equal(existsSync(out), false, `${script} wrote the key file`);
        assert.equal(existsSync(join(dir, '--dry-run')), false, `${script} wrote a file named --dry-run`);
        assert.equal(existsSync(join(dir, '--help')), false, `${script} wrote a file named --help`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
