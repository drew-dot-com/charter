/**
 * The example against a fake door, with the real charter-mcp between: no network (the door and the Base RPC
 * are one local server), no payment (the door never asks for one, and no request carries one), and a
 * throwaway wallet key made here.
 *
 *   cd integrations/vercel-ai-sdk && npm install && npm test
 *
 * `CHARTER_MCP` names the charter-mcp entry file to run; by default the repository's own built `mcp/dist`
 * is used, or `mcp/src` under tsx (`npm ci && npm run build` in `mcp/` for the former).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { homeOffer, paid, startFakeDoor, throwawaySshKey, type FakeDoorOptions } from './fake-door.js';
import { rentHome, readPublicKeyFile, type Report } from '../rent-home.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');

/** The repository's charter-mcp: built, or from source under tsx. */
export function localCharterMcp(): { command: string; args: string[] } {
  const candidates = [process.env.CHARTER_MCP?.trim(), join(repo, 'mcp/dist/main.js'), join(repo, 'mcp/src/main.ts')].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('no charter-mcp to run: build it first (`npm ci && npm run build` in mcp/), or set CHARTER_MCP to its entry file');
  return found.endsWith('.ts') ? { command: process.execPath, args: ['--import', 'tsx', found] } : { command: process.execPath, args: [found] };
}

/** A run's settings: the fake door for the door and the RPC, a throwaway key and spend book, fast polling. */
function settingsFor(dir: string, door: { url: string; rpc: string }, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CHARTER_DOOR_URL: door.url,
    CHARTER_BASE_RPC: door.rpc,
    CHARTER_MCP_KEY_FILE: join(dir, 'mcp.key'),
    CHARTER_MCP_SPEND_FILE: join(dir, 'mcp-spend.json'),
    CHARTER_MAX_USDC_PER_HOUR: '0.02',
    CHARTER_MAX_USDC_PER_DAY: '0.5',
    CHARTER_POLL_MS: '20',
    CHARTER_MAX_POLLS: '5',
    ...extra,
  };
}

const temp = (): string => mkdtempSync(join(tmpdir(), 'charter-vercel-ai-sdk-'));
const key = (dir: string): string => {
  const file = join(dir, 'mcp.key');
  writeFileSync(file, `0x${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  return file;
};
const logOf = (): { lines: string[]; log: (line: string) => void } => {
  const lines: string[] = [];
  return { lines, log: (line) => void lines.push(line) };
};
const paths = (door: { seen: { method: string; path: string }[] }): string[] => door.seen.map((s) => `${s.method} ${s.path}`);

async function run(o: FakeDoorOptions, env: Record<string, string> = {}, sshKeys = [throwawaySshKey().line]): Promise<{ report: Report; door: Awaited<ReturnType<typeof startFakeDoor>>; dir: string; logs: string[] }> {
  const door = await startFakeDoor(o);
  const dir = temp();
  key(dir);
  const { lines, log } = logOf();
  try {
    const report = await rentHome(sshKeys, { env: settingsFor(dir, door, env), log, command: localCharterMcp() });
    return { report, door, dir, logs: lines };
  } finally {
    await door.close();
  }
}

test('rents a home, reads its SSH address, then extends one hour, through charter-mcp against the fake door', { timeout: 60_000 }, async () => {
  const tx = `0x${'ab'.repeat(32)}`;
  const ssh = throwawaySshKey();
  const { report, door, dir, logs } = await run({ tx }, {}, [ssh.line]);

  assert.equal(report.outcome, 'extended', report.reason);
  assert.deepEqual(report.calls, ['charter_offers', 'charter_rent_home', 'charter_lease', 'charter_lease', 'charter_extend']);
  assert.equal(report.leaseId, door.leaseId);
  assert.equal(report.ssh, 'ssh -p 22042 tenant@203.0.113.7');
  assert.equal(report.state, 'running');
  assert.equal(report.open?.paidUsdc, '0.012');
  assert.equal(report.open?.tx, tx);
  assert.deepEqual({ hours: report.extend?.hoursPaid, usdc: report.extend?.paidUsdc, txs: report.extend?.txs }, { hours: 1, usdc: '0.012', txs: [tx] });
  assert.match(report.model, /^charter-scripted\//);
  assert.match(report.charterMcp, /^\d+\.\d+\.\d+$/);
  assert.equal(
    report.text,
    `Rented lease ${door.leaseId}: ssh -p 22042 tenant@203.0.113.7. Open: 0.012 USDC through ${report.open?.paidThrough} (tx ${tx}). ` +
      `Extended 1 hour(s): 0.012 USDC through ${report.extend?.paidThrough} (${tx}).`,
  );

  // The door saw the run in order: the agent's offers read; then, inside charter-mcp, the price it reads itself
  // before it signs and the payee it reads before a paid call; the rent with the key and the offer it picked; the
  // agent's two reads of the lease (the address comes on the second); the read charter-mcp makes before it pays;
  // one tick for the second interval. Nothing else.
  const id = door.leaseId;
  assert.deepEqual(paths(door), ['GET /v1/offers', 'GET /v1/offers', 'GET /v1/door', 'POST /v1/rent', `GET /v1/leases/${id}`, `GET /v1/leases/${id}`, `GET /v1/leases/${id}`, `POST /v1/leases/${id}/ticks`]);
  const rent = door.seen.find((s) => s.path === '/v1/rent')!;
  assert.deepEqual(JSON.parse(rent.body), { home: { sshKeys: [ssh.line] }, offerId: `${'f'.repeat(64)}:fake-1` });
  assert.equal(rent.headers['user-agent'], `charter-mcp/${report.charterMcp}`);
  assert.deepEqual(JSON.parse(door.seen.at(-1)!.body), { index: 1 });

  // No payment: the door never asked for one, no request carried a signed one, and charter-mcp never reported
  // signing one (its day count still reserves a 200 answer it cannot prove unpaid: the count errs toward spent).
  assert.equal(door.seen.some(paid), false);
  assert.ok(!logs.some((l) => /payment was signed|-> 402/.test(l)), logs.join('\n'));
  for (const s of door.seen) assert.equal(s.headers.host, new URL(door.url).host);
});

test('a refused charter_offers stops the run before any paid call', { timeout: 60_000 }, async () => {
  for (const offers of [
    { status: 503, body: { error: 'unavailable' } },
    { status: 200, body: [homeOffer(0)] },
    { status: 200, body: [{ ...homeOffer(1), tickPrice: '50000' }] },
  ]) {
    const { report, door } = await run({ offers });
    assert.equal(report.outcome, 'stopped', JSON.stringify(offers));
    assert.match(report.reason ?? '', /Stopped before any paid call/);
    assert.deepEqual(report.calls, ['charter_offers'], JSON.stringify(offers));
    // Only the agent's free read happened: charter-mcp was not asked to pay, so it read no price and no payee,
    // and no rent or tick arrived.
    assert.deepEqual(paths(door), ['GET /v1/offers'], JSON.stringify(offers));
    assert.equal(report.leaseId, undefined);
  }
});

test('a refused rent stops the run: no lease read, no extend', { timeout: 60_000 }, async () => {
  const { report, door } = await run({ rent: { status: 409, body: { error: 'busy' } } });
  assert.equal(report.outcome, 'stopped');
  assert.match(report.reason ?? '', /the rent was refused/);
  assert.deepEqual(report.calls, ['charter_offers', 'charter_rent_home']);
  assert.deepEqual(paths(door), ['GET /v1/offers', 'GET /v1/offers', 'GET /v1/door', 'POST /v1/rent']);
});

test('stops after the last read of a lease whose SSH address is not published, and pays nothing more', { timeout: 60_000 }, async () => {
  const { report, door } = await run({ sshOnRead: Number.POSITIVE_INFINITY }, { CHARTER_MAX_POLLS: '3' });
  assert.equal(report.outcome, 'stopped');
  assert.match(report.reason ?? '', /SSH address of lease .* was not published in 3 reads/);
  assert.deepEqual(report.calls, ['charter_offers', 'charter_rent_home', 'charter_lease', 'charter_lease', 'charter_lease']);
  assert.equal(paths(door).filter((p) => p.endsWith('/ticks')).length, 0);
  assert.equal(report.leaseId, door.leaseId);
  assert.equal(report.ssh, undefined);
});

test('a closed lease is never extended', { timeout: 60_000 }, async () => {
  const { report, door } = await run({ state: 'closed' });
  assert.equal(report.outcome, 'stopped');
  assert.match(report.reason ?? '', /is over \(closed\)/);
  assert.deepEqual(report.calls, ['charter_offers', 'charter_rent_home', 'charter_lease']);
  assert.equal(paths(door).some((p) => p.endsWith('/ticks')), false);
});

test('the key file: public key lines only; a private key, a missing file and a file with no key are refused', () => {
  const dir = temp();
  const ssh = throwawaySshKey();
  const pub = join(dir, 'keys.pub');
  const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherKey another@host';
  writeFileSync(pub, `# a comment\n${ssh.line}\r\n\n${other}\n`);
  assert.deepEqual(readPublicKeyFile(pub), [ssh.line, other]);

  const secret = join(dir, 'id_ed25519');
  writeFileSync(secret, ssh.privatePem);
  assert.throws(() => readPublicKeyFile(secret), /holds a private key/);
  assert.throws(() => readPublicKeyFile(join(dir, 'missing.pub')), /no key file/);
  const empty = join(dir, 'empty.pub');
  writeFileSync(empty, 'not a key\n');
  assert.throws(() => readPublicKeyFile(empty), /no SSH public key line/);
});

test('the command exits 0 with the report as JSON once the home is extended, and 1 when offers are refused', { timeout: 90_000 }, async () => {
  const exec = promisify(execFile);
  const door = await startFakeDoor({ tx: `0x${'cd'.repeat(32)}` });
  const dir = temp();
  const ssh = throwawaySshKey();
  const keys = join(dir, 'keys.pub');
  writeFileSync(keys, `${ssh.line}\n`);
  const base = { ...process.env, ...settingsFor(dir, door) };
  try {
    const ok = await exec(process.execPath, ['--import', 'tsx', join(here, '../rent-home.ts'), keys, '--json'], { env: base, cwd: here });
    const report = JSON.parse(ok.stdout) as Report;
    assert.equal(report.outcome, 'extended');
    assert.equal(report.ssh, 'ssh -p 22042 tenant@203.0.113.7');
    assert.deepEqual(report.extend?.txs, [`0x${'cd'.repeat(32)}`]);
    assert.match(ok.stderr, new RegExp(`charter-mcp: paid call /v1/rent -> 200 tx 0x${'cd'.repeat(32)}`));
    assert.match(ok.stderr, new RegExp(`charter-mcp: paid call /v1/leases/${door.leaseId}/ticks -> 200 tx 0x${'cd'.repeat(32)}`));
  } finally {
    await door.close();
  }
  const refused = await startFakeDoor({ offers: { status: 500, body: { error: 'down' } } });
  try {
    await assert.rejects(exec(process.execPath, ['--import', 'tsx', join(here, '../rent-home.ts'), keys, '--json'], { env: { ...base, CHARTER_DOOR_URL: refused.url }, cwd: here }), (e: { code: number; stdout: string }) => {
      assert.equal(e.code, 1);
      const report = JSON.parse(e.stdout) as Report;
      assert.equal(report.outcome, 'stopped');
      assert.deepEqual(report.calls, ['charter_offers']);
      return true;
    });
    assert.deepEqual(paths(refused), ['GET /v1/offers']);
  } finally {
    await refused.close();
  }
});
