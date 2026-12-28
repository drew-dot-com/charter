import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { checkJob, getFile, homeProblem, makeHomeKey, MAX_FILE_BYTES, MAX_STREAM_BYTES, putFile, runCommand, startJob, type HomeSsh } from './home-ssh.js';
import { hasSshd, startSshd, type TestHome } from './test-sshd.js';

const LEASE = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const skip = hasSshd() ? false : 'no sshd on this machine';
let home: TestHome;
let n = 0;

before(async () => {
  if (!skip) home = await startSshd();
});
const made: string[] = [];
after(() => {
  home?.stop();
  for (const f of made) rmSync(f, { recursive: true, force: true });
});

/** A user's machine that knows no home yet but holds the key the home was opened with. */
function user(over: Partial<HomeSsh> = {}): HomeSsh {
  const root = mkdtempSync(join(tmpdir(), 'charter user ')); // a space, as macOS and Windows user names have
  made.push(root);
  mkdirSync(join(root, '.ssh'));
  const dir = join(root, '.charter');
  mkdirSync(dir);
  writeFileSync(join(dir, 'home_ed25519'), readFileSync(home.key), { mode: 0o600 });
  return { dir, userHome: root, spawn: home.spawn, ...over };
}
const at = (leaseId = LEASE, port = 22003) => ({ leaseId, host: 'home.example.net', port });

test('home-ssh.ts is the same file in the charter CLI and in charter-mcp', () => {
  assert.equal(readFileSync(new URL('./home-ssh.ts', import.meta.url), 'utf8'), readFileSync(new URL('../mcp/src/home-ssh.ts', import.meta.url), 'utf8'));
});

test('a command answers its output, its error text and its exit code', { skip }, async () => {
  const u = user();
  const r = await runCommand(u, at(), 'printf out; printf err >&2; exit 3');
  assert.deepEqual({ ...r, hostKey: undefined }, { exitCode: 3, stdout: 'out', stderr: 'err', hostKey: undefined });
  assert.equal(r.hostKey.status, 'first-contact');
  assert.equal(r.hostKey.fingerprint, home.fingerprint());
  assert.equal((await runCommand(u, at(), 'true')).hostKey.status, 'known');
  // ssh's own "it failed" code, from a command: still the command's.
  assert.equal((await runCommand(u, at(), 'exit 255')).exitCode, 255);
  assert.equal((await runCommand(u, at(), 'nosuchcommand')).exitCode, 127);
  assert.equal((await runCommand(u, at(), 'kill -9 $$')).exitCode, 137);
});

test('a command reaches the home\'s shell as typed, and nothing else in it does', { skip }, async () => {
  const u = user();
  const odd = `printf '%s|' "a b" 'c'\\''d' "$((1+1))" "\`echo x\`"; printf '\\n-é'`;
  assert.equal((await runCommand(u, at(), odd)).stdout, `a b|c'd|2|x|\n-é`);
  assert.equal((await runCommand(u, at(), '-oProxyCommand=x')).exitCode, 127);
  await assert.rejects(runCommand(u, at(), 'a\0b'), /NUL/);
  await assert.rejects(runCommand(u, at(), ''), /empty/);
  await assert.rejects(runCommand(u, { ...at(), host: '-oProxyCommand=touch /tmp/x' }, 'true'), /not a valid/);
  await assert.rejects(runCommand(u, { ...at(), host: 'a b' }, 'true'), /not a valid/);
  await assert.rejects(runCommand(u, at(), 'true', { user: '-l' as 'root' }), /tenant or root/);
});

test('a user\'s SSH config is not read, and no agent is forwarded', { skip }, async () => {
  const seen: string[][] = [];
  await runCommand(user({ spawn: (a) => (seen.push(a), home.spawn(a)) }), at(), 'true');
  const a = seen[0]!;
  assert.deepEqual(a.slice(0, 2), ['-F', 'none']);
  for (const o of ['BatchMode=yes', 'UpdateHostKeys=no', 'ForwardAgent=no', 'HostKeyAlgorithms=ssh-ed25519']) assert.ok(a.includes(o), o);
  assert.equal(a[a.indexOf('--') + 1], 'tenant@home.example.net');
  assert.equal(a.length, a.indexOf('--') + 3);
});

test('a command past its time limit is stopped in the home, with what it had printed', { skip }, async () => {
  const mark = join(home.root, `late-${n++}`);
  const t = Date.now();
  const r = await runCommand(user(), at(), `echo before; (sleep 4; touch '${mark}') & sleep 30`, { timeoutSeconds: 1 });
  assert.ok(Date.now() - t < 12_000);
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.equal(r.stdout, 'before\n');
  await new Promise((f) => setTimeout(f, 4_500));
  assert.equal(existsSync(mark), false, 'its children are stopped too');
  for (const bad of [0, 241, 1.5]) await assert.rejects(runCommand(user(), at(), 'true', { timeoutSeconds: bad }), /1 to 240/);
});

test('a command that ignores the polite stop is killed', { skip }, async () => {
  const r = await runCommand(user(), at(), `trap '' TERM; while :; do sleep 0.2; done`, { timeoutSeconds: 1 });
  assert.equal(r.timedOut, true);
});

test('a home that goes silent does not hold the call for ever', { skip }, async () => {
  const u = user({ spawn: () => home.spawn(['--silent']), graceMs: 300 });
  await assert.rejects(runCommand(u, at(), 'true', { timeoutSeconds: 1 }), /did not answer/);
});

test('a program left running does not hold the call', { skip }, async () => {
  const t = Date.now();
  const r = await runCommand(user(), at(), 'sleep 20 & echo started');
  assert.equal(r.stdout, 'started\n');
  assert.ok(Date.now() - t < 10_000);
  // Not even one that goes on printing, and what it prints later is not the command's.
  const t2 = Date.now();
  const noisy = await runCommand(user(), at(), '(sleep 0.5; for i in $(seq 20); do echo late; sleep 0.2; done) & echo started', { timeoutSeconds: 1 });
  assert.deepEqual([noisy.stdout, noisy.exitCode, noisy.timedOut], ['started\n', 0, undefined]);
  assert.ok(Date.now() - t2 < 3_000);
});

test('long output keeps its start and its end and says it was cut', { skip }, async () => {
  const r = await runCommand(user(), at(), 'echo FIRST; head -c 300000 /dev/zero | tr "\\0" x; echo LAST; echo short >&2');
  assert.equal(r.stdoutCut, true);
  assert.equal(r.stderrCut, undefined);
  assert.equal(r.stderr, 'short\n');
  assert.match(r.stdout, /^FIRST\nx+\n\[cut: \d+ bytes left out here\]\nx+LAST\n$/);
  assert.ok(r.stdout.length < MAX_STREAM_BYTES + 100);
});

test('a changed host key on the same lease stops the call, and no fingerprint gets past it', { skip }, async () => {
  const u = user();
  await runCommand(u, at(), 'true');
  const mark = join(home.root, `mark-${n++}`);
  await home.newHostKey();
  const now = home.fingerprint();
  for (const o of [{}, { acceptHostKey: now }]) {
    await assert.rejects(runCommand(u, at(), `touch '${mark}'`, o), (e: Error) => {
      assert.match(e.message, /WARNING: .*host key.* changed/);
      assert.ok(e.message.includes(now));
      assert.match(e.message, /known_homes/);
      return true;
    });
  }
  // The same lease at another address is held to the same key.
  await assert.rejects(runCommand(u, at(LEASE, 22050), 'true'), /changed/);
  assert.equal(existsSync(mark), false, 'nothing ran');
});

test('a re-opened home: the same key is the same disk; another key is accepted only by its exact fingerprint', { skip }, async () => {
  const u = user();
  await runCommand(u, at(), 'true');
  assert.equal((await runCommand(u, at(OTHER), 'true')).hostKey.status, 'known');
  await home.newHostKey();
  const third = 'c'.repeat(32);
  const now = home.fingerprint();
  await assert.rejects(runCommand(u, at(third), 'true'), (e: Error) => {
    assert.match(e.message, /new lease/);
    assert.ok(e.message.includes(`acceptHostKey`) && e.message.includes(now));
    return true;
  });
  await assert.rejects(runCommand(u, at(third), 'true', { acceptHostKey: `SHA256:${'A'.repeat(43)}` }), /not the one/);
  await assert.rejects(runCommand(u, at(third), 'true', { acceptHostKey: 'yes' }), /SHA256:/);
  assert.equal((await runCommand(u, at(third), 'true', { acceptHostKey: now })).hostKey.status, 'accepted');
  assert.equal((await runCommand(u, at(third), 'true')).hostKey.status, 'known');
  await assert.rejects(runCommand(u, at(LEASE), 'true'), /changed/, 'the old lease keeps its own key');
  // Another home, another address: nothing to compare with, and it says so.
  const moved = await runCommand(u, at('d'.repeat(32), 22051), 'true');
  assert.equal(moved.hostKey.status, 'first-contact');
  assert.match(moved.hostKey.note!, /new, empty/);
});

test('a refused key, an unreachable home and a missing ssh each say what to do, and leak no key', { skip }, async () => {
  const u = user();
  const secret = readFileSync(home.key, 'utf8').split('\n')[2]!;
  makeKeyOver(u);
  await assert.rejects(runCommand(u, at(), 'true'), (e: Error) => {
    assert.match(e.message, /refused the SSH key/);
    assert.ok(!e.message.includes(secret) && !/PRIVATE KEY/.test(e.message));
    return true;
  });
  assert.equal(readFileSync(join(u.dir, 'known_homes'), 'utf8'), '', 'a home that let nobody in is not remembered');
  await assert.rejects(runCommand(user({ spawn: (a) => home.spawn(a, 1) }), at(), 'true'), /did not answer.*minute/s);
  await assert.rejects(runCommand(user({ spawn: () => home.spawn(['--missing']) }), at(), 'true'), /no ssh program/);
  // A key file that is no key: ssh's words name the file, never its text.
  const bad = user();
  writeFileSync(join(bad.userHome, 'notakey'), 'SECRETSECRET\n', { mode: 0o600 });
  await assert.rejects(runCommand({ ...bad, identity: join(bad.userHome, 'notakey') }, at(), 'true'), (e: Error) => !e.message.includes('SECRETSECRET'));
  await assert.rejects(runCommand({ ...bad, identity: join(bad.userHome, 'none') }, at(), 'true'), /no SSH key file/);
});

function makeKeyOver(u: HomeSsh): void {
  const fresh = mkdtempSync(join(tmpdir(), 'k-'));
  makeHomeKey(fresh, true);
  writeFileSync(join(u.dir, 'home_ed25519'), readFileSync(join(fresh, 'home_ed25519')), { mode: 0o600 });
}

test('when Charter\'s own key is refused, the user\'s are tried', { skip }, async () => {
  let calls = 0;
  const u = user({ spawn: (a) => (calls++, home.spawn(a)) });
  makeKeyOver(u);
  writeFileSync(join(u.userHome, '.ssh', 'id_ed25519'), readFileSync(home.key), { mode: 0o600 });
  assert.equal((await runCommand(u, at(), 'echo in')).stdout, 'in\n');
  assert.equal(calls, 1, 'in one connection: an sshd shuts out an address after a few failed ones');
});

test('a connection lost midway is not called a failure of the command', { skip }, async () => {
  // The session's own sshd process is the shell's parent.
  await assert.rejects(runCommand(user(), at(), 'kill -9 $(ps -o ppid= -p $(ps -o ppid= -p $PPID)) ; kill -9 $(ps -o ppid= -p $PPID); sleep 5', { timeoutSeconds: 10 }), /may have run/);
});

test('put and get carry every byte, in both directions, whatever the name', { skip }, async () => {
  const u = user();
  const data = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256));
  const from = join(u.userHome, 'a b.bin');
  writeFileSync(from, data);
  chmodSync(from, 0o755);
  for (const name of [`it's "odd" $(touch pwned) ; é`, '-rf', 'new dir/deep/x', '~tilde', '*']) {
    const path = join(home.root, `t${n++}`, name);
    const p = await putFile(u, at(), { path, localPath: from });
    assert.deepEqual([p.path, p.bytes], [path, 70_000]);
    assert.ok(statSync(path).mode & 0o100, 'a runnable file stays runnable');
    const to = join(u.userHome, `back${n++}`);
    const g = await getFile(u, at(), { path, localPath: to });
    assert.deepEqual([g.savedTo, g.bytes], [realpathSync(u.userHome) + to.slice(u.userHome.length), 70_000]);
    assert.ok(readFileSync(to).equals(data));
  }
  assert.equal(existsSync(join(process.env.HOME!, 'pwned')), false);
  // With no folder a name is in the login's own home folder; ~ is too.
  assert.equal((await putFile(u, at(), { path: '~/rel', content: 'hé' })).path, join(home.root, 'rel'));
  assert.equal((await getFile(u, at(), { path: 'rel' })).text, 'hé');
});

test('put takes text, replaces the file whole, and keeps an old one when it cannot', { skip }, async () => {
  const u = user();
  const path = join(home.root, `s${n++}.sh`);
  await putFile(u, at(), { path, content: 'echo one', executable: true });
  await putFile(u, at(), { path, content: 'echo two' });
  assert.equal((await runCommand(u, at(), `'${path}'`)).stdout, 'two\n', 'replaced, and still runnable');
  assert.equal((await putFile(u, at(), { path: join(home.root, 'empty'), content: '' })).bytes, 0);
  assert.equal((await getFile(u, at(), { path: join(home.root, 'empty') })).text, '');
  await assert.rejects(putFile(u, at(), { path: home.root, content: 'x' }), /is a folder/);
  await assert.rejects(putFile(u, at(), { path: `${path}/x`, content: 'x' }), /ot a directory|(File|Already) exists/);
  await assert.rejects(putFile(u, at(), { path: 'a\nb', content: 'x' }), /control character/);
  await assert.rejects(putFile(u, at(), { path: '', content: 'x' }), /empty/);
  await assert.rejects(putFile(u, at(), { path }), /one of the two/);
  await assert.rejects(putFile(u, at(), { path, content: 'x', localPath: 'y' }), /one of the two/);
  await assert.rejects(putFile(u, at(), { path, localPath: u.userHome }), /not a regular file/);
  await assert.rejects(putFile(u, at(), { path, localPath: join(u.userHome, 'nope') }), /no file/);
  const big = join(u.userHome, 'big');
  writeFileSync(big, '');
  truncateSync(big, MAX_FILE_BYTES + 1);
  await assert.rejects(putFile(u, at(), { path, localPath: big }), /20 MiB/);
  assert.equal(readFileSync(path, 'utf8'), 'echo two');
  await putFile(u, at(), { path, content: 'x', executable: false });
  assert.equal(statSync(path).mode & 0o111, 0);
  chmodSync(path, 0o600);
  await putFile(u, at(), { path, content: 'y' });
  assert.equal(statSync(path).mode & 0o777, 0o600, 'a private file stays private');
  // A local file that is not runnable, put over a runnable one with no executable field,
  // lands not runnable: by default it is as the local file is.
  chmodSync(path, 0o755);
  const plain = join(u.userHome, `plain${n++}.sh`);
  writeFileSync(plain, 'echo plain');
  chmodSync(plain, 0o644);
  await putFile(u, at(), { path, localPath: plain });
  assert.equal(statSync(path).mode & 0o111, 0, 'as the local file is: not runnable');
});

test('a cut upload leaves the old file', { skip }, async () => {
  const path = join(home.root, `cut${n++}`);
  writeFileSync(path, 'old');
  const u = user({ spawn: (a) => home.spawn(a, undefined, 1000) });
  await assert.rejects(putFile(u, at(), { path, content: 'n'.repeat(5000) }), /old file.*unchanged/s);
  assert.equal(readFileSync(path, 'utf8'), 'old');
});

test('keys on the user\'s machine are never sent, by any path to them, and never written over', { skip }, async () => {
  let ran = 0;
  const u = user({ spawn: (a) => (ran++, home.spawn(a)) });
  const wallet = join(u.userHome, 'wallet.key');
  writeFileSync(wallet, 'x');
  u.secrets = [wallet];
  writeFileSync(join(u.userHome, '.ssh', 'id_ed25519'), 'x');
  symlinkSync(join(u.userHome, '.ssh', 'id_ed25519'), join(u.userHome, 'innocent'));
  symlinkSync(u.dir, join(u.userHome, 'folder'));
  for (const p of [join(u.dir, 'home_ed25519'), join(u.userHome, 'innocent'), join(u.userHome, 'folder', 'home_ed25519'), wallet, join(u.userHome, 'x', '..', '.ssh', 'id_ed25519')]) {
    await assert.rejects(putFile(u, at(), { path: 'x', localPath: p }), /keys|no file/, p);
  }
  for (const p of [join(u.userHome, '.ssh', 'authorized_keys'), join(u.userHome, 'folder', 'mcp.key'), wallet]) {
    await assert.rejects(getFile(u, at(), { path: '/etc/hosts', localPath: p, overwrite: true }), /keys/, p);
  }
  assert.equal(ran, 0, 'home never contacted');
});

test('get returns text, says when it was cut, and saves without replacing a local file', { skip }, async () => {
  const u = user();
  const path = join(home.root, `g${n++}`);
  writeFileSync(path, 'A'.repeat(50_000));
  const r = await getFile(u, at(), { path });
  assert.equal(r.bytes, 50_000);
  assert.equal(r.cut, true);
  assert.match(r.text!, /30000 bytes left out/);
  writeFileSync(path, Buffer.from([0xff, 0xfe, 0]));
  await assert.rejects(getFile(u, at(), { path }), /not text.*localPath/s);
  const to = join(u.userHome, 'mine');
  writeFileSync(to, 'mine');
  await assert.rejects(getFile(u, at(), { path, localPath: to }), /exists.*overwrite/s);
  assert.equal(readFileSync(to, 'utf8'), 'mine');
  assert.equal((await getFile(u, at(), { path, localPath: to, overwrite: true })).bytes, 3);
  assert.equal(readFileSync(to).length, 3);
  await assert.rejects(getFile(u, at(), { path: join(home.root, 'nope') }), /no file/);
  await assert.rejects(getFile(u, at(), { path: home.root }), /is a folder/);
  await runCommand(u, at(), `head -c ${MAX_FILE_BYTES + 1} /dev/zero > '${path}'`);
  await assert.rejects(getFile(u, at(), { path }), /20 MiB/);
});

async function settled(u: HomeSsh, job: string) {
  let r = await checkJob(u, at(), job);
  for (let i = 0; i < 60 && r.state === 'running'; i++) {
    await new Promise((f) => setTimeout(f, 250));
    r = await checkJob(u, at(), job);
  }
  return r;
}

test('a job started in the background is checked later, runs on, and gives its exit code', { skip }, async () => {
  const u = user();
  const { job } = await startJob(u, at(), `echo go; umask > '${home.root}/umask'; sleep 2; echo it\\'s done; echo e >&2; exit 4`);
  assert.match(job, /^[0-9a-f]{16}$/);
  const early = await checkJob(u, at(), job);
  assert.deepEqual([early.state, early.stdout, early.exitCode], ['running', 'go\n', null]);
  const late = await settled(u, job);
  assert.deepEqual([late.state, late.exitCode, late.stdout, late.stderr], ['finished', 4, `go\nit's done\n`, 'e\n']);
  assert.equal(readFileSync(join(home.root, 'umask'), 'utf8'), (await runCommand(u, at(), 'umask')).stdout, 'files are made as a waited-for command makes them');
  await assert.rejects(checkJob(u, at(), 'f'.repeat(16)), /no such job/);
  await assert.rejects(checkJob(u, at(), '../../x'), /16 hex/);
});

test('a job that was stopped, by a sleep or a kill, is said to have stopped, and long output is cut', { skip }, async () => {
  const u = user();
  const { job, pid } = await startJob(u, at(), 'head -c 90000 /dev/zero | tr "\\0" y; echo END; sleep 60');
  for (let i = 0; i < 60 && !(await checkJob(u, at(), job)).stdout.endsWith('END\n'); i++) await new Promise((f) => setTimeout(f, 250));
  await runCommand(u, at(), `kill -9 -- -${pid}`);
  const r = await settled(u, job);
  assert.equal(r.state, 'stopped');
  assert.equal(r.exitCode, null);
  assert.equal(r.stdoutCut, true);
  assert.match(r.stdout, /^y+\n\[cut: 70004 bytes left out here\]\ny+END\n$/);
});

test('a home that cannot be used says what to do next', () => {
  const words = { wake: 'WAKE', lease: 'LEASE', rent: 'RENT', extend: 'EXTEND' };
  const on = { state: 'running', ssh: 'plain' as const };
  assert.equal(homeProblem(on, words), undefined);
  assert.match(homeProblem({ ...on, asleep: { wakeAt: '2027-01-01T00:00:00Z' } }, words)!, /asleep until 2027.*WAKE.*LEASE/s);
  assert.match(homeProblem({ ...on, asleep: { wakeAt: null } }, words)!, /asleep.*WAKE/s);
  assert.match(homeProblem({ state: 'closed' }, words)!, /closed.*RENT.*same/s);
  assert.match(homeProblem({ state: 'awaiting_first_tick' }, words)!, /EXTEND/);
  assert.match(homeProblem({ state: 'running' }, words)!, /minute.*LEASE/s);
  assert.match(homeProblem({ state: 'running', ssh: 'onion' }, words)!, /Anyone/);
  assert.match(homeProblem({ state: 'done' }, words)!, /not a home|over/);
});

test('makeHomeKey makes one key, for this user only, and keeps it', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'mk ')), 'new');
  assert.throws(() => makeHomeKey(dir, false), /no SSH key/);
  const a = makeHomeKey(dir, true);
  assert.equal(a.made, true);
  assert.match(a.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+ charter-home$/);
  assert.equal(statSync(a.file).mode & 0o777, 0o600);
  const b = makeHomeKey(dir, true);
  assert.deepEqual([b.made, b.publicKey.split(' ')[1]], [false, a.publicKey.split(' ')[1]]);
});

/** An ssh that logs in to nothing and runs `script` in place of the home: $W is the call's word. */
const fakeHome = (script: string): HomeSsh['spawn'] => (args) => {
  const book = /UserKnownHostsFile="(.*)"/.exec(args.find((a) => a.startsWith('UserKnownHostsFile='))!)![1]!;
  const word = /'charter' '([0-9a-f]{24})'/.exec(args.at(-1)!)![1]!;
  return spawn('bash', ['-c', `cat >/dev/null; [ -s "$BOOK" ] || echo "home ssh-ed25519 ${'A'.repeat(68)}" > "$BOOK"; ${script}`], { env: { ...process.env, W: word, BOOK: book } });
};

test('what the login prints of itself is not the command\'s', { skip }, async () => {
  const u = user({ spawn: (a) => home.spawn([...a.slice(0, -1), `echo welcome; echo hello >&2; ${a.at(-1)}`]) });
  const r = await runCommand(u, at(), 'echo mine');
  assert.deepEqual([r.stdout, r.stderr], ['mine\n', '']);
  await putFile(u, at(), { path: 'w', content: 'text' });
  assert.equal((await getFile(u, at(), { path: 'w' })).text, 'text');
  const { job } = await startJob(u, at(), 'true');
  assert.match(job, /^[0-9a-f]{16}$/);
});

test('a hostile home cannot fill known_homes, spoof an early end, or send without limit', { skip }, async () => {
  const flood = user({ spawn: fakeHome(`yes "$W:start;" | head -n 20000 >&2; printf '%s:out;ok%s:end;' $W $W; printf '%s:exit:0;' $W >&2`) });
  const t = Date.now();
  assert.equal((await runCommand(flood, at(), 'true')).stdout, 'ok');
  assert.ok(Date.now() - t < 15_000);
  assert.equal(readFileSync(join(flood.dir, 'known_homes'), 'utf8').trim().split('\n').length, 2);
  const big = user({ spawn: fakeHome(`printf '%s:start;' $W >&2; printf '%s:out;' $W; exec yes`) });
  const t2 = Date.now();
  await assert.rejects(getFile(big, at(), { path: 'x' }), /more than was asked for/);
  assert.ok(Date.now() - t2 < 30_000);
  // Output that comes late over a slow line is waited for.
  const slow = user({ spawn: fakeHome(`printf '%s:start;%s:exit:0;' $W $W >&2; printf '%s:out;a' $W; sleep 2; printf 'b%s:end;' $W`) });
  assert.equal((await runCommand(slow, at(), 'true')).stdout, 'ab');
});

test('a mark cut in two by the line is still a mark', { skip }, async () => {
  const u = user({ spawn: fakeHome(`p() { s=$1; while [ -n "$s" ]; do printf %s "\${s:0:7}"; s=\${s:7}; sleep 0.01; done; }; p "$W:start;err$W:nomark$W:exit:3;" >&2; p "$W:out;abc$W:x$W:end;"`) });
  const r = await runCommand(u, at(), 'true');
  assert.equal(r.exitCode, 3);
  assert.match(r.stdout, /^abc[0-9a-f]{24}:x$/);
  assert.match(r.stderr, /^err[0-9a-f]{24}:nomark$/);
});

test('when the host key could not be remembered nothing is run, and the caller lives', { skip }, async () => {
  const u = user();
  writeFileSync(join(u.dir, 'known_homes'), '');
  chmodSync(join(u.dir, 'known_homes'), 0o400);
  await assert.rejects(runCommand(u, at(), `touch '${home.root}/ran'`), /cannot be (written|remembered)/);
  assert.equal(existsSync(join(home.root, 'ran')), false);
  // Or it stops being writable midway.
  const late = user({ spawn: (a) => (chmodSync(join(late.dir, 'known_homes'), 0o400), home.spawn(a)) });
  await assert.rejects(runCommand(late, at(), 'true'), /may have run in part/);
});

test('a known_homes a person edited, with no line break at its end, keeps every key apart', { skip }, async () => {
  const u = user();
  await runCommand(u, at(), 'true');
  const f = join(u.dir, 'known_homes');
  writeFileSync(f, readFileSync(f, 'utf8').trimEnd());
  await runCommand(u, at(OTHER, 22060), 'true');
  assert.equal((await runCommand(u, at(OTHER, 22061), 'true')).hostKey.status, 'known');
  assert.equal((await runCommand(u, at(), 'true')).hostKey.status, 'known');
  appendFileSync(f, 'garbage\n');
  assert.equal((await runCommand(u, at(), 'true')).hostKey.status, 'known');
});

test('root is never offered the user\'s own keys unasked: the address could be a server of theirs', { skip }, async () => {
  let args: string[] = [];
  const u = user({ spawn: (a) => ((args = a), home.spawn(a)) });
  writeFileSync(join(u.userHome, '.ssh', 'id_ed25519'), readFileSync(home.key), { mode: 0o600 });
  await runCommand(u, at(), 'true', { user: 'root' });
  assert.ok(!args.includes(join(u.userHome, '.ssh', 'id_ed25519')) && args.includes('IdentitiesOnly=yes'));
  rmSync(join(u.dir, 'home_ed25519'));
  await assert.rejects(runCommand(u, at(), 'true', { user: 'root' }), /name the SSH key/);
  await runCommand({ ...u, identity: home.key }, at(), 'true', { user: 'root' });
  await runCommand(u, at(), 'true');
});

test('an agent may name only plain files of the user: nothing hidden, no Library, nothing outside', { skip }, async () => {
  let ran = 0;
  const u = user({ confined: true, spawn: (a) => (ran++, home.spawn(a)) });
  for (const f of ['.aws/credentials', 'proj/.env', 'proj/.git/hooks/pre-commit', 'Library/LaunchAgents/x.plist', 'library/x']) {
    mkdirSync(join(u.userHome, f, '..'), { recursive: true });
    await assert.rejects(getFile(u, at(), { path: 'x', localPath: join(u.userHome, f) }), /not a file these tools may use/, f);
    writeFileSync(join(u.userHome, f), 'secret');
    await assert.rejects(putFile(u, at(), { path: 'x', localPath: join(u.userHome, f) }), /not a file these tools may use/, f);
  }
  symlinkSync(join(u.userHome, '.aws', 'credentials'), join(u.userHome, 'plain.txt'));
  await assert.rejects(putFile(u, at(), { path: 'x', localPath: join(u.userHome, 'plain.txt') }), /not a file/);
  await assert.rejects(putFile(u, at(), { path: 'x', localPath: '/etc/hosts' }), /not a file/);
  assert.equal(ran, 0);
  writeFileSync(join(u.userHome, 'proj', 'ok.txt'), 'ok');
  await putFile(u, at(), { path: 'x', localPath: '~/proj/ok.txt' });
  assert.ok((await getFile(u, at(), { path: 'x', localPath: join(u.userHome, 'proj', 'back.txt') })).savedTo);
  // A person at a shell names what they like.
  await putFile({ ...u, confined: false }, at(), { path: 'x', localPath: join(u.userHome, 'proj', '.env') });
});
