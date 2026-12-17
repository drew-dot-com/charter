import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// The pasted value used to have every whitespace character silently removed, so a paste of
// "abc def" was stored as the different secret "abcdef" and only failed later, at auth time,
// with nothing naming the cause. A value holding whitespace is refused before anything is sent.
test('a pasted secret holding whitespace is refused, instead of stored with the space removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-set-keys-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const sent = join(dir, 'sent');
    writeFileSync(join(bin, 'ssh'), `#!/bin/sh\ncat > "${sent}"\n`);
    chmodSync(join(bin, 'ssh'), 0o755);
    const run = (input) =>
      spawnSync('bash', [join(here, 'set-keys.sh'), 'gemini', 'testhost'], {
        input,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });

    const bad = run('abc def\n');
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /contains whitespace/);
    assert.equal(existsSync(sent), false, 'nothing may be sent for a refused value');

    const good = run('abc123\n');
    assert.equal(good.status, 0, good.stderr);
    assert.equal(readFileSync(sent, 'utf8'), 'GEMINI_API_KEY=abc123\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
