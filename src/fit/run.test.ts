import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FitJob } from './jobs.js';
import { runJob, sshAccess, sshArgs, type ExecResult, type RunDeps } from './run.js';

const LEASE = 'a'.repeat(32);
const OK: ExecResult = { code: 0, stdout: '', stderr: '' };
const REPORT = 'FITREPORT base=180 peak=400 after=200 disk0=500 disk1=600 code=0 secs=30\nFITOUTPUT\nok\n';

function job(over: Partial<FitJob> = {}): FitJob {
  return { id: 'j1', status: 'running', as: 'tenant', createdAt: 0, script: 'echo hi', retries: 0, ...over };
}

function deps(answer: (cmd: string, args: string[], input?: string) => ExecResult | undefined): { d: RunDeps; calls: { cmd: string; args: string[]; input?: string }[] } {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  let t = 0;
  const d: RunDeps = {
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, ...(opts.input !== undefined ? { input: opts.input } : {}) });
      return answer(cmd, args, opts.input) ?? OK;
    },
    workDir: mkdtempSync(join(tmpdir(), 'fit-run-')),
    x402: 'charter-x402',
    proxyCommand: 'node /x/charter-fit.mjs socks %h %p',
    now: () => t,
    sleep: async (ms) => void (t += ms),
    log: () => {},
  };
  return { d, calls };
}

const happy = (cmd: string, args: string[]): ExecResult | undefined => {
  if (cmd === 'charter-x402' && args[0] === 'open') return { code: 0, stdout: `2026 home open\n{"leaseId":"${LEASE}","paidThrough":1}\n`, stderr: '' };
  if (cmd === 'charter-x402' && args[0] === 'status') return { code: 0, stdout: JSON.stringify({ state: 'running', access: { ssh: { host: '37.27.86.235', port: 22007, user: 'tenant' } } }, null, 2), stderr: '' };
  if (cmd === 'ssh' && args.at(-1) === 'sh -s') return { code: 0, stdout: REPORT, stderr: '' };
  return undefined;
};

test('a run opens a home with a fresh key, copies the script in, runs the harness and reads the report', async () => {
  const { d, calls } = deps(happy);
  const r = await runJob(job(), d);
  assert.equal(r.kind, 'done');
  assert.equal(r.kind === 'done' && r.report.verdict, 'fits');
  assert.deepEqual(calls.map((c) => `${c.cmd} ${c.cmd === 'ssh' ? c.args.at(-1) : c.args[0]}`), [
    'ssh-keygen -q', 'charter-x402 open', 'charter-x402 status', 'ssh true', 'ssh umask 077 && cat > "$HOME/fit-script"', 'ssh sh -s',
  ]);
  const put = calls[4]!;
  assert.equal(put.input, 'echo hi');
  assert.ok(put.args.includes('tenant@37.27.86.235'));
  assert.ok(put.args.includes('ProxyCommand=node /x/charter-fit.mjs socks %h %p'));
  // The key is gone once the run is over.
  assert.equal(existsSync(join(d.workDir, 'j1')), false);
});

test('a root job logs in as root', async () => {
  const { d, calls } = deps(happy);
  await runJob(job({ as: 'root' }), d);
  assert.ok(calls.at(-1)!.args.includes('root@37.27.86.235'));
});

test('a refused open is no_home, with no SSH tried', async () => {
  const { d, calls } = deps((cmd, args) => (cmd === 'charter-x402' && args[0] === 'open' ? { code: 1, stdout: '', stderr: 'open refused 503: {"error":"busy"}' } : undefined));
  const r = await runJob(job(), d);
  assert.equal(r.kind, 'no_home');
  assert.ok(r.kind === 'no_home' && r.reason.includes('busy'));
  assert.equal(calls.some((c) => c.cmd === 'ssh'), false);
});

test('a home that never gets an address, or never takes a login, is no_home', async () => {
  const a = deps((cmd, args) => (cmd === 'charter-x402' && args[0] === 'status' ? { code: 0, stdout: '{"state":"running","access":null}', stderr: '' } : happy(cmd, args)));
  assert.equal((await runJob(job(), a.d)).kind, 'no_home');
  const b = deps((cmd, args) => (cmd === 'ssh' ? { code: 255, stdout: '', stderr: 'refused' } : happy(cmd, args)));
  assert.equal((await runJob(job(), b.d)).kind, 'no_home');
});

test('a home that drops during the run is done with the verdict box_lost: the buyer got a measurement attempt', async () => {
  const { d } = deps((cmd, args) => (cmd === 'ssh' && args.at(-1) === 'sh -s' ? { code: null, stdout: '', stderr: '' } : happy(cmd, args)));
  const r = await runJob(job(), d);
  assert.equal(r.kind === 'done' && r.report.verdict, 'box_lost');
});

test('sshAccess accepts public IPv4, public hostnames and v3 .anyone on port 22, and refuses non-public or malformed hosts', () => {
  const onion = `${'a'.repeat(56)}.anyone`;
  assert.deepEqual(sshAccess({ ssh: { host: '37.27.86.235', port: 22007 } }), { host: '37.27.86.235', port: 22007 });
  assert.deepEqual(sshAccess({ ssh: { host: 'h.example', port: 22001 } }), { host: 'h.example', port: 22001 });
  assert.deepEqual(sshAccess({ ssh: { host: onion, port: 22 } }), { host: onion, port: 22 });
  for (const bad of [
    null,
    {},
    { ssh: { host: '-oProxyCommand=x', port: 22 } },
    { ssh: { host: 'a b', port: 22 } },
    { ssh: { host: 'h.example', port: '22' } },
    { ssh: { host: 'h.example', port: 0 } },
    { ssh: { host: 'h.example', port: 65536 } },
    { ssh: { host: 'h;rm', port: 22 } },
    // Loopback, private, CGNAT, link-local/metadata, documentation, benchmarking, multicast, reserved IPv4.
    { ssh: { host: '127.0.0.1', port: 22 } },
    { ssh: { host: '10.0.0.1', port: 22 } },
    { ssh: { host: '172.19.0.1', port: 22 } },
    { ssh: { host: '192.168.1.1', port: 22 } },
    { ssh: { host: '100.64.0.1', port: 22 } },
    { ssh: { host: '169.254.169.254', port: 22 } },
    { ssh: { host: '0.0.0.0', port: 22 } },
    { ssh: { host: '192.0.2.1', port: 22 } },
    { ssh: { host: '198.18.0.1', port: 22 } },
    { ssh: { host: '198.51.100.1', port: 22 } },
    { ssh: { host: '203.0.113.1', port: 22 } },
    { ssh: { host: '224.0.0.1', port: 22 } },
    // Non-public, single-label, abbreviated/hex/octal IP, or malformed hostnames.
    { ssh: { host: 'localhost', port: 22 } },
    { ssh: { host: 'sub.localhost', port: 22 } },
    { ssh: { host: 'box.local', port: 22 } },
    { ssh: { host: 'metadata.google.internal', port: 22 } },
    { ssh: { host: 'METADATA.GOOGLE.INTERNAL', port: 22 } },
    { ssh: { host: 'home.arpa', port: 22 } },
    { ssh: { host: 'router.home.arpa', port: 22 } },
    { ssh: { host: 'internal', port: 22 } },
    { ssh: { host: '127.1', port: 22 } },
    { ssh: { host: '0x7f.0.0.1', port: 22 } },
    { ssh: { host: '0177.0.0.1', port: 22 } },
    { ssh: { host: 'a..b.example', port: 22 } },
    // Malformed .anyone name, or a valid onion on a port other than 22.
    { ssh: { host: 'short.anyone', port: 22 } },
    { ssh: { host: `${'A'.repeat(56)}.anyone`, port: 22 } },
    { ssh: { host: onion, port: 22001 } },
  ]) {
    assert.equal(sshAccess(bad), undefined, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('runJob never invokes ssh when status returns a non-public host', async () => {
  const { d, calls } = deps((cmd, args) => {
    if (cmd === 'charter-x402' && args[0] === 'status') {
      return { code: 0, stdout: JSON.stringify({ state: 'running', access: { ssh: { host: '127.0.0.1', port: 22, user: 'tenant' } } }), stderr: '' };
    }
    return happy(cmd, args);
  });
  const r = await runJob(job(), d);
  assert.equal(r.kind, 'no_home');
  assert.equal(calls.some((c) => c.cmd === 'ssh'), false);
});

test('ssh never uses an agent, a config file or forwarding', () => {
  const args = sshArgs({ host: 'h', port: 22001, user: 'tenant', keyFile: '/k' }, 'true');
  for (const o of ['IdentitiesOnly=yes', 'IdentityAgent=none', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'BatchMode=yes']) assert.ok(args.includes(o));
  assert.equal(args[args.indexOf('-F') + 1], '/dev/null');
  assert.equal(args.some((x) => x.startsWith('ProxyCommand=')), false);
});
