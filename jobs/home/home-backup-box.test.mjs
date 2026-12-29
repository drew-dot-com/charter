// Two homes, one storage: files saved in the first are intact in the second. Each box has 1 CPU, 1 GiB with no swap, a
// read-only root and one way out, an HTTP proxy, as real homes do. CHARTER_IMAGE_TESTS=1 on a docker host runs it.
// CHARTER_BACKUP_IMAGE names a charter-home image already built; CHARTER_BACKUP_OPT a folder to mount as its /opt/x402.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const ready = process.env.CHARTER_IMAGE_TESTS === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const opts = { skip: ready ? false : 'set CHARTER_IMAGE_TESTS=1 on a docker host', timeout: 15 * 60_000 };
const PASSWORD = 'correct horse battery';
const SECRET = 'storage-secret-value';

function sh(cmd, args, input) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, timeout: 10 * 60_000, maxBuffer: 1 << 26 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}
function docker(...args) {
  const r = sh('docker', args);
  assert.equal(r.code, 0, `docker ${args.slice(0, 2).join(' ')}: ${r.out}`);
  return r.out;
}
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('a home saved in one box is whole in a second one, through the proxy, in 1 CPU and 1 GiB', opts, (t) => {
  const p = `charter-backup-test-${process.pid}`;
  const tmp = mkdtempSync(join(tmpdir(), 'charter-box-'));
  const boxes = [];
  const vols = [];
  let image = process.env.CHARTER_BACKUP_IMAGE;
  t.after(() => {
    for (const b of boxes) sh('docker', ['rm', '-f', b]);
    for (const v of vols) sh('docker', ['volume', 'rm', '-f', v]);
    for (const n of ['in', 'out']) sh('docker', ['network', 'rm', `${p}-${n}`]);
    if (!process.env.CHARTER_BACKUP_IMAGE && image) sh('docker', ['rmi', image]);
    rmSync(tmp, { recursive: true, force: true });
  });
  if (!image) {
    image = `${p}:latest`;
    docker('build', '-t', image, DIR);
  }
  const runtime = docker('info', '--format', '{{json .Runtimes}}').includes('"runsc"') ? ['--runtime', 'runsc'] : [];
  const cert = sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'cert.pem'), '-days', '2', '-subj', '/CN=s3.charter.test', '-addext', 'subjectAltName=DNS:s3.charter.test']);
  assert.equal(cert.code, 0, cert.out);
  chmodSync(tmp, 0o755);
  for (const f of ['key.pem', 'cert.pem']) chmodSync(join(tmp, f), 0o644);

  // The homes' network has no way out. The proxy stands on it and on the storage's.
  docker('network', 'create', '--internal', `${p}-in`);
  docker('network', 'create', '--internal', `${p}-out`);
  const stand = (name, net, ...cmd) => {
    boxes.push(`${p}-${name}`);
    docker('run', '-d', '--name', `${p}-${name}`, '--network', `${p}-${net}`, '--network-alias', name === 's3' ? 's3.charter.test' : name, '--user', '0',
      '-v', `${join(DIR, 's3-stand-in.mjs')}:/s3-stand-in.mjs:ro`, '-v', `${tmp}:/tls:ro`, image, 'node', '/s3-stand-in.mjs', ...cmd);
  };
  stand('s3', 'out', 's3', '443', '/store', '/tls/cert.pem', '/tls/key.pem');
  stand('proxy', 'out', 'proxy', '9080');
  docker('network', 'connect', '--alias', 'proxy', `${p}-in`, `${p}-proxy`);

  const opt = process.env.CHARTER_BACKUP_OPT ? ['-v', `${process.env.CHARTER_BACKUP_OPT}:/opt/x402:ro`] : [];
  // gVisor cannot use docker's own resolver, so the proxy goes by its address.
  const proxyIp = JSON.parse(docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', `${p}-proxy`))[`${p}-in`].IPAddress;
  const home = (name) => {
    const n = `${p}-${name}`;
    boxes.push(n);
    vols.push(`${n}-home`, `${n}-root`);
    docker('run', '-d', '--name', n, ...runtime, '--network', `${p}-in`, '--cpus', '1', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '512',
      '--read-only', '--tmpfs', '/tmp:size=256m', '--tmpfs', '/run', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL',
      ...['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL', 'SYS_CHROOT'].flatMap((c) => ['--cap-add', c]), '--user', '0',
      '-v', `${n}-home:/home/tenant`, '-v', `${n}-root:/root`, '-v', `${tmp}:/tls:ro`, ...opt,
      '-e', `HTTPS_PROXY=http://${proxyIp}:9080`, '-e', 'CHARTER_HOME_ROOT=1', '-e', 'SSL_CERT_FILE=/tls/cert.pem',
      image, 'python3', '-c', 'import time\nkeep = bytearray(b"x") * 500_000_000\ntime.sleep(1e6)');
    const as = (user) => (script, input) => sh('docker', ['exec', '-i', '-u', user, '-w', '/home/tenant', n, 'sh', '-c', script], input);
    const box = { n, root: as('0'), tenant: as('10001') };
    box.settle = (password = PASSWORD) => {
      const r = box.tenant('umask 077; mkdir -p .charter; cat > .charter/backup.env', `CHARTER_BACKUP_URL=https://s3.charter.test/bucket/home\nCHARTER_BACKUP_KEY_ID=AKIDTESTVALUE\nCHARTER_BACKUP_KEY_SECRET=${SECRET}\nCHARTER_BACKUP_PASSWORD=${password}\n`);
      assert.equal(r.code, 0, r.out);
    };
    box.x402 = (args, who = 'tenant') => box[who](`node /opt/x402/x402-rent.mjs ${args}`);
    box.settle();
    return box;
  };
  const sums = (box) => box.root('cd /home/tenant && find . -path ./.charter -prune -o -type f -print0 | sort -z | xargs -0 sha256sum; cd /root && find . -type f -print0 | sort -z | xargs -0 -r sha256sum; find /home/tenant /root -path "*/.charter" -prune -o -printf "%P %y %m %U:%G %l\\n" | sort').out;
  const said = [];

  const a = home('a');
  assert.notEqual(a.tenant('curl -sk -m 5 --noproxy "*" https://s3.charter.test/').code, 0, 'the box reached the storage without the proxy');
  const fill = a.tenant(`mkdir -p many .ssh && python3 - <<'PY'
import os
for i in range(8000):
    os.makedirs(f"many/{i % 200}", exist_ok=True)
    open(f"many/{i % 200}/{i}", "w").write(f"PLAINTEXT-MARKER {i}\\n")
with open("big.bin", "wb") as f:
    for _ in range(400): f.write(os.urandom(1 << 20))
PY
chmod 750 many/7; ln -s many/7 link; echo wallet > .charter/x402.key; echo mine > .ssh/authorized_keys; printf '#!/bin/sh\\n' > .charter/boot.sh`);
  assert.equal(fill.code, 0, fill.out);
  assert.equal(a.root('echo root-notes > /root/notes; echo by-root > /home/tenant/root-owned').code, 0);

  // The first backup, as root, with the most memory the processes took read once a second.
  sh('docker', ['exec', '-d', '-u', '0', a.n, 'sh', '-c', 'while :; do ps -eo rss=,args= | grep -E "restic |x402-rent" | grep -v grep >> /run/rss; sleep 1; done']);
  let r = a.x402('backup', 'root');
  said.push(r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /backup complete/);
  assert.equal(docker('inspect', '-f', '{{.State.OOMKilled}} {{.State.Running}}', a.n), 'false true');
  const args = a.root('cat /run/rss').out;
  const peak = Math.max(...args.split('\n').filter((l) => l.includes('/restic ')).map((l) => parseInt(l, 10)));
  t.diagnostic(`${r.out.split('\n').at(-1)}; restic held at most ${Math.round(peak / 1024)} MiB`);
  assert.ok(peak < 450 * 1024, `restic took ${peak} KiB`);

  // Tenant can carry on where root left off, and is told what only root can save.
  r = a.x402('backup');
  said.push(r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\/root is not in this backup/);
  assert.equal((r = a.x402('backup', 'root')).code, 0, r.out);
  const whole = sums(a).split('\n').filter((l) => !/authorized_keys/.test(l)).join('\n');

  // A box stopped in the middle of a backup.
  assert.equal(a.tenant('head -c 150000000 /dev/urandom > later.bin').code, 0);
  // Told to stop first: it says so and leaves the box free for the next run.
  r = a.root('timeout --preserve-status -s TERM 4 node /opt/x402/x402-rent.mjs backup');
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /backup FAILED/);
  sh('docker', ['exec', '-d', '-u', '0', a.n, 'node', '/opt/x402/x402-rent.mjs', 'backup']);
  const stored = () => Number(docker('exec', `${p}-s3`, 'sh', '-c', 'du -sk /store | cut -f1'));
  const before = stored();
  for (const end = Date.now() + 60_000; stored() - before < 30_000; pause(200)) assert.ok(Date.now() < end, 'the backup never got going');
  docker('kill', a.n);
  docker('start', a.n);
  r = a.x402('restore --list', 'root');
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.split('\n').filter((l) => /complete/.test(l)).length, 3, r.out);

  // Tenant's schedule sleeps, and root can still work; hanging up does not end it; and what root wrote is no trouble to tenant.
  sh('docker', ['exec', '-d', '-u', '10001', a.n, 'sh', '-c', 'cd; nohup node /opt/x402/x402-rent.mjs backup --every 1d > /tmp/loop.log 2>&1']);
  for (const end = Date.now() + 60_000; !/next backup at/.test(a.root('cat /tmp/loop.log').out); pause(500)) assert.ok(Date.now() < end, a.root('cat /tmp/loop.log').out);
  a.root('pkill -HUP -f "backup --every"');
  assert.equal((r = a.x402('restore --list', 'root')).code, 0, r.out);
  assert.equal(a.root('pgrep -f "x402-rent.mjs backup --every"').code, 0, 'the schedule ended at a hangup');
  assert.equal(a.root('find /home/tenant/.charter/backup -maxdepth 1 -name "*.json*" ! -user 10001').out, '');

  // What lies in the storage says nothing.
  const grep = sh('docker', ['exec', `${p}-s3`, 'grep', '-rlaE', `PLAINTEXT-MARKER|root-notes|big\\.bin|${PASSWORD}|${SECRET}`, '/store']);
  assert.equal(grep.code, 1, grep.out);

  // The second home, on a disk of its own.
  const b = home('b');
  r = b.x402('backup', 'root');
  said.push(r.out);
  assert.equal(r.code, 1);
  assert.match(r.out, /another home/);
  b.settle('some other password');
  r = b.x402('restore', 'root');
  said.push(r.out);
  assert.equal(r.code, 1);
  assert.match(r.out, /password/);
  b.settle();
  r = b.x402('restore', 'root');
  said.push(r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /boot\.sh/);
  assert.equal(sums(b).split('\n').filter((l) => !/authorized_keys/.test(l)).join('\n'), whole);
  assert.equal(b.root('test -e /home/tenant/.charter/x402.key || test -e /home/tenant/.ssh/authorized_keys').code, 1, 'a file of the old home came along');

  // It goes on from there, as tenant too, and work done here since is kept.
  assert.equal((r = b.x402('backup')).code, 0, r.out);
  assert.equal(b.tenant('echo newer > many/7/7').code, 0);
  r = b.x402('restore');
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /many\/7\/7/);
  assert.equal(b.tenant('cat many/7/7').out, 'newer');

  for (const s of [PASSWORD, SECRET, 'AKIDTESTVALUE', 'some other password']) assert.ok(!said.join('\n').includes(s) && !args.includes(s), `${s} was shown`);
});
