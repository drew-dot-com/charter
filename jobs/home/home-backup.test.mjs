import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { backupLoop, backupOnce, excludesFor, hideSecrets, homeFolders, loadSettings, main, mergeInto, parseEvery, parseSettings, resticEnv, restoreHome, takeLock } from './home-backup.mjs';

const GOOD = `# my storage
CHARTER_BACKUP_URL=https://s3.example.com/bucket/home
CHARTER_BACKUP_KEY_ID=AKID123456
CHARTER_BACKUP_KEY_SECRET="sEcReT+/key=="
export CHARTER_BACKUP_PASSWORD='correct horse battery'
`;

function tmp(t) {
  const d = mkdtempSync(join(tmpdir(), 'charter-backup-'));
  t.after(() => {
    openUp(d);
    rmSync(d, { recursive: true, force: true });
  });
  return d;
}
function openUp(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    chmodSync(join(d, e.name), 0o700);
    openUp(join(d, e.name));
  }
}
function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}
const read = (...p) => readFileSync(join(...p), 'utf8');

// --- settings

test('settings: the four values are read, quotes and export are taken off, and restic gets them by its environment', () => {
  const s = parseSettings(GOOD);
  assert.equal(s.url, 'https://s3.example.com/bucket/home');
  assert.deepEqual(s.env, {
    RESTIC_REPOSITORY: 's3:https://s3.example.com/bucket/home',
    RESTIC_PASSWORD: 'correct horse battery',
    AWS_ACCESS_KEY_ID: 'AKID123456',
    AWS_SECRET_ACCESS_KEY: 'sEcReT+/key==',
  });
});

test('settings: a line that cannot be read is named by its number and never shown', () => {
  assert.throws(() => parseSettings(`${GOOD}\nhunter2 is my password\n`), (e) => /line 7/.test(e.message) && !/hunter2/.test(e.message));
  assert.throws(() => parseSettings(`${GOOD}CHARTER_BACKUP_PASWORD=hunter2hunter2\n`), (e) => /line 6/.test(e.message) && !/hunter2/.test(e.message));
});

test('settings: a missing value, a short password, and an address that is not https to a bucket are refused', () => {
  const without = (name) => GOOD.split('\n').filter((l) => !l.includes(name)).join('\n');
  for (const name of ['URL', 'KEY_ID', 'KEY_SECRET', 'PASSWORD']) assert.throws(() => parseSettings(without(`CHARTER_BACKUP_${name}=`)), new RegExp(`CHARTER_BACKUP_${name}`));
  assert.throws(() => parseSettings(GOOD.replace('correct horse battery', 'short')), (e) => /12 characters/.test(e.message) && !/short'/.test(e.message));
  const url = (u) => () => parseSettings(GOOD.replace('https://s3.example.com/bucket/home', u));
  assert.throws(url('http://s3.example.com/bucket'), /https/);
  assert.throws(url('https://s3.example.com/'), /bucket/);
  assert.throws(url('https://id:pw@s3.example.com/bucket'), (e) => /CHARTER_BACKUP_URL/.test(e.message) && !/id:pw/.test(e.message));
  assert.doesNotThrow(url('http://127.0.0.1:9000/bucket'));
});

test('settings: a missing file says what to write, and one that others can read is refused', (t) => {
  const d = tmp(t);
  assert.throws(() => loadSettings(join(d, 'backup.env')), /CHARTER_BACKUP_URL[^]*CHARTER_BACKUP_PASSWORD/);
  writeFileSync(join(d, 'backup.env'), GOOD, { mode: 0o644 });
  assert.throws(() => loadSettings(join(d, 'backup.env')), /chmod 600/);
  chmodSync(join(d, 'backup.env'), 0o600);
  assert.equal(loadSettings(join(d, 'backup.env')).url, 'https://s3.example.com/bucket/home');
});

test('secrets are cut out of a line, as they are and as a URL would carry them', () => {
  const s = parseSettings(GOOD);
  const out = hideSecrets(`x sEcReT+/key== y ${encodeURIComponent('sEcReT+/key==')} AKID123456 "correct horse battery"`, s.secrets);
  assert.doesNotMatch(out, /sEcReT|AKID|horse/);
});

test('restic is handed the proxy and its own settings, and nothing else of the environment', () => {
  const env = resticEnv(parseSettings(GOOD), { work: '/h/.charter/backup/tenant' }, {
    PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://10.0.0.1:9080', HTTP_PROXY: 'http://10.0.0.1:9080', NO_PROXY: 'localhost',
    OPENAI_API_KEY: 'nope', AWS_PROFILE: 'nope', RESTIC_REPOSITORY: 'nope',
  });
  assert.equal(env.HTTPS_PROXY, 'http://10.0.0.1:9080');
  assert.equal(env.RESTIC_REPOSITORY, 's3:https://s3.example.com/bucket/home');
  assert.ok(!Object.values(env).includes('nope'));
  // /tmp is memory in a home: what restic writes on the way goes to the disk.
  assert.equal(env.TMPDIR, '/h/.charter/backup/tenant/tmp');
  assert.equal(env.GOMEMLIMIT, '400MiB');
});

test('--every takes minutes, hours and days, from 15 minutes up', () => {
  assert.equal(parseEvery('30m'), 1_800_000);
  assert.equal(parseEvery('6h'), 21_600_000);
  assert.equal(parseEvery('1d'), 86_400_000);
  for (const bad of ['6', '5m', '0h', 'h', '-1h', '1.5h', '99d']) assert.throws(() => parseEvery(bad), /--every/);
});

test('the folders saved are the home of tenant, and of root too when root runs it in a root home', () => {
  assert.deepEqual(homeFolders(10001, {}), { folders: ['/home/tenant'] });
  assert.deepEqual(homeFolders(10001, { CHARTER_HOME_ROOT: '1' }), { folders: ['/home/tenant'], missing: '/root' });
  assert.deepEqual(homeFolders(0, { CHARTER_HOME_ROOT: '1' }), { folders: ['/home/tenant', '/root'] });
});

test('the wallet keys, the settings, and what Charter writes for each home are left out', () => {
  const ex = excludesFor(['/home/tenant', '/root'], { CHARTER_X402_KEY_FILE: '/home/tenant/keys/a[1].key' });
  for (const f of ['.charter/x402.key', '.charter/payer.key', '.charter/payer.address', '.charter/backup.env', '.charter/backup', '.ssh/authorized_keys', '.ssh/environment', '.ssh/host', '.cache', 'lost+found']) {
    assert.ok(ex.includes(`/home/tenant/${f}`), f);
    assert.ok(ex.includes(`/root/${f}`), f);
  }
  assert.ok(ex.includes('/home/tenant/keys/a\\[1\\].key'));
});

// --- putting files in place

test('merge moves what is new, keeps a file that differs, and says which', (t) => {
  const d = tmp(t);
  put(join(d, 'from'), { a: 'old', 'dir/new': 'n', 'dir/same': 's', '.charter/boot.sh': 'theirs' });
  put(join(d, 'to'), { a: 'newer work', 'dir/same': 's', '.charter/boot.sh': 'default' });
  const r = mergeInto(join(d, 'from'), join(d, 'to'));
  assert.equal(read(d, 'to/a'), 'newer work');
  assert.equal(read(d, 'to/dir/new'), 'n');
  assert.deepEqual(r.kept.sort(), ['.charter/boot.sh', 'a']);
  assert.equal(r.moved, 1);
  assert.equal(r.same, 1);
});

test('merge with overwrite replaces files, but never a folder with a file', (t) => {
  const d = tmp(t);
  put(join(d, 'from'), { a: 'backup', b: 'file here' });
  put(join(d, 'to'), { a: 'live', 'b/inner': 'keep me' });
  const r = mergeInto(join(d, 'from'), join(d, 'to'), { overwrite: true });
  assert.equal(read(d, 'to/a'), 'backup');
  assert.equal(read(d, 'to/b/inner'), 'keep me');
  assert.deepEqual(r.replaced, ['a']);
  assert.deepEqual(r.kept, ['b']);
});

test('merge does not follow a link that stands where a folder was: nothing is written outside the home', (t) => {
  const d = tmp(t);
  put(join(d, 'from'), { 'sub/x': 'x' });
  mkdirSync(join(d, 'to'));
  mkdirSync(join(d, 'outside'));
  symlinkSync(join(d, 'outside'), join(d, 'to/sub'));
  assert.deepEqual(mergeInto(join(d, 'from'), join(d, 'to')).kept, ['sub']);
  assert.deepEqual(readdirSync(join(d, 'outside')), []);
});

test('merge keeps links, modes and times, and moves a read-only folder', (t) => {
  const d = tmp(t);
  put(join(d, 'from'), { 'ro/f': 'x', 'mixed/ro/g': 'y' });
  symlinkSync('ro/f', join(d, 'from/link'));
  chmodSync(join(d, 'from/ro/f'), 0o755);
  utimesSync(join(d, 'from/ro/f'), 1e9, 1e9);
  for (const p of ['ro', 'mixed/ro']) {
    utimesSync(join(d, 'from', p), 1e9, 1e9);
    chmodSync(join(d, 'from', p), 0o555);
  }
  put(join(d, 'to'), { 'mixed/ro/old': 'z' });
  mergeInto(join(d, 'from'), join(d, 'to'));
  assert.equal(statSync(join(d, 'to/ro')).mode & 0o777, 0o555);
  assert.equal(statSync(join(d, 'to/ro')).mtimeMs, 1e12);
  assert.equal(lstatSync(join(d, 'to/ro/f')).mode & 0o777, 0o755);
  assert.equal(lstatSync(join(d, 'to/ro/f')).mtimeMs, 1e12);
  assert.equal(readlinkSync(join(d, 'to/link')), 'ro/f');
  assert.equal(read(d, 'to/mixed/ro/g'), 'y');
});

test('merge puts the restored folder mode on a folder that is already there', (t) => {
  const d = tmp(t);
  put(join(d, 'from'), { 'private/key': 'k', 'sealed/key': 'k', 'standing/key': 'k' });
  put(join(d, 'to'), { 'private/.keep': '', 'sealed/.keep': '', 'standing/.keep': '' });
  chmodSync(join(d, 'from/private'), 0o700);
  chmodSync(join(d, 'to/private'), 0o755);
  chmodSync(join(d, 'from/sealed'), 0o555);
  chmodSync(join(d, 'to/sealed'), 0o755);
  chmodSync(join(d, 'from/standing'), 0o700);
  chmodSync(join(d, 'to/standing'), 0o555);
  const r = mergeInto(join(d, 'from'), join(d, 'to'));
  assert.deepEqual(r.kept, []);
  assert.equal(read(d, 'to/private/key'), 'k');
  assert.equal(statSync(join(d, 'to/private')).mode & 0o777, 0o700);
  assert.equal(statSync(join(d, 'to/sealed')).mode & 0o777, 0o555);
  assert.equal(read(d, 'to/standing/key'), 'k');
  assert.equal(statSync(join(d, 'to/standing')).mode & 0o777, 0o700);
});

// --- backup and restore, with a stand-in for restic

const DAY = 86_400_000;
/** A storage place and one disk. Every home is at one path, as real ones are. `files` is what a restore unpacks; `answers` scripts a command's next answers. */
function world(t, { files = { 'notes.txt': 'hello' }, id = 'disk-a', storage = { made: false, snaps: [] } } = {}) {
  const d = tmp(t);
  const home = join(d, 'home');
  mkdirSync(home);
  const w = { home, storage, logs: [], calls: [], slept: [], t: 1_800_000_000_000, answers: {}, n: 0 };
  w.paths = [home];
  const lastTags = (args) => args[args.indexOf('--tag') + 1].split(',');
  const act = {
    snapshots: () => (storage.made ? { code: 0, messages: storage.snaps.map((s) => ({ ...s, paths: s.paths.map((p) => p.replace(/^H/, home)) })) } : { code: 10, messages: [] }),
    init: () => ((storage.made = true), { code: 0, messages: [] }),
    // Without --remove-all restic clears only locks it can tell are stale: none of these.
    unlock: (args) => {
      if (args.includes('--remove-all')) storage.locks = [];
      return { code: 0, messages: [] };
    },
    list: () => ({ code: 0, messages: [], out: (storage.locks ?? []).map((_h, i) => `${i}`.padStart(64, 'a')).join('\n') }),
    cat: (args) => ({ code: 0, messages: [], out: JSON.stringify({ hostname: storage.locks[Number(args[2].at(-1))], pid: 7 }, null, 2) }),
    backup: (args) => {
      if (storage.exclusive) return { code: 11, messages: [] };
      const s = { id: `${id}-${storage.snaps.length}-${w.n++}`.padEnd(64, '0'), time: new Date(w.t).toISOString(), tags: lastTags(args), paths: w.paths.map((p) => p.replace(home, 'H')), summary: { total_bytes_processed: 5, total_files_processed: 1 } };
      storage.snaps.push(s);
      return { code: 0, messages: [{ message_type: 'summary', snapshot_id: s.id, data_added_packed: 5, total_files_processed: 1, total_bytes_processed: 5 }] };
    },
    forget: (args) => {
      if (storage.locks?.length) return { code: 11, messages: [] };
      storage.snaps = storage.snaps.filter((s) => !args.includes(s.id));
      return { code: 0, messages: [] };
    },
    prune: () => ({ code: 0, messages: [] }),
    restore: (args) => {
      put(args[args.indexOf('--target') + 1], files);
      return { code: 0, messages: [] };
    },
  };
  w.deps = {
    url: 'https://s3.example.com/b', folders: [home], stateDir: join(home, '.charter', 'backup'), work: join(home, '.charter', 'backup', 'tenant'), env: {},
    now: () => w.t, sleep: async (ms) => { w.slept.push(ms); w.t += ms; }, log: (l) => w.logs.push(l), freeBytes: () => 1e12, newId: () => id, hostname: 'box-1',
    restic: async (args) => {
      w.calls.push(args);
      const scripted = w.answers[args[0]]?.shift();
      const r = typeof scripted === 'function' ? scripted(() => act[args[0]](args)) : (scripted ?? act[args[0]](args));
      return r;
    },
  };
  w.said = () => w.logs.join('\n');
  w.data = () => storage.snaps.filter((s) => !s.tags.some((x) => x.startsWith('mark:')));
  w.complete = () => w.data().filter((s) => storage.snaps.some((m) => m.tags.includes(`mark:${s.id}`)));
  return w;
}
const itemError = (item, message) => ({ message_type: 'error', error: { message }, during: 'archival', item });

test('the first backup makes the storage, and is complete only once restic ended cleanly', async (t) => {
  const w = world(t);
  assert.deepEqual(await backupOnce({}, w.deps), { code: 0 });
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshots', 'init', 'backup', 'backup']);
  assert.ok(w.calls[3].includes(`charter,disk:disk-a,mark:${w.data()[0].id}`));
  assert.equal(w.complete().length, 1);
  assert.match(w.said(), /password/);
});

test('a file that could not be read makes a partial backup: exit 3, the file is named, the last good one still leads', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  const good = w.complete()[0].id;
  w.t += DAY;
  w.answers.backup = [(go) => ({ code: 3, messages: [itemError('/home/tenant/db', 'open /home/tenant/db: permission denied'), ...go().messages] })];
  assert.equal((await backupOnce({}, w.deps)).code, 3);
  assert.deepEqual(w.complete().map((s) => s.id), [good]);
  assert.match(w.said(), /PARTIAL[^]*\/home\/tenant\/db/);
});

const gone = (go) => ({ code: 3, messages: [itemError('/home/tenant/x', 'lstat /home/tenant/x: no such file or directory'), ...go().messages] });

test('when a file went while the backup ran it may have been moved: another pass runs before the backup is called complete', async (t) => {
  const w = world(t);
  w.answers.backup = [gone];
  assert.equal((await backupOnce({}, w.deps)).code, 0);
  assert.equal(w.data().length, 2);
  assert.deepEqual(w.complete().map((s) => s.id), [w.data()[1].id]);
});

test('files that keep going, pass after pass, make it partial, and are named', async (t) => {
  const w = world(t);
  w.answers.backup = [gone, gone, gone, gone];
  assert.equal((await backupOnce({}, w.deps)).code, 3);
  assert.equal(w.data().length, 4);
  assert.equal(w.complete().length, 0);
  assert.match(w.said(), /PARTIAL[^]*\/home\/tenant\/x/);
});

test('exit 3 with no reason given is partial', async (t) => {
  const w = world(t);
  w.answers.backup = [(go) => ({ code: 3, messages: go().messages })];
  assert.equal((await backupOnce({}, w.deps)).code, 3);
  assert.equal(w.complete().length, 0);
});

test('a backup that broke off says FAILED and leaves the last good one leading', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.answers.backup = [{ code: 1, messages: [{ message_type: 'exit_error', code: 1, message: 'connection reset' }] }];
  assert.equal((await backupOnce({}, w.deps)).code, 1);
  assert.equal(w.complete().length, 1);
  assert.match(w.said(), /FAILED[^]*connection reset[^]*last complete backup/);
});

test('an upload that could not be marked complete is not called one', async (t) => {
  const w = world(t);
  w.answers.backup = [(go) => go(), { code: 1, messages: [{ message_type: 'exit_error', message: 'access denied' }] }];
  assert.equal((await backupOnce({}, w.deps)).code, 1);
  assert.equal(w.complete().length, 0);
  assert.match(w.said(), /FAILED[^]*access denied/);
});

test('a wrong password stops at once and makes nothing', async (t) => {
  const w = world(t);
  w.answers.snapshots = [{ code: 12, messages: [] }];
  assert.deepEqual(await backupOnce({}, w.deps), { code: 1, stop: true });
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshots']);
  assert.match(w.said(), /password/);
});

test('a lock left by a box that died while it backed up does not hold up the next backup, on any disk', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.storage.locks = ['someone-else'];
  assert.equal((await backupOnce({}, w.deps)).code, 0);
  assert.ok(!w.calls.some((c) => c[0] === 'unlock'));
});

test('a lock left by a clean-up in a box this disk ran in is cleared at once', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  // The box is made again under another name; the old one's lock is too young for restic to call it stale.
  w.deps.hostname = 'box-2';
  w.storage.locks = ['box-1'];
  w.answers.backup = [{ code: 11, messages: [] }];
  w.calls.length = 0;
  assert.equal((await backupOnce({}, w.deps)).code, 0);
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshots', 'backup', 'list', 'cat', 'unlock', 'backup', 'backup']);
  assert.deepEqual(w.calls[4], ['unlock', '--remove-all']);
});

test('a clean-up lock of another home is never removed: the backup fails and says why', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.storage.locks = ['box-1', 'someone-else'];
  w.storage.exclusive = true;
  w.calls.length = 0;
  assert.equal((await backupOnce({}, w.deps)).code, 1);
  assert.deepEqual(w.calls.filter((c) => c[0] === 'unlock'), [['unlock']]);
  assert.match(w.said(), /locked by another run/);
});

test('a new, empty disk does not back up over another disk\'s backups until it restored them or was told to', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  assert.deepEqual(await backupOnce({}, b.deps), { code: 1, stop: true });
  assert.match(b.said(), /restore[^]*--take-over/);
  assert.equal(b.data().length, 1);
  assert.equal(await restoreHome({}, b.deps), 0);
  assert.equal((await backupOnce({}, b.deps)).code, 0);

  const c = world(t, { id: 'disk-c', storage: a.storage });
  assert.equal((await backupOnce({ takeOver: true }, c.deps)).code, 0);
  assert.equal((await backupOnce({}, c.deps)).code, 0);
});

test('the old home is refused in turn once the new one has backed up, so the two do not mix', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  await restoreHome({}, b.deps);
  b.t += DAY;
  await backupOnce({}, b.deps);
  assert.deepEqual(await backupOnce({}, a.deps), { code: 1, stop: true });
});

test('--keep removes complete backups past the newest n, and partial ones older than the newest complete', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.t += DAY;
  w.answers.backup = [(go) => ({ code: 3, messages: go().messages })];
  await backupOnce({}, w.deps);
  w.t += DAY;
  await backupOnce({}, w.deps);
  const kept = w.complete()[1].id;
  w.t += DAY;
  w.calls.length = 0;
  assert.equal((await backupOnce({ keep: 2 }, w.deps)).code, 0);
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshots', 'backup', 'backup', 'forget', 'prune']);
  assert.equal(w.data().length, 2);
  assert.equal(w.complete().length, 2);
  assert.equal(w.complete()[0].id, kept);
  // Nothing past the newest two: nothing to remove, so no exclusive lock is asked for.
  w.calls.length = 0;
  await backupOnce({ keep: 9 }, w.deps);
  assert.ok(!w.calls.some((c) => c[0] === 'forget' || c[0] === 'prune'));
});

test('--keep counts backups with /root and without it apart: tenant\'s schedule never removes what only root saved', async (t) => {
  const w = world(t);
  w.paths = [w.home, '/root'];
  await backupOnce({}, w.deps);
  const roots = w.complete()[0].id;
  w.paths = [w.home];
  for (let i = 0; i < 3; i++) {
    w.t += DAY;
    assert.equal((await backupOnce({ keep: 1 }, w.deps)).code, 0);
  }
  assert.equal(w.complete().length, 2);
  assert.equal(w.complete()[0].id, roots);
});

test('a home that has only partial backups is guarded too, and --keep never removes another disk\'s partial ones', async (t) => {
  const a = world(t);
  a.answers.backup = [(go) => ({ code: 3, messages: go().messages })];
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  assert.deepEqual(await backupOnce({ keep: 1 }, b.deps), { code: 1, stop: true });
  b.t += DAY;
  assert.equal((await backupOnce({ keep: 1, takeOver: true }, b.deps)).code, 0);
  assert.equal(b.data().length, 2);
});

test('a failed clean-up does not turn a good backup into a failed one, but is said', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.answers.forget = [{ code: 1, messages: [{ message_type: 'exit_error', message: 'no delete right' }] }];
  assert.equal((await backupOnce({ keep: 1 }, w.deps)).code, 0);
  assert.match(w.said(), /old backups were not removed[^]*no delete right/);
});

test('the loop counts from the last complete backup, retries a failure soon, and backs off', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  const first = w.t;
  w.t += 3_600_000;
  const fail = () => ({ code: 1, messages: [] });
  w.answers.backup = [fail(), fail(), undefined];
  await backupLoop({ every: 6 * 3_600_000, rounds: 3 }, async () => w.deps);
  const at = w.complete().map((s) => Date.parse(s.time) - first);
  // Due at 6 h; failed there, again after 10 and then 20 minutes.
  assert.deepEqual(at, [0, 6 * 3_600_000 + 30 * 60_000]);
  assert.ok(w.slept.every((ms) => ms <= 3_600_000));
});

test('the loop ends when trying again cannot help', async (t) => {
  const w = world(t);
  w.answers.snapshots = [{ code: 12, messages: [] }];
  assert.equal(await backupLoop({ every: DAY }, async () => w.deps), 1);
});

test('the loop ends when the run it was in was told to stop', async (t) => {
  const w = world(t);
  let stopped = false;
  w.deps.stopped = () => stopped;
  w.answers.backup = [() => ((stopped = true), { code: 130, messages: [] })];
  assert.equal(await backupLoop({ every: DAY, rounds: 5 }, async () => w.deps), 1);
  assert.deepEqual(w.slept, []);
});

test('the loop outlives a full disk: it says so and tries again', async (t) => {
  const w = world(t);
  w.answers.backup = [() => { throw new Error('ENOSPC: no space left on device'); }];
  assert.equal(await backupLoop({ every: DAY, rounds: 2 }, async () => w.deps), 0);
  assert.match(w.said(), /FAILED: ENOSPC/);
  assert.equal(w.complete().length, 1);
});

test('the box is held for each run and free while the loop sleeps', async (t) => {
  const w = world(t);
  const held = [];
  let holding = false;
  w.deps.locked = async (fn) => {
    holding = true;
    try {
      return await fn();
    } finally {
      holding = false;
    }
  };
  const { sleep, restic } = w.deps;
  w.deps.sleep = (ms) => (held.push(holding), sleep(ms));
  w.deps.restic = (args) => {
    if (args[0] === 'backup') assert.ok(holding);
    return restic(args);
  };
  await backupLoop({ every: DAY, rounds: 2 }, async () => w.deps);
  assert.ok(held.length > 0 && held.every((x) => !x));
});

test('restore takes the newest complete backup, says a newer partial one exists, and warns of the boot script', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const good = a.complete()[0].id;
  a.t += DAY;
  a.answers.backup = [(go) => ({ code: 3, messages: go().messages })];
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage, files: { 'notes.txt': 'hello', '.charter/boot.sh': 'run' } });
  assert.equal(await restoreHome({}, b.deps), 0);
  assert.ok(b.calls.at(-1).some((x) => x === `${good}:${b.home}`));
  assert.equal(read(b.home, 'notes.txt'), 'hello');
  assert.match(b.said(), /partial/);
  assert.match(b.said(), /boot\.sh/);
  assert.deepEqual(readdirSync(join(b.home, '.charter/backup')).filter((n) => n.startsWith('restore-')), []);
});

test('restore keeps files that are already there and differ, lists them, and answers 3; --overwrite puts them back', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  put(b.home, { 'notes.txt': 'newer work' });
  assert.equal(await restoreHome({}, b.deps), 3);
  assert.equal(read(b.home, 'notes.txt'), 'newer work');
  assert.match(b.said(), /--overwrite[^]*notes\.txt/);
  assert.equal(await restoreHome({ overwrite: true }, b.deps), 0);
  assert.equal(read(b.home, 'notes.txt'), 'hello');
});

test('a restore that broke off puts nothing in place and leaves nothing behind', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  b.answers.restore = [(go) => ({ code: 1, messages: [...go().messages, { message_type: 'exit_error', message: 'connection reset' }] })];
  assert.equal(await restoreHome({}, b.deps), 1);
  assert.deepEqual(readdirSync(b.home).filter((n) => n !== '.charter'), []);
  assert.match(b.said(), /FAILED[^]*connection reset/);
  // It did not restore, so it still may not back up over them.
  assert.equal((await backupOnce({}, b.deps)).stop, true);
});

test('a restore killed while it unpacked does not eat the room the next one needs', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const b = world(t, { id: 'disk-b', storage: a.storage });
  put(join(b.home, '.charter-restore-dead'), { half: 'x' });
  b.deps.freeBytes = () => (existsSync(join(b.home, '.charter-restore-dead')) ? 1 : 1e12);
  assert.equal(await restoreHome({}, b.deps), 0, b.said());
});

test('a restore killed while it put files in place goes on from there, with no second download and no more room', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const id = a.complete()[0].id;
  const b = world(t, { id: 'disk-b', storage: a.storage });
  put(join(b.home, `.charter-restore-${id.slice(0, 16)}-ready`), { 'rest.txt': 'left to do' });
  b.deps.freeBytes = () => 1;
  assert.equal(await restoreHome({}, b.deps), 0, b.said());
  assert.equal(read(b.home, 'rest.txt'), 'left to do');
  assert.ok(!b.calls.some((c) => c[0] === 'restore'));
  assert.deepEqual(readdirSync(b.home).filter((n) => n.startsWith('.charter-restore')), []);
});

test('restore says plainly: wrong password, no storage there, no complete backup, unknown id, no room', async (t) => {
  const none = world(t);
  assert.equal(await restoreHome({}, none.deps), 1);
  assert.match(none.said(), /no backup storage/);
  assert.equal(none.storage.made, false);

  const w = world(t);
  w.answers.backup = [(go) => ({ code: 3, messages: go().messages })];
  await backupOnce({}, w.deps);
  w.logs.length = 0;
  assert.equal(await restoreHome({}, w.deps), 1);
  assert.match(w.said(), /no complete backup[^]*--from/);
  assert.equal(await restoreHome({ from: 'ffffffff' }, w.deps), 1);
  assert.match(w.said(), /no backup ffffffff/);
  // A partial one is restored when it is asked for by name.
  assert.equal(await restoreHome({ from: w.storage.snaps[0].id.slice(0, 8) }, w.deps), 0);

  w.answers.snapshots = [{ code: 12, messages: [] }];
  assert.equal(await restoreHome({}, w.deps), 1);
  assert.match(w.said(), /password/);

  await backupOnce({}, w.deps);
  w.deps.freeBytes = () => 1;
  assert.equal(await restoreHome({}, w.deps), 1);
  assert.match(w.said(), /room/);
});

test('--list shows each backup, whether it is complete, and changes nothing', async (t) => {
  const w = world(t);
  await backupOnce({}, w.deps);
  w.logs.length = 0;
  w.calls.length = 0;
  assert.equal(await restoreHome({ list: true }, w.deps), 0);
  assert.match(w.said(), /disk-a-0[^]*complete/);
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshots']);
});

test('one run at a time in a box: a claim of a dead run is passed over, one whose restic still works is not', async (t) => {
  const file = join(tmp(t), 'lock');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const first = takeLock(file);
  assert.throws(() => takeLock(file), /already running/);
  first.release();
  writeFileSync(`${file}.old`, String(dead));
  const second = takeLock(file);
  assert.ok(!existsSync(`${file}.old`));
  second.hold(process.ppid);
  assert.throws(() => takeLock(file), new RegExp(`already running.*${process.ppid}`));
  second.release();
  // The script was killed, and the restic it started was not.
  writeFileSync(`${file}.old`, `${dead} ${process.ppid}`);
  assert.throws(() => takeLock(file), /already running/);
  assert.deepEqual(readdirSync(join(file, '..')), ['lock.old']);
});

test('many runs that start at once after one was killed: never two of them go on', async (t) => {
  const file = join(tmp(t), 'lock');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const code = `import { takeLock } from ${JSON.stringify(new URL('./home-backup.mjs', import.meta.url).href)};
    process.stdout.write('ready');
    process.stdin.once('data', () => {
      try { takeLock(${JSON.stringify(file)}); process.stdout.write(' got'); } catch (e) { process.stdout.write(/already running/.test(e.message) ? ' refused' : e.stack); }
    });`;
  const runs = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] }));
  t.after(() => runs.forEach((r) => r.kill('SIGKILL')));
  const said = runs.map(() => '');
  runs.forEach((r, i) => r.stdout.on('data', (c) => (said[i] += c)));
  const until = (re) => Promise.all(runs.map((r, i) => new Promise((done) => {
    const look = () => re.test(said[i]) && done();
    r.stdout.on('data', look);
    look();
  })));
  await until(/ready/);
  writeFileSync(`${file}.old`, String(dead));
  const all = until(/ready ./);
  for (const r of runs) r.stdin.write('go');
  await all;
  assert.ok(said.every((x) => /^ready (got|refused)$/.test(x)), said.join('\n'));
  assert.ok(said.filter((x) => x === 'ready got').length <= 1, said.join('\n'));
});

test('clearing away an earlier restore removes a link itself, and leaves what it points to alone', async (t) => {
  const a = world(t);
  await backupOnce({}, a.deps);
  const id = a.complete()[0].id;
  const b = world(t, { id: 'disk-b', storage: a.storage });
  const other = tmp(t);
  put(other, { 'sub/keep': 'mine' });
  chmodSync(join(other, 'sub'), 0o755);
  chmodSync(other, 0o755);
  // One as a half-unpacked restore would be named, and one as a finished one.
  symlinkSync(other, join(b.home, '.charter-restore-dead'));
  symlinkSync(other, join(b.home, `.charter-restore-${id.slice(0, 16)}-ready`));
  assert.equal(await restoreHome({}, b.deps), 0, b.said());
  assert.equal(statSync(other).mode & 0o777, 0o755);
  assert.equal(statSync(join(other, 'sub')).mode & 0o777, 0o755);
  assert.equal(read(other, 'sub/keep'), 'mine');
  assert.ok(b.calls.some((c) => c[0] === 'restore'));
  assert.deepEqual(readdirSync(b.home).filter((n) => n.startsWith('.charter-restore')), []);
});

test('the command outside a home says it runs in one, before it reads any settings', async (t) => {
  const lines = [];
  const code = await main('backup', {}, {}, { log: (l) => lines.push(l), bin: join(tmp(t), 'none') });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /inside a Charter home/);
});
