import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSite, publishSite, REMOTE_SCRIPT, SITE_MAX_BYTES, SITE_MAX_FILES, uploadOf, type PublishIo } from './publish.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'publish-'));
const site = (files: Record<string, string>): string => {
  const dir = tmp();
  for (const [p, v] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), v);
  }
  return dir;
};
const TO = { ssh: { host: '37.27.86.235', port: 22003 }, url: 'https://h0123456789abcdef.homes.example.net' };

test('publish.ts is the same file in the charter CLI and in charter-mcp', () => {
  assert.equal(readFileSync(new URL('./publish.ts', import.meta.url), 'utf8'), readFileSync(new URL('../mcp/src/publish.ts', import.meta.url), 'utf8'));
});

test('collectSite: every regular file by its path; hidden names are left out and named, .well-known goes', () => {
  const s = collectSite(site({ 'index.html': 'hi', 'a/b/c.css': 'x', '.env': 'KEY', '.git/config': 'x', 'a/.DS_Store': 'x', '.well-known/card.json': '{}' }));
  assert.deepEqual(s.files.map((f) => f.path), ['.well-known/card.json', 'a/b/c.css', 'index.html']);
  assert.deepEqual(s.skipped, ['.env', '.git', 'a/.DS_Store']);
  assert.equal(s.bytes, 5);
});

test('collectSite: a decomposed name is published composed, and two spellings of one name are refused', () => {
  // macOS spells café decomposed on disk; a browser asks for the composed spelling.
  const s = collectSite(site({ 'cafe\u0301.html': 'x', 'index.html': 'hi' }));
  assert.deepEqual(s.files.map((f) => f.path), ['caf\u00e9.html', 'index.html']);
  assert.equal(s.files[0]!.data.toString('utf8'), 'x');
  const both = site({ 'cafe\u0301.html': 'x' });
  writeFileSync(join(both, 'caf\u00e9.html'), 'y');
  assert.throws(() => collectSite(both), /both publish as caf\u00e9\.html/);
});

test('collectSite: a symlink anywhere is refused by name, whether it leaves the folder or not', () => {
  const secret = join(site({ key: 'secret' }), 'key');
  for (const [name, target] of [['out', secret], ['dir', '/etc'], ['in', 'index.html'], ['dangling', 'nope']] as const) {
    const dir = site({ 'index.html': 'hi', 'sub/x': 'x' });
    symlinkSync(target, join(dir, 'sub', name));
    assert.throws(() => collectSite(dir), new RegExp(`sub/${name} is a symlink`));
  }
});

test('collectSite: a special file, a name with a control character or backslash, an empty folder, a file and a missing folder are refused', () => {
  const fifo = site({ 'index.html': 'x' });
  execFileSync('mkfifo', [join(fifo, 'pipe')]);
  assert.throws(() => collectSite(fifo), /pipe is not a regular file/);
  for (const bad of ['a\nb', 'a\\b']) assert.throws(() => collectSite(site({ [bad]: 'x' })), /name/);
  assert.throws(() => collectSite(tmp()), /no files/);
  assert.throws(() => collectSite(site({ '.env': 'x' })), /no files/);
  assert.throws(() => collectSite(join(site({ a: 'x' }), 'a')), /not a folder/);
  assert.throws(() => collectSite(join(tmp(), 'nope')), /not a folder/);
});

test('collectSite: over the size or file cap is refused before anything is read into memory', () => {
  const dir = site({ big: '' });
  truncateSync(join(dir, 'big'), SITE_MAX_BYTES);
  assert.equal(collectSite(dir).bytes, SITE_MAX_BYTES);
  writeFileSync(join(dir, 'one'), 'x');
  assert.throws(() => collectSite(dir), /20 MiB/);
  const many = tmp();
  for (let i = 0; i <= SITE_MAX_FILES; i++) writeFileSync(join(many, `f${i}`), '');
  assert.throws(() => collectSite(many), /1000 files/);
});

test('REMOTE_SCRIPT: replaces the folder with what is sent, keeps one earlier copy, and a cut upload changes nothing', () => {
  const home = tmp();
  const run = (stdin: Buffer) => execFileSync('sh', ['-c', REMOTE_SCRIPT], { input: stdin, env: { PATH: process.env.PATH!, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const read = (p: string) => readFileSync(join(home, p), 'utf8');
  const long = `${'d'.repeat(120)}/ü.html`;
  run(uploadOf([{ path: 'index.html', data: Buffer.from('one') }, { path: 'old.html', data: Buffer.from('old') }, { path: long, data: Buffer.from('long') }]));
  assert.equal(read('charter-public/index.html'), 'one');
  assert.equal(readdirSync(join(home, 'charter-public')).length, 3);
  assert.equal(read(`charter-public/${long}`), 'long');
  const two = uploadOf([{ path: 'index.html', data: Buffer.from('two'.repeat(1000)) }]);
  assert.throws(() => run(two.subarray(0, 1000)));
  assert.equal(read('charter-public/index.html'), 'one', 'a failed upload leaves the site as it was');
  assert.throws(() => run(Buffer.alloc(0)));
  assert.equal(read('charter-public/index.html'), 'one');
  run(two);
  run(two);
  assert.deepEqual(readdirSync(join(home, 'charter-public')), ['index.html']);
  assert.ok(existsSync(join(home, '.charter-public.old')));
});

test('REMOTE_SCRIPT: a charter-public that is a symlink is moved aside, not written through', () => {
  const home = tmp();
  const other = site({ keep: 'keep' });
  symlinkSync(other, join(home, 'charter-public'));
  execFileSync('sh', ['-c', REMOTE_SCRIPT], { input: uploadOf([{ path: 'a', data: Buffer.from('a') }]), env: { PATH: process.env.PATH!, HOME: home } });
  assert.deepEqual(readdirSync(other), ['keep']);
  assert.equal(readFileSync(join(home, 'charter-public', 'a'), 'utf8'), 'a');
});

function fakeIo(over: Partial<PublishIo> = {}) {
  const ssh: string[][] = [];
  let t = 0;
  const io: PublishIo = {
    ssh: async (args) => (ssh.push(args), { code: 0, stderr: '' }),
    get: async () => Buffer.from('hi'),
    now: () => t,
    sleep: async (ms) => void (t += ms),
    ...over,
  };
  return { io, ssh };
}

test('publishSite: sends the files over ssh as tenant and answers the address once it serves them', async () => {
  const { io, ssh } = fakeIo();
  const r = await publishSite(io, site({ 'index.html': 'hi' }), TO, '/k/id');
  assert.deepEqual(r, { url: TO.url, files: 1, bytes: 2, skipped: [], index: true, live: true });
  assert.deepEqual(ssh, [['-p', '22003', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-i', '/k/id', '-o', 'IdentitiesOnly=yes', '--', 'tenant@37.27.86.235', REMOTE_SCRIPT]]);
});

test('publishSite: an address that keeps answering something else is said, not hidden; it waits for the host to read the folder', async () => {
  let n = 0;
  const later = fakeIo({ get: async () => (++n < 4 ? undefined : Buffer.from('hi')) });
  assert.equal((await publishSite(later.io, site({ 'a.txt': 'hi' }), TO)).live, true);
  const never = fakeIo({ get: async () => Buffer.from('my api') });
  const r = await publishSite(never.io, site({ 'a.txt': 'hi' }), TO);
  assert.equal(r.live, false);
  assert.equal(r.index, false);
});

test('publishSite: a failed ssh is an error with ssh\'s own words, and a bad folder never reaches ssh', async () => {
  const f = fakeIo({ ssh: async () => ({ code: 255, stderr: 'tenant@37.27.86.235: Permission denied (publickey).\n' }) });
  await assert.rejects(publishSite(f.io, site({ a: 'x' }), TO), /Permission denied/);
  const g = fakeIo();
  await assert.rejects(publishSite(g.io, tmp(), TO), /no files/);
  assert.deepEqual(g.ssh, []);
});
