import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coreRunsHere } from '../door/test-core.js';

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

test('the committed Rattle programs were built from the committed source (else run rattle/build.sh)', () => {
  const rattle = fileURLToPath(new URL('../../rattle/', import.meta.url));
  const files = (readdirSync(rattle, { recursive: true }) as string[]).filter((f) => !f.startsWith('bin/') && f !== 'README.md' && statSync(join(rattle, f)).isFile()).sort();
  // As rattle/build.sh does: sha256 of `sha256sum`'s lines, files in byte order.
  const source = sha256(files.map((f) => `${sha256(readFileSync(join(rattle, f)))}  ./${f}\n`).join(''));
  const built = JSON.parse(readFileSync(join(rattle, 'bin/built.json'), 'utf8')) as { rattle: string; compiler: string; source: string; paid: string; floor: string; timeout: string; program: Record<string, string> };
  assert.equal(built.source, source);
  // The rules of paid time, of the one that is shown, and of deposits that ran out of time are those of charter-core: the two files of each that build.sh copies from there.
  for (const [rule, files] of [['paid', ['src/rules/paid.rt', 'specs/Paid.antt']], ['floor', ['src/rules/floor.rt', 'specs/Floor.antt']], ['timeout', ['src/rules/timeout.rt', 'specs/Timeout.antt']]] as const) {
    assert.equal(built[rule], sha256(Buffer.concat(files.map((f) => readFileSync(join(rattle, '../core', f))))), rule);
  }
  const programs = readdirSync(join(rattle, 'bin')).filter((f) => f !== 'built.json');
  assert.deepEqual(programs.sort(), ['base-check', 'base-serve', 'charter-door', 'charter-host']);
  assert.deepEqual(built.program, Object.fromEntries(programs.map((p) => [p, sha256(readFileSync(join(rattle, 'bin', p)))])));
  const script = readFileSync(join(rattle, 'build.sh'), 'utf8');
  assert.ok(script.includes(`RATTLE=${built.rattle}\n`) && script.includes(`COMPILER=${built.compiler}\n`));
  assert.ok(readFileSync(join(rattle, '../deploy/rattle/build-compiler.sh'), 'utf8').includes(`COMMIT=${built.rattle}\n`));
});

// Else each test of a Rattle program would be skipped there, and the check be green.
test('in CI, on Linux x64, the Rattle programs run', () => {
  if (process.env.CI === 'true' && process.platform === 'linux' && process.arch === 'x64') assert.equal(coreRunsHere(), false);
});

// And the tests of a full disk, here and in src/rattle-host, would be skipped for want of the small disk.
test('in CI, on Linux x64, there is a small disk to fill', () => {
  if (process.env.CI !== 'true' || process.platform !== 'linux' || process.arch !== 'x64') return;
  assert.ok(process.env.RATTLE_SMALL_DISK, 'RATTLE_SMALL_DISK is not set');
  const { blocks, bsize } = statfsSync(process.env.RATTLE_SMALL_DISK);
  assert.ok(blocks * bsize <= 64 * 1024, 'the disk of RATTLE_SMALL_DISK is not small');
});
