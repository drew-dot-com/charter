import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./build-web.mjs', import.meta.url));

test('a flag-like or extra argument is refused with usage, and nothing is built', () => {
  for (const args of [['--out=dist'], ['--help'], ['dist', 'extra']]) {
    const cwd = mkdtempSync(join(tmpdir(), 'build-web-'));
    const run = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /usage: build-web\.mjs \[output folder\]/);
    assert.equal(existsSync(join(cwd, args[0])), false, `${args[0]} was created`);
  }
});
