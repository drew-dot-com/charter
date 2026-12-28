/**
 * Tests only: a real sshd on this machine that stands in for a home, run as the user running the tests, as a home's
 * runs as tenant. The tests of charter-mcp use it too.
 */
import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((p) => existsSync(p));

/** False where there is no sshd. A CI machine must have one, so there the tests fail instead of being skipped. */
export function hasSshd(): boolean {
  if (!SSHD && process.env.CI) throw new Error('the home tools need an sshd to be tested against: install openssh-server');
  return SSHD !== undefined;
}

export interface TestHome {
  /** The home folder of the login. */
  root: string;
  /** The private key the home lets in. */
  key: string;
  fingerprint(): string;
  /** Starts the home again with another host key, as a home on a fresh disk has. */
  newHostKey(): Promise<void>;
  /** ssh, with every address led to this home. `port` overrides where; `cutAt` ends stdin after that many bytes. */
  spawn(args: string[], port?: number, cutAt?: number): ChildProcessWithoutNullStreams;
  stop(): void;
}

const keygen = (args: string[]): string => {
  const r = spawnSync('ssh-keygen', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ssh-keygen: ${r.stderr}`);
  return r.stdout;
};

const freePort = (): Promise<number> =>
  new Promise((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

const answers = (port: number): Promise<boolean> =>
  new Promise((ok) => {
    const c = connect(port, '127.0.0.1');
    c.on('connect', () => (c.destroy(), ok(true))).on('error', () => ok(false));
  });

export async function startSshd(): Promise<TestHome> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'charter-sshd-')));
  const file = (name: string): string => join(root, name);
  const port = await freePort();
  keygen(['-q', '-t', 'ed25519', '-N', '', '-f', file('user')]);
  writeFileSync(file('authorized'), readFileSync(file('user.pub')), { mode: 0o600 });
  writeFileSync(
    file('config'),
    [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${file('host')}`, `AuthorizedKeysFile ${file('authorized')}`, 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'UsePAM no', 'PidFile none', 'StrictModes no', `SetEnv HOME=${root}`, ''].join('\n'),
  );
  keygen(['-q', '-t', 'ed25519', '-N', '', '-f', file('host')]);
  // The tests fail logins on purpose, and a newer sshd would shut this machine out for it. An older one has no such line.
  writeFileSync(file('config2'), `${readFileSync(file('config'), 'utf8')}PerSourcePenalties no\n`);
  const config = spawnSync(SSHD!, ['-t', '-f', file('config2')]).status === 0 ? file('config2') : file('config');
  let sshd: ChildProcess | undefined;
  const start = async (): Promise<void> => {
    rmSync(file('host'), { force: true });
    rmSync(file('host.pub'), { force: true });
    keygen(['-q', '-t', 'ed25519', '-N', '', '-f', file('host')]);
    let said = '';
    sshd = spawn(SSHD!, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
    sshd.stderr!.on('data', (c: Buffer) => (said = (said + c).slice(-2000)));
    for (let i = 0; i < 100; i++) {
      if (await answers(port)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`sshd did not start: ${said}`);
  };
  const end = (): Promise<void> => new Promise((ok) => (sshd!.once('exit', () => ok()), sshd!.kill()));
  await start();
  return {
    root,
    key: file('user'),
    fingerprint: () => keygen(['-l', '-f', file('host.pub')]).split(' ')[1]!,
    newHostKey: async () => {
      await end();
      await start();
    },
    spawn: (args, to = port, cutAt) => {
      if (args[0] === '--missing') return spawn(file('no-such-ssh'), []);
      if (args[0] === '--silent') return spawn('sleep', ['30']);
      // The first value given for an option stands, so these win over the ones in `args`.
      const p = spawn('ssh', ['-o', 'HostName=127.0.0.1', '-o', `Port=${to}`, '-o', `User=${userInfo().username}`, ...args]);
      if (cutAt !== undefined) {
        const whole = p.stdin.end.bind(p.stdin) as (b: Buffer) => void;
        p.stdin.end = ((b: Buffer) => (whole(b.subarray(0, cutAt)), p.stdin)) as typeof p.stdin.end;
      }
      return p;
    },
    stop: () => {
      sshd?.kill();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
