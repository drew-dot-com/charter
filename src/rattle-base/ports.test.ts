// The ports of the tests (serve.ts): each belongs to one test process until it ends, also if many ask at once and find what others left behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SERVE = new URL('./serve.ts', import.meta.url).href;
const PORTS = 1500;

/** Processes that ask for the same ports in the same moment, and keep them until all have asked. */
async function claimed(folder: string, processes: number): Promise<number[][]> {
  const script = `import { isOurs } from ${JSON.stringify(SERVE)};
process.stdout.write('ready\\n');
process.stdin.once('data', () => {
  const mine = [];
  for (let port = 40000; port < ${40_000 + PORTS}; port++) if (isOurs(port)) mine.push(port);
  process.stdout.write(JSON.stringify(mine) + '\\n');
  process.stdin.once('data', () => process.exit(0));
});`;
  const all = Array.from({ length: processes }, () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: { ...process.env, TMPDIR: folder }, stdio: ['pipe', 'pipe', 'inherit'] });
    let text = '';
    let wake = (): void => {};
    child.stdout.on('data', (part: Buffer) => { text += String(part); wake(); });
    const line = async (n: number): Promise<string> => {
      while (text.split('\n').length <= n + 1) await new Promise<void>((resolve) => { wake = resolve; });
      return text.split('\n')[n]!;
    };
    return { child, line };
  });
  const limit = setTimeout(() => { for (const { child } of all) child.kill('SIGKILL'); }, 60_000);
  await Promise.all(all.map(({ line }) => line(0)));
  for (const { child } of all) child.stdin.write('go\n');
  const out = await Promise.all(all.map(async ({ line }) => JSON.parse(await line(1)) as number[]));
  await Promise.all(all.map(({ child }) => new Promise((resolve) => { child.once('close', resolve); child.stdin.write('end\n'); })));
  clearTimeout(limit);
  return out;
}

test('a port whose owner was killed goes to one process alone, however many find it, and an empty file blocks none', { timeout: 120_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'charter-ports-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const claims = join(folder, `charter-test-ports-${process.getuid?.() ?? 0}`);
  mkdirSync(claims);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  for (let port = 40_000; port < 40_000 + PORTS; port++) {
    // As they were written before, with the owner in the file, and as they are now. Every tenth is empty.
    writeFileSync(join(claims, String(port)), port % 10 ? String(dead) : '');
    writeFileSync(join(claims, `${port}.${dead}`), '');
  }
  const all = await claimed(folder, 6);
  const owned = all.flat();
  t.diagnostic(`${owned.length} claims of ${new Set(owned).size} ports`);
  assert.equal(new Set(owned).size, owned.length, 'none has two owners');
  // Two that ask at once may both give way, so not each port has an owner.
  assert.ok(owned.filter((port) => port % 10 === 0).length > 0, 'nor is one with an empty file left out');
  // They have ended, so each is free again, for one that is alone.
  const [alone] = await claimed(folder, 1);
  assert.equal(alone!.length, PORTS);
});

test('a port that another process has is not even tried, since its server may be about to start again', { timeout: 60_000 }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'charter-ports-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const claims = JSON.stringify(join(folder, `charter-test-ports-${process.getuid?.() ?? 0}`));
  // It has the claims of this process in its way, at each third of the next 30 ports, and no server is there.
  const script = `import net from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { freePort } from ${JSON.stringify(SERVE)};
const tried = [];
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...more) { tried.push(port); return listen.call(this, port, ...more); };
const first = await freePort();
const taken = Array.from({ length: 10 }, (_, n) => first + 3 * n + 1);
mkdirSync(${claims}, { recursive: true });
for (const port of taken) writeFileSync(${claims} + '/' + port + '.' + ${process.pid}, '');
const got = [];
for (let n = 0; n < 20; n++) got.push(await freePort());
process.stdout.write(JSON.stringify({ taken, tried, got }));`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: { ...process.env, TMPDIR: folder }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(status, 0, stderr);
  const { taken, tried, got } = JSON.parse(stdout) as Record<'taken' | 'tried' | 'got', number[]>;
  assert.deepEqual(taken!.filter((port) => tried!.includes(port) || got!.includes(port)), []);
  assert.equal(new Set(got).size, 20);
});
