import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A server, a client and a signer's client on rattle/base (rattle/serve/src/main.rt). x86-64 Linux with AVX2 only. */
export const PROGRAM = fileURLToPath(new URL('../../rattle/bin/base-serve', import.meta.url));

/** How much later than asked something may happen on a busy machine. */
export const SLACK = 4_000;

/** The program that `CADDY` names, or the first `caddy` in PATH. */
export function caddy(): string | undefined {
  return process.env.CADDY ?? process.env.PATH?.split(':').map((folder) => join(folder, 'caddy')).find((file) => existsSync(file));
}

/**
 * A port that nobody has, for a server that may stop and start on it again. Not one that Linux gives out by itself (from 32768 on), nor one of
 * another test process: either could take it in between, and answer in the place of the server. Nor one of a home, or of its web server (22000 to 23099), which a
 * host under test gives out from the first. A process keeps its ports until it ends, so where it starts to look only saves time.
 */
let next = 10_000 + (process.pid % 200) * 100;
export async function freePort(): Promise<number> {
  for (;;) {
    const port = next;
    next = port >= 30_999 ? 10_000 : port + 1;
    // Claimed before it is tried: to try it is to have it for a moment, and its owner may start just then.
    if ((port >= 22_000 && port < 23_100) || !isOurs(port)) continue;
    const server = createServer();
    const isFree = await new Promise<boolean>((resolve) => { server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)); });
    if (!isFree) continue;
    server.close();
    await once(server, 'close');
    return port;
  }
}

/** Waits until no other process has this lock, and has it until this one ends, however it ends: Linux lets go of it then. For the `before` of a file whose tests need something of which there is only one. */
export async function alone(file: string): Promise<void> {
  const lock = spawn('flock', ['-w', '3000', file, 'sh', '-c', 'echo mine; exec cat'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const said = await Promise.race([once(lock.stdout, 'data').then(([it]) => String(it)), once(lock, 'close').then(() => 'it ended')]);
  assert.equal(said, 'mine\n', `another process has ${file}`);
  lock.unref();
  for (const it of [lock.stdin, lock.stdout] as unknown as Socket[]) it.unref();
}
/** The same for the ports of the homes and of their web servers. A host gives them out from the first, whatever other host is on the machine. */
export const aloneWithHomes = (): Promise<void> => alone(join(tmpdir(), `charter-test-homes-${process.getuid?.() ?? 0}.lock`));

const CLAIMS = join(tmpdir(), `charter-test-ports-${process.getuid?.() ?? 0}`);
const ours = new Set<number>();
const claimOf = (port: number, pid: number | string): string => join(CLAIMS, `${port}.${pid}`);

/**
 * Whether this process has the port for itself now. Each claim is a file of its own with the port and the process in its name, and what is in it says nothing. First comes the claim and then the look at those of others, so of two at once the later
 * one sees the earlier, and both may give way, but never both have it. The claim of a process that has ended is removed by its own name, so that can't take away a new one.
 */
export function isOurs(port: number): boolean {
  if (ours.has(port)) return false;
  mkdirSync(CLAIMS, { recursive: true });
  const mine = claimOf(port, process.pid);
  // One that is there is of an earlier process with this number.
  writeFileSync(mine, '');
  for (const name of readdirSync(CLAIMS)) {
    const [of, pid] = name.split('.');
    if (of !== String(port) || pid === undefined || pid === String(process.pid)) continue;
    if (runs(Number(pid))) {
      rmSync(mine, { force: true });
      return false;
    }
    rmSync(claimOf(port, pid), { force: true });
  }
  if (ours.size === 0) process.once('exit', () => { for (const it of ours) rmSync(claimOf(it, process.pid), { force: true }); });
  ours.add(port);
  return true;
}

function runs(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
