#!/usr/bin/env node
// charter-fit: the resident's port 8080. `charter-fit.mjs` serves; `charter-fit.mjs socks <host> <port>` is the
// ssh ProxyCommand the service itself uses to reach a measured home.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { FitStore, type FitJob } from './jobs.js';
import { x402Payments } from './pay.js';
import { runJob, type ExecResult } from './run.js';
import { fitHandler } from './server.js';
import { parseSocks, socksPipe } from './socks.js';

/** The most of a child's output kept: the harness prints a short report and a 4 KiB tail. */
const MAX_OUTPUT_BYTES = 64 * 1024;

export function exec(cmd: string, args: string[], opts: { input?: string; timeoutMs: number }): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const keep = (have: string, d: Buffer): string => (have.length >= MAX_OUTPUT_BYTES ? have : have + d.toString('utf8').slice(0, MAX_OUTPUT_BYTES - have.length));
    child.stdout.on('data', (d: Buffer) => (stdout = keep(stdout, d)));
    child.stderr.on('data', (d: Buffer) => (stderr = keep(stderr, d)));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

/** Dollars in x402 price syntax to micro-USDC: "$0.05" is 50000. */
export function priceMicro(price: string): number {
  const m = /^\$(\d{1,6})(?:\.(\d{1,6}))?$/.exec(price);
  if (!m) throw new Error('FIT_PRICE must look like $0.05');
  const micro = Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
  if (micro < 1) throw new Error('FIT_PRICE must be above zero');
  return micro;
}

/** The most of an offers answer read: a list of homes, never megabytes. */
const MAX_OFFERS_BYTES = 1024 * 1024;

/** `res`'s text up to `cap` bytes, read a chunk at a time instead of buffered whole; `over` past the cap, reader cancelled. */
async function answerText(res: Response, cap: number): Promise<{ text: string; over: boolean }> {
  const declared = Number(res.headers.get('content-length'));
  const encoding = res.headers.get('content-encoding');
  if ((!encoding || encoding === 'identity') && Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    return { text: '', over: true };
  }
  if (!res.body) return { text: '', over: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > cap) {
      const keep = value.subarray(0, cap - size);
      if (keep.length) chunks.push(keep);
      await reader.cancel().catch(() => undefined);
      return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: true };
    }
    size += value.length;
    chunks.push(value);
  }
  // TextDecoder strips a leading BOM, as res.json() did; Buffer.toString keeps it.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: false };
}

/** True when some home offer has two or more free homes, so a run never takes the last one. */
export async function homeFree(door: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetcher(`${door}/v1/offers`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return false;
    }
    const answer = await answerText(res, MAX_OFFERS_BYTES);
    if (answer.over) return false;
    const offers: unknown = JSON.parse(answer.text);
    if (!Array.isArray(offers)) return false;
    return offers.some((o) => {
      const home = (o as { home?: { free?: unknown } } | null)?.home;
      return typeof home?.free === 'number' && home.free >= 2;
    });
  } catch {
    return false;
  }
}

async function serve(env: NodeJS.ProcessEnv): Promise<void> {
  const log = (m: string): void => console.log(`${new Date().toISOString()} ${m}`);
  const charter = join(homedir(), '.charter');
  const dir = env.FIT_DIR?.trim() || join(charter, 'fit');
  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const key = readFileSync(env.CHARTER_X402_KEY_FILE?.trim() || join(charter, 'x402.key'), 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('the key file must hold one private key');
  const payTo = privateKeyToAccount(key as `0x${string}`).address;
  const price = env.FIT_PRICE?.trim() || '$0.05';
  const door = (env.CHARTER_DOOR_URL?.trim() || 'https://charterhome.dev').replace(/\/$/, '');
  const self = realpathSync(fileURLToPath(import.meta.url));
  const proxyCommand = parseSocks(env.ALL_PROXY) ? `${process.execPath} ${self} socks %h %p` : undefined;

  const store = new FitStore(join(dir, 'state.json'));
  const left = store.recover(Date.now());
  if (left) log(`${left} run(s) were cut off by a restart: each can be retried free`);
  const payments = await x402Payments({ payTo, price, ...(env.FIT_FACILITATOR?.trim() ? { facilitatorUrl: env.FIT_FACILITATOR.trim() } : {}) });

  const run = (job: FitJob): void => {
    runJob(job, { exec, workDir, x402: env.FIT_X402_BIN?.trim() || 'charter-x402', ...(proxyCommand ? { proxyCommand } : {}), now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log })
      .then((r) => {
        if (r.kind === 'done') {
          store.done(job.id, r, Date.now());
          log(`job ${job.id}: done, ${r.report.verdict}`);
        } else {
          store.noHome(job.id, r.reason, Date.now());
          log(`job ${job.id}: no home (${r.reason})`);
        }
      })
      .catch((e: unknown) => {
        store.noHome(job.id, 'the run failed before a home was measured', Date.now());
        log(`job ${job.id}: failed (${e instanceof Error ? e.message : String(e)})`);
      });
  };

  const handler = fitHandler({
    store, payments, run, homeFree: () => homeFree(door),
    cardFile: env.FIT_CARD_FILE?.trim() || join(charter, 'resident', 'card.json'),
    aboutFile: env.FIT_ABOUT_FILE?.trim() || join(charter, 'resident', 'config', 'resident-facts.md'),
    priceMicro: priceMicro(price), now: Date.now, log,
  });
  const port = Number(env.PORT ?? 8080);
  createServer((req, res) => void handler(req, res)).listen(port, '0.0.0.0', () => log(`charter-fit on :${port}, ${price} a run, paid to ${payTo}`));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, host, port] = process.argv.slice(2);
  if (cmd === 'socks') {
    const proxy = parseSocks(process.env.ALL_PROXY);
    const p = Number(port);
    if (!proxy || !host || !Number.isInteger(p) || p < 1 || p > 65535) {
      process.stderr.write('usage: charter-fit socks <host> <port>, with ALL_PROXY=socks5h://host:port\n');
      process.exit(2);
    }
    socksPipe(proxy, host, p).then((code) => process.exit(code));
  } else {
    serve(process.env).catch((e: unknown) => {
      console.error(`charter-fit: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
  }
}
