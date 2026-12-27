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

/** The most one tick may cost before `charter-x402 open` refuses to sign: its DEFAULT_MAX_TICK. */
export const DEFAULT_MAX_TICK_MICRO = 20_000n;

interface PublicHomeOffer {
  free: number;
  tickPrice: bigint;
  tested: boolean;
  isNew: boolean;
  successRate: number;
}

/**
 * True when a run sold now can actually open its home, and never takes the last one.
 *
 * The run opens with no offer named, so the door picks for it: among listed `charter-home`
 * offers not waiting for funding, a tested home first, then a host with a record, then the
 * lower price (rankOffers with `home: true`), dropping hosts under the success floor while
 * one at or above it fits. There is no fallthrough: when that pick is full the open is
 * refused, and when its tick is over the rent tool's cap the tool will not sign for it.
 * So the gate mirrors the pick and needs it to have a free home at a signable price, on
 * top of some offer having two or more free homes. Checking only the last part sold runs
 * whose pick was full or over the cap while a dearer or later offer had room: the buyer
 * paid, the open failed, and every free retry hit the same gate.
 */
export async function homeFree(door: string, fetcher: typeof fetch = fetch, maxTickMicro: bigint = DEFAULT_MAX_TICK_MICRO): Promise<boolean> {
  try {
    const res = await fetcher(`${door}/v1/offers`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return false;
    const offers: unknown = await res.json();
    if (!Array.isArray(offers)) return false;
    const candidates: PublicHomeOffer[] = [];
    for (const o of offers) {
      const offer = o as {
        images?: unknown;
        tickPrice?: unknown;
        home?: { free?: unknown; tested?: unknown };
        record?: { new?: unknown; successRate?: unknown; funding?: unknown };
      } | null;
      if (!Array.isArray(offer?.images) || !offer.images.includes('charter-home')) continue;
      if (offer.record?.funding === 'waiting') continue;
      const free = offer.home?.free;
      if (typeof free !== 'number') continue;
      candidates.push({
        free,
        tickPrice: typeof offer.tickPrice === 'string' && /^\d+$/.test(offer.tickPrice) ? BigInt(offer.tickPrice) : maxTickMicro + 1n,
        tested: offer.home?.tested === true,
        isNew: offer.record?.new === true,
        successRate: typeof offer.record?.successRate === 'number' ? offer.record.successRate : 0,
      });
    }
    if (!candidates.some((c) => c.free >= 2)) return false;
    const floorMet = candidates.some((c) => c.successRate >= 0.8);
    const kept = floorMet ? candidates.filter((c) => c.successRate >= 0.8) : candidates;
    const pick = [...kept].sort(
      (x, y) =>
        Number(y.tested) - Number(x.tested) ||
        Number(x.isNew) - Number(y.isNew) ||
        (x.tickPrice < y.tickPrice ? -1 : x.tickPrice > y.tickPrice ? 1 : 0),
    )[0];
    return pick !== undefined && pick.free >= 1 && pick.tickPrice <= maxTickMicro;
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
    store, payments, run,
    // The rent tool signs no tick over CHARTER_X402_MAX_TICK; the gate must not sell past it.
    homeFree: () => homeFree(door, fetch, /^\d+$/.test(env.CHARTER_X402_MAX_TICK?.trim() ?? '') ? BigInt(env.CHARTER_X402_MAX_TICK!.trim()) : DEFAULT_MAX_TICK_MICRO),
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
