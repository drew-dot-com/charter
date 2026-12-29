// The real restic against a small S3 server. Set RESTIC_BIN to a restic 0.20 binary to run it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupOnce, hideSecrets, parseSettings, resticEnv, restoreHome, runRestic } from './home-backup.mjs';
import { connectProxy, s3Server } from './s3-stand-in.mjs';

const bin = process.env.RESTIC_BIN;
const opts = { skip: bin ? false : 'set RESTIC_BIN to a restic 0.20 binary', timeout: 180_000 };
const PASSWORD = 'correct horse battery';
const SECRET = 'storage-secret-value';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

async function setup(t, s3 = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'charter-restic-'));
  const server = s3Server(s3);
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const home = join(dir, 'home');
  const w = { dir, home, server, port, logs: [], args: [], child: undefined };
  w.fresh = () => mkdirSync(join(home, '.charter'), { recursive: true });
  w.fresh();
  w.deps = ({ password = PASSWORD, url = `http://127.0.0.1:${port}/bucket/home`, env = {} } = {}) => {
    const settings = parseSettings(`CHARTER_BACKUP_URL=${url}\nCHARTER_BACKUP_KEY_ID=AKIDTESTVALUE\nCHARTER_BACKUP_KEY_SECRET=${SECRET}\nCHARTER_BACKUP_PASSWORD=${password}\n`);
    const stateDir = join(home, '.charter', 'backup');
    const work = join(stateDir, 'tenant');
    mkdirSync(join(work, 'tmp'), { recursive: true });
    const childEnv = resticEnv(settings, { work }, { PATH: process.env.PATH, HOME: home, ...env });
    return {
      url: settings.url, folders: [home], stateDir, work, env: {}, now: Date.now, sleep: async () => {}, freeBytes: () => 1e12,
      hostname: hostname(), newId: () => randomBytes(8).toString('hex'), log: (l) => w.logs.push(hideSecrets(l, settings.secrets)),
      restic: (args) => {
        w.args.push(args);
        return runRestic(args, { bin, env: childEnv, onChild: (c) => (w.child = c) });
      },
    };
  };
  w.said = () => w.logs.join('\n');
  return w;
}

test('a home comes back whole on a fresh disk, and the wallet, settings and this home\'s SSH files stay behind', opts, async (t) => {
  const w = await setup(t);
  const big = randomBytes(6_000_000);
  writeFileSync(join(w.home, 'big.bin'), big);
  writeFileSync(join(w.home, 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(w.home, 'run.sh'), 0o750);
  writeFileSync(join(w.home, 'an odd [name] *.txt'), 'odd');
  symlinkSync('run.sh', join(w.home, 'link'));
  mkdirSync(join(w.home, 'empty'));
  mkdirSync(join(w.home, '.ssh/host'), { recursive: true });
  mkdirSync(join(w.home, 'work/.ssh'), { recursive: true });
  for (const f of ['.charter/x402.key', '.charter/payer.key', '.charter/backup.env', '.ssh/authorized_keys', '.ssh/environment', '.ssh/host/k']) writeFileSync(join(w.home, f), 'this home only');
  writeFileSync(join(w.home, '.ssh/id_ed25519'), 'the renter\'s own');
  // The same name elsewhere is the renter's own file.
  writeFileSync(join(w.home, 'work/.ssh/authorized_keys'), 'mine');
  assert.deepEqual(await backupOnce({}, w.deps()), { code: 0 }, w.said());

  renameSync(w.home, join(w.dir, 'old'));
  w.fresh();
  assert.equal(await restoreHome({}, w.deps()), 0, w.said());
  assert.ok(readFileSync(join(w.home, 'big.bin')).equals(big));
  assert.equal(statSync(join(w.home, 'run.sh')).mode & 0o777, 0o750);
  assert.equal(statSync(join(w.home, 'run.sh')).mtimeMs, statSync(join(w.dir, 'old/run.sh')).mtimeMs);
  assert.equal(readFileSync(join(w.home, 'an odd [name] *.txt'), 'utf8'), 'odd');
  assert.equal(readlinkSync(join(w.home, 'link')), 'run.sh');
  assert.deepEqual(readdirSync(join(w.home, 'empty')), []);
  assert.deepEqual(readdirSync(join(w.home, '.ssh')), ['id_ed25519']);
  assert.equal(readFileSync(join(w.home, 'work/.ssh/authorized_keys'), 'utf8'), 'mine');
  assert.deepEqual(readdirSync(join(w.home, '.charter')), ['backup']);
});

test('what is stored cannot be read without the password: no text, no file names', opts, async (t) => {
  const w = await setup(t);
  mkdirSync(join(w.home, 'very-secret-project'));
  writeFileSync(join(w.home, 'very-secret-project', 'plan-for-monday.txt'), 'PLAINTEXT-MARKER '.repeat(2000));
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  const objects = [...w.server.seen.store.entries()];
  assert.ok(objects.length > 3);
  for (const [name, bytes] of objects) {
    for (const plain of ['PLAINTEXT-MARKER', 'very-secret-project', 'plan-for-monday', PASSWORD, SECRET]) {
      assert.ok(!bytes.includes(plain) && !name.includes(plain), `${plain} in ${name}`);
    }
  }
  w.logs.length = 0;
  const before = objects.length;
  assert.equal(await restoreHome({}, w.deps({ password: 'not the password at all' })), 1);
  assert.match(w.said(), /password/);
  assert.equal((await backupOnce({}, w.deps({ password: 'not the password at all' }))).stop, true);
  assert.equal([...w.server.seen.store.keys()].length, before);
  const said = JSON.stringify([w.logs, w.args]);
  for (const s of [PASSWORD, SECRET, 'AKIDTESTVALUE', 'not the password']) assert.ok(!said.includes(s), `${s} was shown`);
});

test('a second backup sends only what changed', opts, async (t) => {
  const w = await setup(t);
  writeFileSync(join(w.home, 'big.bin'), randomBytes(8_000_000));
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  const first = w.server.seen.sent;
  assert.ok(first > 8_000_000);
  writeFileSync(join(w.home, 'small.txt'), 'one more line');
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  assert.ok(w.server.seen.sent - first < 200_000, `${w.server.seen.sent - first} bytes sent for a small change`);
});

test('a backup killed on the way leaves the last good one, and the next run completes', opts, async (t) => {
  let arm = false;
  const w = await setup(t, {
    hook: (req) => {
      if (!arm || req.method !== 'PUT' || !req.url.includes('/data/')) return false;
      arm = false;
      w.child.kill('SIGKILL');
      return true;
    },
  });
  writeFileSync(join(w.home, 'work.txt'), 'good');
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  writeFileSync(join(w.home, 'work.txt'), 'later');
  writeFileSync(join(w.home, 'big.bin'), randomBytes(20_000_000));
  arm = true;
  assert.equal((await backupOnce({}, w.deps())).code, 1);
  assert.match(w.said(), /FAILED[^]*last complete backup is still/);

  renameSync(w.home, join(w.dir, 'old'));
  w.fresh();
  assert.equal(await restoreHome({}, w.deps()), 0, w.said());
  assert.equal(readFileSync(join(w.home, 'work.txt'), 'utf8'), 'good');
  assert.ok(!existsSync(join(w.home, 'big.bin')));

  rmSync(w.home, { recursive: true });
  renameSync(join(w.dir, 'old'), w.home);
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
});

test('a lock another run holds does not hold up a backup; a clean-up waits, unless the lock is this disk\'s own', opts, async (t) => {
  const w = await setup(t);
  writeFileSync(join(w.home, 'a'), 'x');
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  // A running restic holds a lock that restic itself will not call stale. The state file says whose boxes are ours.
  const env = resticEnv(parseSettings(`CHARTER_BACKUP_URL=${w.deps().url}\nCHARTER_BACKUP_KEY_ID=AKIDTESTVALUE\nCHARTER_BACKUP_KEY_SECRET=${SECRET}\nCHARTER_BACKUP_PASSWORD=${PASSWORD}`), { work: join(w.home, '.charter/backup/tenant') }, { PATH: process.env.PATH, HOME: w.home });
  const holder = spawn(bin, ['backup', '--stdin', '--tag', 'x'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => holder.kill('SIGKILL'));
  const locks = () => [...w.server.seen.store.keys()].filter((k) => k.includes('/locks/')).length;
  for (const end = Date.now() + 20_000; locks() === 0; await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, 'no lock was taken');
  const state = join(w.home, '.charter/backup/state.json');
  const kept = readFileSync(state, 'utf8');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(kept), boxes: ['box-of-someone'] }));
  assert.equal((await backupOnce({ keep: 1 }, { ...w.deps(), hostname: 'box-now' })).code, 0, w.said());
  assert.match(w.said(), /old backups were not removed/);
  assert.equal(locks(), 1);
  writeFileSync(state, kept);
  w.logs.length = 0;
  assert.equal((await backupOnce({ keep: 1 }, w.deps())).code, 0, w.said());
  assert.doesNotMatch(w.said(), /not removed/);
});

test('a folder renamed while a backup runs is in it all the same', opts, async (t) => {
  let arm = true;
  const w = await setup(t, {
    hook: (req) => {
      if (arm && req.method === 'PUT' && req.url.includes('/data/')) {
        arm = false;
        renameSync(join(w.home, 'zdir'), join(w.home, 'a_renamed'));
      }
      return false;
    },
  });
  writeFileSync(join(w.home, 'big.bin'), randomBytes(45_000_000));
  mkdirSync(join(w.home, 'zdir'));
  writeFileSync(join(w.home, 'zdir', 'f'), 'moved');
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  assert.equal(arm, false);
  rmSync(join(w.home, 'a_renamed'), { recursive: true });
  assert.equal(await restoreHome({}, w.deps()), 0, w.said());
  // Under its old name when restic read it before it moved, under the new one when it had to go over the home again.
  const name = ['zdir', 'a_renamed'].find((n) => existsSync(join(w.home, n, 'f')));
  assert.ok(name, w.said());
  assert.equal(readFileSync(join(w.home, name, 'f'), 'utf8'), 'moved');
});

test('an unreadable file makes a partial backup that restore passes over', { ...opts, skip: opts.skip || (process.getuid() === 0 ? 'root reads every file' : false) }, async (t) => {
  const w = await setup(t);
  writeFileSync(join(w.home, 'a'), 'first');
  assert.equal((await backupOnce({}, w.deps())).code, 0, w.said());
  writeFileSync(join(w.home, 'a'), 'second');
  writeFileSync(join(w.home, 'locked'), 'x');
  chmodSync(join(w.home, 'locked'), 0);
  assert.equal((await backupOnce({}, w.deps())).code, 3);
  assert.match(w.said(), /PARTIAL[^]*locked/);
  rmSync(join(w.home, 'a'));
  await restoreHome({}, w.deps());
  assert.equal(readFileSync(join(w.home, 'a'), 'utf8'), 'first');
});

test('--keep leaves the newest complete backups, and what is left restores', opts, async (t) => {
  const w = await setup(t);
  for (const text of ['one', 'two', 'three']) {
    writeFileSync(join(w.home, 'a'), text);
    assert.equal((await backupOnce({ keep: 2 }, w.deps())).code, 0, w.said());
  }
  w.logs.length = 0;
  await restoreHome({ list: true }, w.deps());
  assert.equal(w.logs.length, 2, w.said());
  assert.doesNotMatch(w.said(), /partial/);
  assert.equal(await restoreHome({ overwrite: true, from: w.logs[0].split(' ')[0] }, w.deps()), 0, w.said());
  assert.equal(readFileSync(join(w.home, 'a'), 'utf8'), 'two');
});

test('it goes out through the proxy, over TLS, and not without it', opts, async (t) => {
  const tlsDir = mkdtempSync(join(tmpdir(), 'charter-tls-'));
  t.after(() => rmSync(tlsDir, { recursive: true, force: true }));
  const [cert, key] = [join(tlsDir, 'cert.pem'), join(tlsDir, 'key.pem')];
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=s3.charter.test', '-addext', 'subjectAltName=DNS:s3.charter.test'], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const w = await setup(t, { tls: { cert: readFileSync(cert), key: readFileSync(key) } });
  const proxy = connectProxy({ route: () => '127.0.0.1' });
  const port = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  writeFileSync(join(w.home, 'a'), 'x');
  const url = `https://s3.charter.test:${w.port}/bucket/home`;
  const env = { HTTPS_PROXY: `http://127.0.0.1:${port}`, RESTIC_CACERT: cert };
  assert.equal((await backupOnce({}, w.deps({ url, env }))).code, 0, w.said());
  assert.ok(proxy.seen.length > 0);
  assert.ok(proxy.seen.every((x) => x === `s3.charter.test:${w.port}`));
});
