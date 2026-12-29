import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN = join(dirname(fileURLToPath(import.meta.url)), 'run.py');
const opts = { skip: spawnSync('python3', ['--version']).status === 0 ? false : 'python3 not installed' };
const MAIN = { 'src/main.rt': 'fn main() {}' };
/** A stand-in for Rattle: the "program" it builds is a shell script. $1 crate, $2 mode, $3 out. */
const PASSES = 'echo "mode $2"; printf \'#!/bin/sh\\necho ran; echo oops >&2; exit 3\\n\' > "$3/program"; [ "$2" = prove ] && : > "$3/axioms"; exit 0';

function run(files, driver = PASSES, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'charter-rattle-'));
  const path = join(dir, 'driver');
  writeFileSync(path, `#!/bin/sh\n${driver}\n`);
  chmodSync(path, 0o755);
  const r = spawnSync('python3', [RUN], {
    env: { PATH: process.env.PATH, CHARTER_OUT: dir, CHARTER_RATTLE_DRIVER: path, FILES: typeof files === 'string' ? files : JSON.stringify(files), ...extra },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : undefined);
  const result = read('result.json');
  return { code: r.status, result: result && JSON.parse(result), error: read('error.txt') };
}

test('a crate that proves returns proved, its axioms, the program and what the program did', opts, () => {
  const { code, result } = run(MAIN);
  assert.equal(code, 0);
  assert.equal(result.status, 'proved');
  assert.equal(result.proved, true);
  assert.deepEqual(result.axioms, []);
  assert.match(Buffer.from(result.program, 'base64').toString(), /echo ran/);
  assert.deepEqual([result.run.stdout, result.run.stderr, result.run.exitCode], ['ran\n', 'oops\n', 3]);
});

test('the axioms a proof assumed are handed back', opts, () => {
  const { result } = run(MAIN, 'printf "#!/bin/sh\\n" > "$3/program"; printf "Prim.Axiom.lem : t\\n" > "$3/axioms"');
  assert.deepEqual(result.axioms, ['Prim.Axiom.lem : t']);
});

test('PROVE=0 builds without proofs and is never called proved', opts, () => {
  const { result } = run(MAIN, `${PASSES.replace('exit 0', ': > "$3/axioms"; exit 0')}`, { PROVE: '0' });
  assert.match(result.log, /mode unproved/);
  assert.deepEqual([result.status, result.built, result.proved, result.axioms], ['built', true, false, null]);
});

test('a failed build is a finished job with its log, and nothing is run', opts, () => {
  const { code, result } = run(MAIN, 'printf "#!/bin/sh\\n" > "$3/program"; : > "$3/axioms"; echo "goal open" >&2; exit 1');
  assert.equal(code, 0);
  assert.deepEqual([result.status, result.built, result.proved, result.run, result.program], ['failed', false, false, null, null]);
  assert.match(result.log, /goal open/);
});

test('a build that exits 0 with no program, or a proof with no axiom list, is not proved', opts, () => {
  assert.equal(run(MAIN, 'exit 0').result.status, 'failed');
  const { result } = run(MAIN, 'printf "#!/bin/sh\\n" > "$3/program"');
  assert.deepEqual([result.status, result.proved], ['built', false]);
});

test('a symlink left as the program or the axioms is not followed', opts, () => {
  assert.equal(run(MAIN, 'ln -s /etc/hosts "$3/program"; : > "$3/axioms"').result.built, false);
  assert.equal(run(MAIN, 'printf "#!/bin/sh\\n" > "$3/program"; ln -s /etc/hosts "$3/axioms"').result.proved, false);
});

test('a build past the wall is killed and reported', opts, () => {
  const started = Date.now();
  const { result } = run(MAIN, 'sleep 60', { CHARTER_WALL_SECONDS: '1' });
  assert.ok(Date.now() - started < 15_000);
  assert.deepEqual([result.status, result.timedOut, result.signal], ['timed_out', true, 'SIGKILL']);
});

test('the build sees the crate and none of the wrapper env', opts, () => {
  const { result } = run({ ...MAIN, 'proofs/Lib.antt': 'x' }, 'cat "$1/proofs/Lib.antt"; env; exit 1', { CHARTER_SECRET: 'hush' });
  assert.match(result.log, /^x/);
  assert.doesNotMatch(result.log, /hush|FILES=/);
});

test('a bad crate is refused before anything is written: error.txt and exit 2', opts, () => {
  for (const files of ['nope', '[]', {}, { 'src/lib.rt': '' }, { ...MAIN, 'src/main.rs': '' }, { ...MAIN, 'BUILD.bazel': '' }, { ...MAIN, '../x.rt': '' }, { ...MAIN, 'src/../../x.rt': '' }, { ...MAIN, 'src/a.rt\n': '' }, { 'src/main.rt': 5 }, { 'src/main.rt': 'x'.repeat(65_536) }]) {
    const r = run(files);
    assert.equal(r.code, 2, JSON.stringify(files).slice(0, 80));
    assert.ok(r.error);
    assert.equal(r.result, undefined);
  }
});

test('a build or a program that uses up the memory is stopped, and the result says so', opts, () => {
  const meminfo = join(mkdtempSync(join(tmpdir(), 'charter-mem-')), 'meminfo');
  const say = (available) => `MemTotal: 4194304 kB\nMemAvailable: ${available} kB\n`;
  const fill = `printf 'MemTotal: 4194304 kB\\nMemAvailable: 1000 kB\\n' > ${meminfo}`;
  writeFileSync(meminfo, say(4_000_000));
  const started = Date.now();
  const build = run(MAIN, `echo started; ${fill}; sleep 20`, { CHARTER_MEMINFO: meminfo });
  assert.equal(build.code, 0);
  assert.deepEqual([build.result.status, build.result.proved, build.result.signal, build.result.timedOut], ['failed', false, 'SIGKILL', false]);
  assert.match(build.result.log, /started[^]*out of memory: this job has 4096 MiB/);

  writeFileSync(meminfo, say(4_000_000));
  const { result } = run(MAIN, `printf '#!/bin/sh\\ncp ${meminfo}.low ${meminfo}; sleep 20\\n' > "$3/program"; printf 'MemTotal: 4194304 kB\\nMemAvailable: 1000 kB\\n' > ${meminfo}.low; : > "$3/axioms"`, { CHARTER_MEMINFO: meminfo });
  assert.equal(result.status, 'proved');
  assert.equal(result.run.signal, 'SIGKILL');
  assert.match(result.run.stderr, /out of memory/);
  assert.ok(Date.now() - started < 15_000);
});
