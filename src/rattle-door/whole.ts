// The whole door in Rattle (`charter-door door`) as a process, for tests: with nothing beside it, or in a town (town.ts) with the real key program and a Caddy of its own.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { caddy, freePort } from '../rattle-base/serve.js';
import { DOOR_PROGRAM, folder, stopFirst, testLimits, texts, type Limits, type Running, type Until } from './programs.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const OUT_CONFIG = fileURLToPath(new URL('../../deploy/door-rattle/Caddyfile.out', import.meta.url));
/** How long a program may take to end by itself before it is killed. The door waits longer than that only for a request under way. */
const END_MS = 5_000;

/** Those that it has by itself (`DOOR_LIMITS` in rattle/door/src/main.rt), where they are not those of the pages. */
export const DOOR_CONNECTIONS = 208;

/** The settings that the door does not start without. The files of keys are not there: it must not look. */
export const least = (port: number, dataDir: string): Record<string, string> => ({
  CHARTER_DOOR_PORT: String(port),
  CHARTER_DATA_DIR: dataDir,
  CHARTER_DOOR_PAYER_KEY_FILE: join(dataDir, 'no-payer.key'),
  CHARTER_CLAIM_KEY_FILE: join(dataDir, 'no-claim.key'),
  CHARTER_SWEEP_TO: `0x${'cd'.repeat(20)}`,
  CHARTER_KEYS_SOCKET: join(dataDir, 'no-keys.sock'),
});

export interface Process {
  child: ChildProcess;
  /** What it wrote so far, to both. */
  said: () => string;
  /** Its status, or null if a signal ended it or it could not be started. */
  ended: Promise<number | null>;
  /** Ends it, by SIGKILL if the first did not do it in time. */
  stop(how?: 'SIGTERM' | 'SIGKILL'): Promise<number | null>;
}

/** Starts a program, whose words are kept. */
export function begin(program: string, args: string[], env: Record<string, string | undefined>, stdin: 'ignore' | 'pipe' = 'ignore'): Process {
  const child = spawn(program, args, { env, stdio: [stdin, 'pipe', 'pipe'], cwd: REPO });
  let text = '';
  for (const from of [child.stdout!, child.stderr!]) from.setEncoding('utf8').on('data', (part: string) => { text = (text + part).slice(-65_536); });
  const ended = once(child, 'close').then(([status]) => status as number | null, (e: unknown) => {
    if (child.pid !== undefined) throw e;
    // There is no such program, for one. Who waits for its words is told so, and there is nothing to stop.
    text += String(e);
    return null;
  });
  /** strace ends with the program that it started, and leaves it behind when it is ended itself. */
  const signal = (how: 'SIGTERM' | 'SIGKILL'): void => {
    if (program !== 'strace') return void child.kill(how);
    try {
      for (const pid of readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(' ')) process.kill(Number(pid), how);
    } catch {
      // It has ended.
    }
  };
  return {
    child, ended, said: () => text,
    async stop(how = 'SIGTERM') {
      signal(how);
      const late = setTimeout(() => signal('SIGKILL'), END_MS);
      const status = await ended;
      clearTimeout(late);
      return status;
    },
  };
}

/** Waits until it wrote `text`. */
export async function saysIt(it: Process, text: string, ms = 60_000): Promise<void> {
  let hasEnded = false;
  void it.ended.then(() => { hasEnded = true; });
  for (const until = Date.now() + ms; !it.said().includes(text); await sleep(20)) {
    if (hasEnded) throw new Error(`it ended before it said "${text}": ${it.said()}`);
    if (Date.now() > until) throw new Error(`it did not say "${text}": ${it.said()}`);
  }
}

export interface Whole extends Running, Pick<Process, 'said' | 'ended'> {
  pid: number;
  dataDir: string;
  end(how?: 'SIGTERM' | 'SIGKILL'): Promise<number | null>;
}

/** Starts the door on 127.0.0.1, with these settings beside `least`. Nobody is where it would find the way out and the key program, unless `ports` and `env` say so. */
export async function startWhole(t: Until, website: string, o: { env?: Record<string, string>; dataDir?: string; ports?: string; args?: string[]; limits?: Partial<Limits>; before?: string[] } = {}): Promise<Whole> {
  const dataDir = o.dataDir ?? folder(t);
  const port = await freePort();
  const limits = o.limits ? testLimits({ connections: DOOR_CONNECTIONS, ...o.limits }) : [];
  const [program, ...args] = [...(o.before ?? []), DOOR_PROGRAM, 'door', website, await texts(), o.ports ?? '1,1,1,1', ...limits, ...(o.args ?? [])];
  const it = begin(program!, args, { ...(o.before ? { PATH: process.env.PATH } : {}), ...least(port, dataDir), ...o.env });
  stopFirst(t, async () => void (await it.stop('SIGKILL')));
  await saysIt(it, 'charter-door listening on ');
  return { port, dataDir, pid: it.child.pid!, said: it.said, ended: it.ended, end: it.stop, stop: async () => void (await it.stop()) };
}

/** Starts Caddy as the way out of one door. Gives its ports, as `charter-door door` takes them. */
export async function wayOut(env: Record<string, string>): Promise<{ ports: string; process: Process }> {
  const program = caddy();
  if (!program) throw new Error('there is no caddy in PATH or CADDY');
  const ports = [await freePort(), await freePort(), await freePort(), await freePort()].map(String) as [string, string, string, string];
  const home = mkdtempSync(join(tmpdir(), 'charter-caddy-'));
  const it = begin(program, ['run', '--adapter', 'caddyfile', '--config', OUT_CONFIG], {
    PATH: process.env.PATH, HOME: home, CHARTER_OUT_HOSTS_PORT: ports[0], CHARTER_OUT_PAYAI_PORT: ports[1], CHARTER_OUT_COINBASE_PORT: ports[2], CHARTER_OUT_RPC_PORT: ports[3], ...env,
  });
  void it.ended.then(() => rmSync(home, { recursive: true, force: true }));
  await saysIt(it, 'serving initial configuration').catch(async (e: unknown) => (await it.stop('SIGKILL'), Promise.reject(e)));
  return { ports: ports.join(','), process: it };
}
