// One measured run: a fresh home opened and paid for with the rent tool that is in every home, the buyer's
// script run in it over SSH, and the harness's answer read back. Nothing from the measured home is trusted:
// its host and port are checked before they reach a command line, and its output is only ever parsed.
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT_SECONDS, SETTLE_SECONDS, harnessScript, parseReport, type FitReport } from './harness.js';
import type { FitJob } from './jobs.js';

export interface ExecResult {
  /** The exit code; null when the process was killed (a timeout included). */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunDeps {
  exec: (cmd: string, args: string[], opts: { input?: string; timeoutMs: number }) => Promise<ExecResult>;
  /** A folder of the service's own (mode 700): each job's SSH key lives under it for the length of the run. */
  workDir: string;
  /** The rent tool: `charter-x402` in a home. */
  x402: string;
  /** How SSH reaches the measured home when this box has no direct way out: an ssh ProxyCommand. */
  proxyCommand?: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (m: string) => void;
}

export type RunResult = { kind: 'done'; report: FitReport; secondsToSsh: number } | { kind: 'no_home'; reason: string };

/** How long the door has to hand out the home's SSH address, and the gap between reads. */
export const ACCESS_WAIT_MS = 5 * 60_000;
export const ACCESS_POLL_MS = 20_000;
/** How long sshd in a new home has to take a login. */
export const SSH_WAIT_MS = 2 * 60_000;
export const SSH_POLL_MS = 10_000;

const LEASE_ID = /^[0-9a-f]{32}$/;
const ONION = /^[a-z2-7]{56}\.anyone$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * Whether a shape-checked dotted quad is a public IPv4 address: the ranges that are never a rented home on
 * the public internet — this network, private, CGNAT, loopback, link-local, documentation, benchmarking,
 * multicast and reserved. Matches the sshLine checks in src/cli.ts, web/keys.ts and mcp/src/core.ts.
 */
function isPublicIPv4(host: string): boolean {
  const o = host.split('.').map(Number);
  const a = o[0]!;
  const b = o[1]!;
  const c = o[2]!;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && b >= 18 && b <= 19) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

/**
 * Whether a shape-checked hostname can be a public DNS name: dotted, not localhost/.localhost/.local/
 * .internal/home.arpa/.home.arpa, and not all-numeric-or-hex (abbreviated, octal or hex IP forms such as
 * 127.1, 0177.0.0.1 or 0x7f.0.0.1).
 */
function isPublicHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === 'home.arpa' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa')
  ) return false;
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  if (labels.every((l) => /^\d+$/.test(l) || /^0x[0-9a-f]+$/.test(l))) return false;
  return true;
}

/**
 * The home's SSH host and port when it is a public IPv4, a public dotted hostname, or a v3 `.anyone`
 * onion on port 22. Everything else — loopback, private/LAN, metadata, local names and malformed hosts —
 * is refused so a hostile host cannot aim `ssh` (or the SOCKS proxy) at local or internal addresses.
 */
export function sshAccess(v: unknown): { host: string; port: number } | undefined {
  const ssh = (v as { ssh?: { host?: unknown; port?: unknown } } | null)?.ssh;
  if (!ssh || typeof ssh.host !== 'string') return undefined;
  const { host, port } = ssh;
  if (ONION.test(host)) return port === 22 ? { host, port } : undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  if (host.toLowerCase().endsWith('.anyone')) return undefined;
  const plain = IPV4.test(host) ? isPublicIPv4(host) : HOSTNAME.test(host) && isPublicHostname(host);
  return plain ? { host, port } : undefined;
}

/** The ssh command line: this key only, no agent, no forwarding, no host-key memory (the home is new and thrown away). */
export function sshArgs(a: { host: string; port: number; user: 'tenant' | 'root'; keyFile: string; proxyCommand?: string }, command: string): string[] {
  return [
    '-p', String(a.port),
    '-i', a.keyFile,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=30',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'LogLevel=ERROR',
    ...(a.proxyCommand ? ['-o', `ProxyCommand=${a.proxyCommand}`] : []),
    '-F', '/dev/null',
    `${a.user}@${a.host}`,
    command,
  ];
}

function lastJson(text: string): Record<string, unknown> | undefined {
  const lines = text.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v: unknown = JSON.parse(lines[i]!);
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // Not the JSON line.
    }
  }
  return undefined;
}

function cut(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(-200);
}

export async function runJob(job: FitJob, d: RunDeps): Promise<RunResult> {
  if (job.script === undefined) return { kind: 'no_home', reason: 'the script is gone' };
  const dir = join(d.workDir, job.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, 'key');
  try {
    rmSync(keyFile, { force: true });
    rmSync(`${keyFile}.pub`, { force: true });
    const gen = await d.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'charter-fit', '-f', keyFile], { timeoutMs: 30_000 });
    if (gen.code !== 0) return { kind: 'no_home', reason: `could not make an SSH key: ${cut(gen.stderr)}` };

    // The clock for "seconds to an SSH login" starts before the home is asked for, so it counts the payment too.
    const askedAt = d.now();
    const open = await d.exec(d.x402, ['open', '--keys', `${keyFile}.pub`], { timeoutMs: 180_000 });
    const leaseId = lastJson(open.stdout)?.leaseId;
    if (open.code !== 0 || typeof leaseId !== 'string' || !LEASE_ID.test(leaseId)) {
      return { kind: 'no_home', reason: `the home could not be opened: ${cut(open.stderr) || 'no answer'}` };
    }
    const openedAt = d.now();
    d.log(`job ${job.id}: home open, lease ${leaseId}`);

    let access: { host: string; port: number } | undefined;
    while (!access && d.now() - openedAt < ACCESS_WAIT_MS) {
      const st = await d.exec(d.x402, ['status', '--lease', leaseId], { timeoutMs: 60_000 });
      const body = st.code === 0 ? lastJsonBlock(st.stdout) : undefined;
      access = sshAccess(body?.access);
      if (!access) await d.sleep(ACCESS_POLL_MS);
    }
    if (!access) return { kind: 'no_home', reason: 'the home was paid for but never got an SSH address' };

    const target = { ...access, user: job.as, keyFile, ...(d.proxyCommand ? { proxyCommand: d.proxyCommand } : {}) };
    const sshFrom = d.now();
    let up = false;
    while (!up && d.now() - sshFrom < SSH_WAIT_MS) {
      up = (await d.exec('ssh', sshArgs(target, 'true'), { timeoutMs: 60_000 })).code === 0;
      if (!up) await d.sleep(SSH_POLL_MS);
    }
    if (!up) return { kind: 'no_home', reason: job.as === 'root' ? 'the home never took an SSH login as root (its host may not offer root)' : 'the home never took an SSH login' };
    const secondsToSsh = Math.round((d.now() - askedAt) / 1000);

    const put = await d.exec('ssh', sshArgs(target, 'umask 077 && cat > "$HOME/fit-script"'), { input: job.script, timeoutMs: 120_000 });
    if (put.code !== 0) return { kind: 'no_home', reason: 'the script could not be copied into the home' };

    d.log(`job ${job.id}: running the script (login after ${secondsToSsh} s)`);
    const ran = await d.exec('ssh', sshArgs(target, 'sh -s'), { input: harnessScript(), timeoutMs: (SCRIPT_SECONDS + SETTLE_SECONDS + 120) * 1000 });
    return { kind: 'done', report: parseReport(ran.stdout), secondsToSsh };
  } finally {
    // The key opens nothing once the home's paid hour is over; it goes now all the same.
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `charter-x402 status` prints one pretty-printed JSON object. */
function lastJsonBlock(text: string): Record<string, unknown> | undefined {
  const at = text.indexOf('{');
  if (at < 0) return undefined;
  try {
    const v: unknown = JSON.parse(text.slice(at));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return lastJson(text);
  }
}
