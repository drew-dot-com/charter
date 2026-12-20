import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));

/** A stand-in for /opt/rattle whose driver is `driver`: $1 crate, $2 mode, $3 out. */
function box(driver) {
  const root = mkdtempSync(join(tmpdir(), 'rattle-home-'));
  cpSync(join(DIR, 'example'), join(root, 'example'), { recursive: true });
  const set = (text) => {
    writeFileSync(join(root, 'driver'), `#!/bin/sh\n${text}\n`);
    chmodSync(join(root, 'driver'), 0o755);
  };
  set(driver);
  const run = (...args) => spawnSync('sh', [join(DIR, 'rattle-crate'), ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, CHARTER_RATTLE_HOME: root } });
  return { root, run, set };
}

test('new makes a crate, prove and build call the driver with their mode, and a folder is never written over', () => {
  const b = box('echo "$2" > "$3/program"');
  assert.equal(b.run('new', 'hello').status, 0);
  assert.match(readFileSync(join(b.root, 'hello/src/main.rt'), 'utf8'), /result ≡ 2/);
  assert.ok(existsSync(join(b.root, 'hello/proofs/Lib.antt')));
  assert.equal(b.run('new', 'hello').status, 1);
  assert.match(b.run('prove', 'hello').stdout, /Rattle reported every proof checked/);
  assert.equal(readFileSync(join(b.root, 'hello/target/program'), 'utf8'), 'prove\n');
  assert.match(b.run('build', 'hello').stdout, /without proofs/);
  assert.equal(readFileSync(join(b.root, 'hello/target/program'), 'utf8'), 'unproved\n');
});

test('a refused crate leaves no program, not even an earlier one or a half-made one', () => {
  const b = box(': > "$3/program"');
  b.run('new', 'hello');
  assert.equal(b.run('prove', 'hello').status, 0);
  b.set('exit 1');
  const r = b.run('prove', 'hello');
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /every proof checked/);
  assert.ok(!existsSync(join(b.root, 'hello/target/program')));
  b.set(': > "$3/program"; exit 1');
  assert.equal(b.run('prove', 'hello').status, 1);
  assert.ok(!existsSync(join(b.root, 'hello/target/program')));
});

test('anything else is the usage, exit 2', () => {
  const b = box('exit 0');
  for (const args of [[], ['new'], ['verify', 'x'], ['prove', 'a', 'b']]) assert.equal(b.run(...args).status, 2, args.join(' '));
});

test('a target that is a symlink is refused, and nothing outside the crate is removed or written', () => {
  const b = box('echo built > "$3/program"');
  b.run('new', 'hello');
  mkdirSync(join(b.root, 'elsewhere'));
  writeFileSync(join(b.root, 'elsewhere/program'), 'keep\n');
  symlinkSync(join(b.root, 'elsewhere'), join(b.root, 'hello/target'));
  const r = b.run('prove', 'hello');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /target is a symlink/);
  assert.equal(readFileSync(join(b.root, 'elsewhere/program'), 'utf8'), 'keep\n');
});
