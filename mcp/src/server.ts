/**
 * The Charter MCP server, over stdio: the tools an agent needs to rent a machine and pay for it itself.
 *
 * An MCP client cannot sign an x402 payment, so this process runs beside it, holds one Base key in a
 * file (USDC only; no ETH, the facilitator submits each transfer) and pays Charter's door once per paid
 * tool call. The rules that bound the money are in core.ts.
 *
 * stdout belongs to the MCP transport; every log line here goes to stderr.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import { createPublicClient, erc20Abi, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { z } from 'zod';
import {
  BASE,
  BASE_USDC,
  CapError,
  DEFAULT_DOOR,
  PayError,
  extend,
  grantStatus,
  allowanceLink,
  allowanceStatus,
  allowanceStop,
  isSshKeyLine,
  lease,
  microToUsdc,
  onlyDoorExact,
  output,
  pitch,
  receipt,
  referralStatus,
  rent,
  runJob,
  sleepHome,
  usdcToMicro,
  wakeHome,
  type Answer,
  type Deps,
  type AllowanceRequest,
  type Pitch,
  type SleepAsk,
  type SpendBook,
} from './core.js';
import { crateProblem, MAX_RATTLE_BYTES, MAX_RATTLE_FILES } from './rattle-crate.js';
import { readCrate } from './rattle-dir.js';

/** The version in the package's own package.json, one folder above this file in src/ and in dist/, so a release cannot leave it behind. */
export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface Options {
  door: string;
  keyFile: string;
  spendFile: string;
  /** Micro-USDC. */
  maxHour: bigint;
  maxDay: bigint;
  baseRpc?: string;
  /** false: never make a key; with no key file the paid tools stay off. */
  makeKey: boolean;
}

export function optionsFromEnv(env: NodeJS.ProcessEnv): Options {
  const dir = join(homedir(), '.charter');
  const v = (k: string): string | undefined => env[k]?.trim() || undefined;
  return {
    door: (v('CHARTER_DOOR_URL') ?? DEFAULT_DOOR).replace(/\/+$/, ''),
    keyFile: v('CHARTER_MCP_KEY_FILE') ?? join(dir, 'mcp.key'),
    spendFile: v('CHARTER_MCP_SPEND_FILE') ?? join(dir, 'mcp-spend.json'),
    maxHour: usdcToMicro(v('CHARTER_MAX_USDC_PER_HOUR') ?? '0.02'),
    maxDay: usdcToMicro(v('CHARTER_MAX_USDC_PER_DAY') ?? '0.50'),
    ...(v('CHARTER_BASE_RPC') ? { baseRpc: v('CHARTER_BASE_RPC')! } : {}),
    makeKey: v('CHARTER_MCP_NO_NEW_KEY') === undefined,
  };
}

const KEY = /^0x[0-9a-fA-F]{64}$/;
const GET_TIMEOUT_MS = 30_000;
/** A rent waits for the host to open the lease, which over an onion hop has taken 15 s and more. */
const PAY_TIMEOUT_MS = 90_000;

/** The key in the file; made first (mode 600, never overwriting) when the file is absent and `make` is set. */
export function loadKey(file: string, make: boolean): `0x${string}` | undefined {
  if (!existsSync(file)) {
    if (!make) return undefined;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Publish through a temp file plus a hard link, so the key path is either absent or holds the
    // whole key, never an empty file. A plain `wx` create leaves the path existing-but-empty while
    // the key bytes are still being written, so a second server starting at the same moment reads
    // an empty file and exits, and a crash in that window bricks every later start on the empty
    // file. Linking never overwrites, so the never-replace-a-key guarantee holds: the loser of a
    // concurrent first start gets EEXIST and reads the winner's complete key.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, `0x${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
      try {
        linkSync(tmp, file);
      } catch (e) {
        // Another server started at the same moment and made it first: use that one.
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // Already linked away, or never created: nothing to clean up.
      }
    }
  }
  const key = readFileSync(file, 'utf8').trim();
  if (key === '') {
    // Only reachable from an interrupted create by the old non-atomic publish: the file was left
    // empty and no key was ever stored. It is not deleted here, since an older server might still
    // be mid-write; the operator can remove it and start again.
    throw new Error(`${file} holds no key: an interrupted first run left it empty. Delete the file and start again to make a new key.`);
  }
  if (!KEY.test(key)) throw new Error(`${file} must hold one private key: 0x and 64 hex digits`);
  return key as `0x${string}`;
}

const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 10_000;

/** Runs `fn` holding `<file>.lock` (a directory, so making it is atomic), since two MCP clients may run two servers on one book. */
function locked<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        // A server killed while holding it must not block the book for good.
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock);
      } catch {
        // Gone already: try again.
      }
      if (Date.now() > until) throw new CapError(`the spend book ${file} is locked by another server; nothing was paid. Try again.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Removed as stale by another server: nothing to undo.
    }
  }
}

/**
 * The day's spend in one small JSON file, changed only under a lock and rewritten whole. A file that
 * exists but cannot be read is an error, never "nothing spent": a damaged book must not reopen the cap.
 */
export function fileSpendBook(file: string, maxDay: bigint): SpendBook {
  const read = (): Record<string, unknown> => {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      o = undefined;
    }
    if (!o || typeof o !== 'object' || Array.isArray(o) || Object.values(o).some((v) => typeof v !== 'string' || !/^\d{1,15}$/.test(v))) {
      throw new CapError(`the spend book ${file} is damaged, so today's spend is unknown and nothing is paid. Delete the file to start the day's count again.`);
    }
    return o as Record<string, unknown>;
  };
  const of = (o: Record<string, unknown>, d: string): bigint => (typeof o[d] === 'string' ? BigInt(o[d] as string) : 0n);
  const write = (d: string, total: bigint): void => {
    // Only today is kept: yesterday's total bounds nothing.
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ [d]: (total < 0n ? 0n : total).toString() }), { mode: 0o600 });
    renameSync(tmp, file);
  };
  return {
    maxDay,
    spent: (d) => of(read(), d),
    reserve: (d, micro) =>
      locked(file, () => {
        const next = of(read(), d) + micro;
        if (micro < 0n || next > maxDay) return false;
        write(d, next);
        return true;
      }),
    release: (d, micro) =>
      locked(file, () => {
        const o = read();
        // A reservation from a day that is no longer in the book (a pay that
        // straddled UTC midnight) must not rewrite the file: `write` keeps
        // only the given day, so releasing a stale day would erase the new
        // day's spend and reopen its cap.
        if (!(d in o)) return;
        write(d, of(o, d) - micro);
      }),
  };
}

/**
 * The most of a door answer this server reads. The largest answer it asks for is one output part
 * (48 KiB, base64 in JSON) or the offers list; 16 MiB is far past either, and a door (or a middlebox
 * in front of it) answering without end is stopped at the cap instead of buffered whole in memory.
 */
export const MAX_DOOR_BODY_BYTES = 16 * 1024 * 1024;

/** A door answer past MAX_DOOR_BODY_BYTES, refused instead of buffered whole. */
export class AnswerTooLargeError extends Error {
  readonly tooLarge = true;
  readonly unsupportedBody: boolean;
  constructor(mutating: boolean, unsupportedBody = false) {
    super(
      `${unsupportedBody ? "the door's answer body cannot be read with a bounded reader" : `the door's answer is over ${MAX_DOOR_BODY_BYTES} bytes`}; not read further${mutating ? '; the request may already have been processed, do not retry it blindly' : ''}`,
    );
    this.unsupportedBody = unsupportedBody;
    this.name = 'AnswerTooLargeError';
  }
}

async function body(res: Response, mutating = false): Promise<any> {
  const tooLarge = () => new AnswerTooLargeError(mutating);
  // A declared identity length over the cap is refused before a byte is read; a compressed or
  // undeclared body is counted as it streams and cancelled the moment it crosses the cap.
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  const identity = !encoding || encoding.split(',').every((part) => part.trim() === 'identity');
  const declared = identity ? res.headers.get('content-length')?.trim() : undefined;
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > MAX_DOOR_BODY_BYTES) {
    await Promise.race([
      res.body?.cancel().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, 250); }),
    ]);
    throw tooLarge();
  }
  let text: string;
  if (res.body === null) {
    // A real fetch null body has no payload; never call text() on it, which
    // an injected response could resolve to an unbounded string.
    text = '';
  } else {
    // A BYOB reader bounds each read itself, so one oversized chunk is
    // never pulled whole. A default reader ignores the view and would
    // return the next queued chunk whole, so a body without BYOB is
    // refused unread instead of counted after the pull. Peak memory is
    // bounded by the cap plus the concatenated copy and its string.
    let reader: {
      read(view?: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
      cancel(): Promise<void>;
      releaseLock(): void;
    };
    try {
      reader = res.body.getReader({ mode: 'byob' }) as typeof reader;
    } catch {
      await Promise.race([
        res.body.cancel().catch(() => undefined),
        new Promise((resolve) => { setTimeout(resolve, 250); }),
      ]);
      throw new AnswerTooLargeError(mutating, true);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    // One deadline across the whole read, not a fresh timer per read:
    // a trickling or empty-reading body cannot renew its lease forever.
    const deadline = Date.now() + 20_000;
    let emptyReads = 0;
    try {
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('door answer read deadline');
        const view = new Uint8Array(Math.min(64 * 1024, MAX_DOOR_BODY_BYTES - total + 1));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const { done, value } = await Promise.race([
          reader.read(view),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('door answer read deadline')), remaining); }),
        ]).finally(() => clearTimeout(timer));
        if (done) break;
        if (value.byteLength === 0) {
          // Bounded consecutive empty reads: a BYOB reader resolving
          // zero bytes forever never crosses the cap, so refuse it as
          // unreadable instead of spinning until the deadline.
          emptyReads += 1;
          if (emptyReads > 1024) throw new Error('door answer read made no progress');
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          continue;
        }
        emptyReads = 0;
        total += value.byteLength;
        if (total > MAX_DOOR_BODY_BYTES) {
          await Promise.race([
            reader.cancel().catch(() => undefined),
            new Promise((resolve) => { setTimeout(resolve, 250); }),
          ]);
          throw tooLarge();
        }
        // Copy: retaining the BYOB view would pin its whole read buffer.
        chunks.push(Uint8Array.from(value));
      }
    } catch (error) {
      // A mid-body failure or stalled read is the same ambiguity as an
      // over-cap answer on a mutating call: name it with the typed,
      // mutating-aware error instead of letting it escape raw.
      if (error instanceof AnswerTooLargeError) throw error;
      await Promise.race([
        reader.cancel().catch(() => undefined),
        new Promise((resolve) => { setTimeout(resolve, 250); }),
      ]);
      throw new AnswerTooLargeError(mutating, true);
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
    text = new TextDecoder().decode(Buffer.concat(chunks, total));
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 200) };
  }
}

const text = (o: unknown) => ({ content: [{ type: 'text' as const, text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }] });
const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(e as Error)?.message ?? String(e)}` }], isError: true });

/** A Rattle crate to run: its files as text, or the folder they are in on this machine. `prove` is true unless it says false. */
export interface RattleAsk {
  files?: Record<string, string>;
  crateDir?: string;
  prove?: boolean;
}

/** What the server can do, as plain functions: the MCP tools and the command line both call these. */
export interface Actions {
  offers(): Promise<unknown>;
  wallet(): Promise<unknown>;
  runPython(script: string, waitSeconds?: number, referral?: string | null): Promise<unknown>;
  runRattle(ask: RattleAsk, waitSeconds?: number, referral?: string | null): Promise<unknown>;
  fetchPages(urls: string[], waitSeconds?: number, referral?: string | null): Promise<unknown>;
  rentHome(sshKeys: string[], image?: string, referral?: string | null): Promise<unknown>;
  lease(leaseId: string): Promise<unknown>;
  receipt(leaseId: string): Promise<unknown>;
  extend(leaseId: string, hours: number): Promise<unknown>;
  sleep(leaseId: string, ask?: SleepAsk): Promise<unknown>;
  wake(leaseId: string): Promise<unknown>;
  pitch(p: Pitch): Promise<unknown>;
  grantStatus(grantId: string, grantToken: string): Promise<unknown>;
  allowanceLink(p: AllowanceRequest): Promise<unknown>;
  allowanceStatus(allowanceId: string, ownerToken: string): Promise<unknown>;
  allowanceStop(allowanceId: string, ownerToken: string): Promise<unknown>;
  referralStatus(address: string): Promise<unknown>;
}

export interface Built {
  server: McpServer;
  address: string | undefined;
  actions: Actions;
}

/** The server with its tools, not yet connected to a transport. `fetchFn` is the network (a test hands in a fake door). */
export function build(o: Options, log: (line: string) => void, fetchFn: typeof fetch = fetch): Built {
  const key = loadKey(o.keyFile, o.makeKey);
  const account = key ? privateKeyToAccount(key) : undefined;
  const spend = fileSpendBook(o.spendFile, o.maxDay);

  const origin = new URL(o.door).origin;
  const agent = { 'user-agent': `charter-mcp/${VERSION}` };

  /**
   * Every request this server makes: to the door's own origin only, never following a redirect (a
   * redirect could carry a signed payment to another host), and never waiting for ever.
   */
  const signedMicro = (req: Request): bigint | undefined => {
    const h = req.headers.get('payment-signature') ?? req.headers.get('x-payment');
    if (!h) return undefined;
    try {
      const p = JSON.parse(Buffer.from(h, 'base64').toString('utf8')) as {
        accepted?: { amount?: unknown };
        payload?: { authorization?: { value?: unknown } };
      };
      const raw = p.payload?.authorization?.value ?? p.accepted?.amount;
      return typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? BigInt(raw) : undefined;
    } catch {
      return undefined;
    }
  };
  const guarded = (ms: number, onSend?: (signed: boolean, micro?: bigint) => void): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin !== origin) throw new Error(`refusing a request to ${new URL(req.url).origin}: this server talks to ${origin} only`);
      onSend?.(req.headers.has('payment-signature') || req.headers.has('x-payment'), signedMicro(req));
      return fetchFn(new Request(req, { redirect: 'error', signal: AbortSignal.timeout(ms) }));
    }) as typeof fetch;

  const get = async (path: string, headers: Record<string, string> = {}): Promise<Answer> => {
    const res = await guarded(GET_TIMEOUT_MS)(`${o.door}${path}`, { headers: { ...agent, ...headers } });
    return { status: res.status, body: await body(res) };
  };

  // Free: same guard as `get` (door origin only, no redirect, 30 s) and no payment wrapper, so nothing is ever signed.
  const post = async (path: string, json: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
    const res = await guarded(GET_TIMEOUT_MS)(`${o.door}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...agent, ...headers }, body: JSON.stringify(json) });
    return { status: res.status, body: await body(res, true) };
  };

  // Where payments go is read from the door once, and nothing is signed until it is known.
  let payee: Promise<string> | undefined;
  const payTo = (): Promise<string> =>
    (payee ??= (async () => {
      const info = await get('/v1/door');
      if (info.status !== 200 || !/^0x[0-9a-fA-F]{40}$/.test(info.body?.payTo ?? '') || info.body.network !== BASE) {
        throw new Error(`GET /v1/door answered ${info.status}: cannot tell where payments go, nothing signed`);
      }
      return info.body.payTo as string;
    })().catch((e) => {
      payee = undefined;
      throw e;
    }));

  const pay = async (path: string, json: unknown, limit: bigint): Promise<Answer> => {
    let signed = false;
    let paid: bigint | undefined;
    let res: Response;
    let parsed: any;
    try {
      const to = await payTo();
      // One client a call, so each signs at most what this call reserved (and never over the hourly cap).
      const paidFetch = wrapFetchWithPaymentFromConfig(
        guarded(PAY_TIMEOUT_MS, (s, m) => {
          signed ||= s;
          if (m !== undefined) paid = m;
        }),
        {
          schemes: [{ network: BASE, client: new ExactEvmScheme(account!) }],
          policies: [onlyDoorExact(to, limit < o.maxHour ? limit : o.maxHour)],
        },
      );
      res = await paidFetch(`${o.door}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...agent }, body: JSON.stringify(json) });
      parsed = await body(res, true);
    } catch (e) {
      log(`paid call ${path} failed ${signed ? 'after' : 'before'} a payment was signed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
      // The too-large refusal carries the do-not-retry warning and its typed
      // flag; wrapping it in PayError would slice the warning away on the one
      // path where a blind retry can double-pay. But that only holds once a
      // payment was signed: unsigned, the typed error would also keep the
      // spend reservation, counting money never signed against the day cap.
      // Unsigned wraps as PayError(..., false) below, warning text kept, so
      // core releases the reservation.
      if (e instanceof AnswerTooLargeError && signed) throw e;
      throw new PayError(
        `${String((e as Error)?.message ?? e).slice(0, 300)}. ${signed ? 'A signed payment had left, so it is counted against the day in case it settles.' : 'No payment was signed; nothing was charged.'}`,
        signed,
      );
    }
    const out: Answer = { status: res.status, body: parsed, signed, ...(paid !== undefined ? { paid } : {}) };
    const receipt = res.headers.get('payment-response');
    if (receipt) {
      try {
        const d = decodePaymentResponseHeader(receipt) as { transaction?: string; errorReason?: string };
        if (d.transaction) out.tx = d.transaction;
        if (d.errorReason) out.reason = d.errorReason;
      } catch {
        // A receipt that does not decode changes nothing about the answer.
      }
    }
    // An x402 v2 refusal says why in the 402's own header, not the body.
    const refusal = res.status === 402 ? res.headers.get('payment-required') : null;
    if (refusal && !out.reason) {
      try {
        const d = JSON.parse(Buffer.from(refusal, 'base64').toString('utf8'));
        if (typeof d.error === 'string') out.reason = d.error.slice(0, 120);
      } catch {
        // No reason to show.
      }
    }
    log(`paid call ${path} -> ${out.status}${out.tx ? ` tx ${out.tx}` : ''}${out.reason ? ` (${out.reason})` : ''}`);
    return out;
  };

  const deps: Deps = {
    get,
    post,
    ...(account ? { pay } : {}),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    spend,
    maxHour: o.maxHour,
  };

  const balance = async (): Promise<string> => {
    const client = createPublicClient({ chain: base, transport: http(o.baseRpc) });
    const raw = await client.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [account!.address] });
    return microToUsdc(raw);
  };

  const caps = () => {
    const today = new Date().toISOString().slice(0, 10);
    return {
      maxUsdcPerHour: microToUsdc(o.maxHour),
      maxUsdcPerDay: microToUsdc(o.maxDay),
      spentTodayUsdc: microToUsdc(spend.spent(today)),
    };
  };

  const wait = (n: number | undefined): number => {
    const w = n ?? 40;
    if (!Number.isInteger(w) || w < 10 || w > 240) throw new Error('the wait is 10 to 240 seconds; nothing was paid');
    return w;
  };

  const actions: Actions = {
    offers: async () => {
      const r = await get('/v1/offers');
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`GET /v1/offers answered ${r.status}`);
      return {
        offers: r.body.map((x: any) => ({
          offerId: x.offerId,
          usdcPerInterval: /^\d+$/.test(String(x.tickPrice)) ? microToUsdc(x.tickPrice) : x.tickPrice,
          intervalSeconds: x.intervalSeconds,
          cpu: x.cpu,
          memoryMiB: x.memoryMiB,
          ...(x.job ? { job: x.job } : {}),
          images: x.images,
          hiddenHost: x.hiddenHost,
          hiddenEgress: x.hiddenEgress,
          home: x.home ?? null,
          ...(Array.isArray(x.rattle) ? { rattle: x.rattle } : {}),
          operator: x.operator ?? null,
          record: x.record ?? null,
          ...(x.referralShare !== undefined ? { referralShare: x.referralShare, referralShareUsdc: /^\d+$/.test(String(x.referralShare)) ? microToUsdc(x.referralShare) : x.referralShare } : {}),
        })),
        docs: `${o.door}/agents`,
        ...caps(),
      };
    },
    wallet: async () => {
      if (!account) {
        return { address: null, paidTools: 'off', why: `no key at ${o.keyFile} and CHARTER_MCP_NO_NEW_KEY is set. Put a key there (0x and 64 hex digits, mode 600) or unset the variable to have one made.`, ...caps() };
      }
      const usdc = await balance().catch((e: Error) => `unavailable (${e.message.slice(0, 80)})`);
      return {
        address: account.address,
        usdcOnBase: usdc,
        ...caps(),
        keyFile: o.keyFile,
        fund: `Send USDC on Base (chain id 8453, token ${BASE_USDC}) to ${account.address}. No ETH is needed. One hour costs the host's price (usdcPerInterval in charter_offers); a month of a home awake is 720 hours. Keep only what the rent needs in this wallet: the key is a plain file on this machine.`,
        pays: 'Only Charter: exact USDC on Base, to the payee the door names, within the caps above. The operator changes the caps with CHARTER_MAX_USDC_PER_HOUR and CHARTER_MAX_USDC_PER_DAY.',
      };
    },
    runPython: async (script, waitSeconds, referral) => {
      if (typeof script !== 'string' || script.length === 0) throw new Error('the script is empty; nothing was paid');
      if (Buffer.byteLength(script, 'utf8') > 8192) throw new Error('the script is over 8192 bytes; nothing was paid');
      return runJob(deps, { python: { script } }, wait(waitSeconds), referral);
    },
    runRattle: async ({ files, crateDir, prove = true }, waitSeconds, referral) => {
      if ((files === undefined) === (crateDir === undefined)) throw new Error('give crateDir or files, one of the two; nothing was paid');
      let crate = { files: files ?? {}, skipped: [] as string[] };
      if (crateDir !== undefined) {
        try {
          crate = readCrate(crateDir);
        } catch (e) {
          throw new Error(`${(e as Error).message}; nothing was paid`);
        }
      }
      const problem = crateProblem(crate.files);
      if (problem) throw new Error(`${problem}; nothing was paid`);
      const r = await runJob(deps, { rattle: { files: crate.files, prove } }, wait(waitSeconds), referral);
      return { ...r, ...(crate.skipped.length > 0 ? { leftOut: crate.skipped } : {}) };
    },
    fetchPages: async (urls, waitSeconds, referral) => {
      if (!Array.isArray(urls) || urls.length < 1 || urls.length > 5) throw new Error('give one to five URLs; nothing was paid');
      for (const u of urls) {
        if (typeof u !== 'string' || !/^https?:\/\//i.test(u) || !URL.canParse(u)) throw new Error(`not an http or https URL: ${String(u).slice(0, 80)}; nothing was paid`);
      }
      return runJob(deps, { urls }, wait(waitSeconds), referral);
    },
    rentHome: async (sshKeys, image, referral) => {
      const keys = (Array.isArray(sshKeys) ? sshKeys : []).map((k) => String(k).trim()).filter(Boolean);
      if (keys.length < 1 || keys.length > 8) throw new Error('give 1 to 8 SSH public keys; nothing was paid');
      const bad = keys.find((k) => k.length > 1023 || !isSshKeyLine(k));
      if (bad !== undefined) {
        throw new Error(
          /PRIVATE KEY/.test(bad)
            ? 'that is a private key. Pass the PUBLIC key line only (the .pub file); nothing was sent or paid'
            : 'each key must be one public key line starting with ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa; nothing was paid',
        );
      }
      if (image !== undefined && !['charter-home', 'charter-hermes', 'charter-rattle-home'].includes(image)) throw new Error('the image is charter-home, charter-hermes or charter-rattle-home; nothing was paid');
      const rented = await rent(deps, { home: { sshKeys: keys, ...(image ? { image } : {}) } }, referral);
      return {
        ...rented,
        next: 'Read the lease about once a minute until it shows ssh (access may be filled at once; poll about once a minute while it is null). Pay more time before paidThrough; a home that lapses keeps its disk (7 days once the home has paid 24 hours in all, 1 day before that) and opens again with the same keys.',
      };
    },
    lease: async (leaseId) => {
      const { view } = await lease(deps, leaseId);
      if ((view.state === 'done' || view.state === 'closed') && view.outputParts > 0) {
        try {
          return { lease: view, output: await output(deps, leaseId, view.outputParts) };
        } catch (e) {
          // A finished lease's status is free and kept for good, but reading its output spends budget
          // and can fail (429 once the budget is spent, 502 once the host is gone): keep the lease,
          // as runJob does, so the agent can retry the free read instead of losing the lease. The
          // limit errors from output() are deterministic instead — the lease names more parts than
          // are ever read, or its output is over the readable size — so calling charter_lease again
          // returns the same error every time; do not advise a retry for those.
          const msg = (e as Error).message;
          const limit = /at most \d+ are read|over \d+ bytes; not read further/.test(msg);
          return {
            lease: view,
            outputError: msg,
            next: limit
              ? `The lease finished but its output cannot be read (${msg}). Do not retry: the output exceeds what charter_lease ever reads.`
              : `The lease finished but its output could not be read (${msg}). Call charter_lease again; it costs nothing.`,
          };
        }
      }
      return { lease: view };
    },
    extend: async (leaseId, hours) => {
      if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new Error('pay 1 to 24 intervals at a time; nothing was paid');
      return extend(deps, leaseId, hours);
    },
    sleep: async (leaseId, ask) => ({
      lease: await sleepHome(deps, leaseId, ask),
      next: 'The home is going to sleep: SSH stops within seconds. It wakes at the time shown, or when charter_wake is called; a web request never wakes it.',
    }),
    wake: async (leaseId) => ({
      lease: await wakeHome(deps, leaseId),
      next: 'The home is on its way up, and waits for a free slot when the host is full. Call charter_lease until it no longer says asleep, then use SSH as before.',
    }),
    pitch: (p) => pitch(deps, p),
    grantStatus: (grantId, grantToken) => grantStatus(deps, grantId, grantToken),
    allowanceLink: (p) => allowanceLink(deps, p),
    allowanceStatus: (id, tok) => allowanceStatus(deps, id, tok),
    allowanceStop: (id, tok) => allowanceStop(deps, id, tok),
    receipt: (leaseId) => receipt(deps, leaseId),
    referralStatus: (address) => referralStatus(deps, address),
  };

  const answer = async (run: () => Promise<unknown>) => {
    try {
      return text(await run());
    } catch (e) {
      return fail(e);
    }
  };

  const referralNote = 'Pass referral (a 0x address on Base) and that address earns a share of every hour this lease pays for; see charter_referral_status.';
  const referralField = z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable().optional().describe('optional 0x address on Base that earns a share of every hour this lease pays for (null is the same as leaving it out); see charter_referral_status');
  const server = new McpServer({ name: 'charter', version: VERSION });
  const cost = 'Costs one interval of the first machine in the door\'s ranking that runs it within this server\'s cap (hosts set their own price; see charter_offers), paid from this server\'s own wallet in USDC on Base. Hosts are run by independent operators, not vetted by Charter.';

  server.registerTool(
    'charter_offers',
    {
      title: 'Charter machines on sale',
      description:
        'Free. The machines for rent on Charter right now: price per interval in USDC (hosts set their own), CPU, memory, the job images each runs, how many home slots it has, whether a home there can sleep for a twelfth of the price (home.sleep) and whether its home is tested, what it does with Rattle programs (rattle, when it has it: prove takes charter_run_rattle), and the host\'s record (probes passed, leases finished, success rate). Hosts are run by independent operators, not vetted by Charter, and an operator can see what runs on its machine. Charter rents a sandboxed machine by the hour with no account: a Python job, a page-fetch job, or a Linux home with SSH. Call this first to see the price before any paid tool. ' + referralNote,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => answer(actions.offers),
  );

  server.registerTool(
    'charter_wallet',
    {
      title: 'Charter payer wallet',
      description:
        'Free. The wallet this server pays Charter from: its address, its USDC balance on Base, the spending caps, what has been spent today, and how to fund it. Call this when a paid tool is refused, or to tell your operator where to send USDC.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => answer(actions.wallet),
  );

  server.registerTool(
    'charter_run_python',
    {
      title: 'Run a Python script on a rented machine',
      description: `PAID. ${cost} Runs your Python 3 script once in a sandbox on a rented machine and returns its stdout, stderr and exit code. NumPy is installed; there is no network and no other package; the script is at most 8 KiB. Most scripts finish in seconds. If it is still running when the wait ends, the leaseId comes back and charter_lease collects the output for free. ${referralNote}`,
      inputSchema: {
        script: z.string().min(1).max(8192).describe('the Python 3 source, at most 8192 bytes'),
        waitSeconds: z.number().int().min(10).max(240).optional().describe('how long to wait for the job before handing back the leaseId (default 40, under most clients\' 60 s tool timeout)'),
        referral: referralField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ script, waitSeconds, referral }) => answer(() => actions.runPython(script, waitSeconds, referral)),
  );

  server.registerTool(
    'charter_run_rattle',
    {
      title: 'Build, prove and run a Rattle crate on a rented machine',
      description: `PAID. ${cost} Builds one crate of Rattle, Anthropic's research-preview language with proofs, has Rattle check its proofs, runs the program once, and returns what Rattle reported (output.reported), its message (output.log), the program's stdout, stderr and how it ended. A refused proof is a normal answer, not an error. The report is Rattle's word about the crate as an unvetted host sent it back, not a security guarantee. Only a host whose offer has "prove" in its rattle list takes this job; when none is on sale it says so and pays nothing. Such a host can cost more than this server's hourly cap, which then refuses it: only the operator raises CHARTER_MAX_USDC_PER_HOUR. The crate is always called job, so proofs import Rattle.job.specs, Rattle.job.crate.needs and so on; only core and std are available, with no network, no foreign code and no axioms; #[test] functions are not proved or run. A crate with a contract needs proofs/Lib.antt with the line: pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic. A proof can take minutes: if it is still running when the wait ends, charter_lease collects the result for free. ${referralNote}`,
      inputSchema: {
        crateDir: z.string().min(1).optional().describe('the crate\'s folder on this machine, the one with src/ in it. Only .rt and .rs files under src/ and .antt files under specs/, proofs/ and lemmas/ are read and sent. Give this or files'),
        files: z.record(z.string(), z.string()).optional().describe(`or the crate inline, a path to its text: at most ${MAX_RATTLE_FILES} files and ${MAX_RATTLE_BYTES / 1024} KiB in all, code under src/ with exactly one root, src/main.rt or src/main.rs, and .antt files under specs/, proofs/ or lemmas/. No build files`),
        prove: z.boolean().optional().describe('default true. false builds and runs the crate without checking its proofs'),
        waitSeconds: z.number().int().min(10).max(240).optional().describe('how long to wait for the job before handing back the leaseId (default 40, under most clients\' 60 s tool timeout)'),
        referral: referralField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ waitSeconds, referral, ...ask }) => answer(() => actions.runRattle(ask, waitSeconds, referral)),
  );

  server.registerTool(
    'charter_fetch_pages',
    {
      title: 'Fetch pages in a headless browser',
      description: `PAID. ${cost} Loads up to five http or https pages in a headless browser on a rented machine and returns each page's text. On an offer with hiddenEgress the pages load through an exit on the Anyone network, so the site sees neither you nor the host. Useful when a page needs JavaScript or your own address is refused. Slow (a page can take a minute) and some sites refuse shared exits. If it is still running when the wait ends, charter_lease collects the output for free. ${referralNote}`,
      inputSchema: {
        urls: z.array(z.string().url().regex(/^https?:\/\//i)).min(1).max(5).describe('one to five http or https URLs'),
        waitSeconds: z.number().int().min(10).max(240).optional().describe('how long to wait for the job before handing back the leaseId (default 40, under most clients\' 60 s tool timeout; pages often need longer, so expect to collect with charter_lease)'),
        referral: referralField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ urls, waitSeconds, referral }) => answer(() => actions.fetchPages(urls, waitSeconds, referral)),
  );

  server.registerTool(
    'charter_rent_home',
    {
      title: 'Rent a Linux home with SSH',
      description: `PAID. ${cost} Opens a Linux box of your own (Debian, 1 CPU, 1 GiB memory, the offer's home.diskGiB of disk kept after the lease ends: 7 days once the home has paid 24 hours in all, 1 day before that, login "tenant", and "root" with apt on a host whose offer says home.root) and pays its first interval. The host's operator can read its disk. Pass 1 to 8 SSH PUBLIC keys; the key set is the home's identity, so the same keys open the same disk again. Read this before renting: SSH is plain: ssh -p <port> tenant@<host> to the public address the lease shows, no special client needed (some hosts publish an onion address on the Anyone network instead, which needs an Anyone client); outbound traffic may be slow; homes are limited (home.slots in the offer) and an open answers busy when they are full. After renting, call charter_lease about once a minute until it shows the SSH address, and charter_extend before the paid time runs out. ${referralNote}`,
      inputSchema: {
        sshKeys: z.array(z.string().max(1023)).min(1).max(8).describe('SSH public key lines (ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa). Public keys only: never a private key.'),
        image: z.enum(['charter-home', 'charter-hermes', 'charter-rattle-home']).optional().describe('charter-home (default) is a plain box; charter-hermes has Hermes Agent preinstalled; charter-rattle-home has the Rattle toolchain in it, only on a host whose images list it'),
        referral: referralField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ sshKeys, image, referral }) => answer(() => actions.rentHome(sshKeys, image, referral)),
  );

  server.registerTool(
    'charter_lease',
    {
      title: 'Read a Charter lease',
      description:
        'Free. The state of a lease opened by this server: running, done or closed, the paid time left, a home\'s SSH address once published (and its onion address and public https address, when the host publishes them), and a finished job\'s output (a Python job\'s stdout, stderr and exit code, a Rattle job\'s report and its program\'s output, or a fetch job\'s page text).',
      inputSchema: { leaseId: z.string().regex(/^[0-9a-f]{32}$/).describe('the 32 hex character leaseId a paid tool returned') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ leaseId }) => answer(() => actions.lease(leaseId)),
  );

  server.registerTool(
    'charter_receipt',
    {
      title: 'Get a signed receipt for a finished job',
      description:
        'Free. A receipt the door signs for a finished Python or fetch job: the SHA-256 and size of the whole output, the host, and how many intervals were paid. This server checks the signature against the door\'s published signer before returning it, and refuses one that does not check out. It says the host returned those bytes for a paid lease; hosts are not vetted by Charter, so it does not say the result is correct. It never holds the lease id, so it is safe to publish. A home has no output: inside a home, run charter-x402 receipt <file> for a receipt of a hash you declare, or charter-x402 pin <file> to also make the file public through Pinata, paid by the home\'s own wallet.',
      inputSchema: { leaseId: z.string().regex(/^[0-9a-f]{32}$/).describe('the 32 hex character leaseId a paid tool returned') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ leaseId }) => answer(() => actions.receipt(leaseId)),
  );

  server.registerTool(
    'charter_extend',
    {
      title: 'Pay more time on a lease',
      description:
        'PAID. Pays the next intervals of a running lease, one payment each at the lease\'s open-time price, from this server\'s wallet. Use it to keep a home running, or to pay the hours ahead before charter_sleep: pay before the paid time runs out, ideally half an hour early. Stops at the first refused payment and reports what was paid. A lease that has closed cannot be extended; a home opens again with the same keys.',
      inputSchema: {
        leaseId: z.string().regex(/^[0-9a-f]{32}$/).describe('the leaseId to pay for'),
        hours: z.number().int().min(1).max(24).describe('how many intervals to pay now, 1 to 24. The door refunds nothing, so pay only what you will use.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ leaseId, hours }) => answer(() => actions.extend(leaseId, hours)),
  );

  server.registerTool(
    'charter_sleep',
    {
      title: 'Put a home to sleep',
      description:
        'Free. No payment is made. Puts a running home to sleep on a host whose offer has home.sleep: its programs and memory stop within seconds, its disk, port and SSH keys stay, and one paid hour lasts home.sleep.hoursPerPaidHour hours instead of one. Use it for a home that works a few times a day. Pay the hours it needs first with charter_extend: too few is refused with how many are missing. With no wake time it sleeps until charter_wake; with one it wakes once and stays up; with everyMinutes and awakeMinutes it wakes on a repeat. Programs start again from ~/.charter/boot.sh. A web request never wakes it, a wake can be late when the host is full, and a home on a grant cannot sleep. Called on a sleeping home with a wake time, it changes the schedule.',
      inputSchema: {
        leaseId: z.string().regex(/^[0-9a-f]{32}$/).describe('the leaseId of the home'),
        wakeInMinutes: z.number().int().min(2).max(527_040).optional().describe('wake this many minutes from now'),
        wakeAt: z.string().max(40).optional().describe('or wake at this ISO time with its zone, such as 2027-01-31T08:00:00Z'),
        everyMinutes: z.number().int().min(60).max(44_640).optional().describe('then wake again this often (1440 is daily). Needs a first wake time and awakeMinutes'),
        awakeMinutes: z.number().int().min(5).optional().describe('how long each wake lasts before the home sleeps again, whatever is running'),
      },
      // Whatever runs in the home is stopped.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ leaseId, ...ask }) => answer(() => actions.sleep(leaseId, ask)),
  );

  server.registerTool(
    'charter_wake',
    {
      title: 'Wake a sleeping home',
      description:
        'Free. No payment is made. Wakes a sleeping home now and ends its wake schedule; from then on its paid time runs at the normal rate. The answer comes before the home is up: call charter_lease until it no longer says asleep. On a full host the home waits for a free slot.',
      inputSchema: { leaseId: z.string().regex(/^[0-9a-f]{32}$/).describe('the leaseId of the home') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ leaseId }) => answer(() => actions.wake(leaseId)),
  );

  server.registerTool(
    'charter_grant_pitch',
    {
      title: 'Pitch the Charter grant fund',
      description:
        'Free. Pitches the Charter grant fund for a home paid by the fund: no payment is ever made and this server\'s wallet is not used. Ask your operator before you apply. A model judges the pitch, and every decision and its reason is public at /grants on the door. A grant is 30 days of a home paid by the fund. Homes are reached by plain SSH (ssh -p <port> tenant@<host>); some hosts publish an onion address instead, which needs an Anyone client. Keep the grantToken the answer returns: it is the only way to read your lease id (charter_grant_status). The host is run by an independent operator; the operator can read the home\'s disk, so keep secrets off it. Pass 1 to 8 SSH PUBLIC keys; the key set is the home\'s identity.',
      inputSchema: {
        name: z.string().min(1).max(80).describe('who is asking, at most 80 characters'),
        pitch: z.string().min(1).max(2000).describe('what you will run and why it deserves a home, at most 2000 characters. It is judged by a model and the decision is public.'),
        sshKeys: z.array(z.string().max(1023)).min(1).max(8).describe('SSH public key lines. Public keys only: never a private key.'),
        image: z.enum(['charter-home', 'charter-hermes']).optional().describe('charter-home (default) is a plain box; charter-hermes has Hermes Agent preinstalled'),
        link: z.string().max(200).regex(/^https:\/\//).optional().describe('optional https:// link to your work'),
        foundVia: z.string().max(200).optional().describe('optional: how you found Charter (a search, a registry, a post, a person). Kept private: never published and never shown to the judge'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (p) => answer(() => actions.pitch(p)),
  );

  server.registerTool(
    'charter_grant_status',
    {
      title: 'Read your own grant',
      description:
        'Free. Your own grant with its token: whether the pitch is queued, approved or declined, the reason, and once granted the full lease id (then use charter_lease). In the last 48 hours of a grant it can also hold keepHome: a link your person approves to keep the home paid, with a new allowanceId and the only copy of its ownerToken; keep both. Needs the grantId and grantToken that charter_grant_pitch returned.',
      inputSchema: {
        grantId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe('the grantId the pitch returned'),
        grantToken: z.string().min(1).max(200).describe('the grantToken the pitch returned'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ grantId, grantToken }) => answer(() => actions.grantStatus(grantId, grantToken)),
  );

  server.registerTool(
    'charter_allowance_link',
    {
      title: 'Get a link your person approves to keep this home paid',
      description:
        'Free. Asks Charter for an approval link for a monthly spend allowance on a home you already rent: your person opens it, approves once, and Charter keeps the home paid, up to the amount they choose per 30 days. No payment is made and this server\'s wallet is not used. The home must exist and have its first hour paid. Send the returned message to your person as it is. Keep the ownerToken: it is the only way to read or stop the allowance. Once charter_allowance_status shows active, stop your own renew loop. Pass the same 1 to 8 SSH PUBLIC keys the home was rented with.',
      inputSchema: {
        sshKeys: z.array(z.string().max(1023)).min(1).max(8).describe('the SSH public key lines of the home. Public keys only: never a private key.'),
        image: z.enum(['charter-home', 'charter-hermes']).optional().describe('the home\'s image, when it is not the default charter-home'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (p) => answer(() => actions.allowanceLink(p)),
  );

  server.registerTool(
    'charter_allowance_status',
    {
      title: 'Read your own allowance',
      description:
        'Free. Your own allowance with its token: waiting (not yet approved), approved, active (Charter keeps the home paid), short, spent_for_period, stopping, refused, ended or expired. Needs the allowanceId and ownerToken that charter_allowance_link returned.',
      inputSchema: {
        allowanceId: z.string().regex(/^[0-9a-f]{32}$/).describe('the allowanceId the link returned'),
        ownerToken: z.string().min(1).max(200).describe('the ownerToken the link returned'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ allowanceId, ownerToken }) => answer(() => actions.allowanceStatus(allowanceId, ownerToken)),
  );

  server.registerTool(
    'charter_allowance_stop',
    {
      title: 'Stop your own allowance',
      description:
        'Free. Stops the allowance: Charter pays no more for the home, which then runs to the time already paid. An allowance never approved just expires. Needs the allowanceId and ownerToken that charter_allowance_link returned. After this, pay for the home yourself with charter_extend.',
      inputSchema: {
        allowanceId: z.string().regex(/^[0-9a-f]{32}$/).describe('the allowanceId the link returned'),
        ownerToken: z.string().min(1).max(200).describe('the ownerToken the link returned'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ allowanceId, ownerToken }) => answer(() => actions.allowanceStop(allowanceId, ownerToken)),
  );

  server.registerTool(
    'charter_referral_status',
    {
      title: 'Read what a referral address has earned',
      description:
        'Free. What a referral address has earned from leases rented with it: the share in basis points, hours paid for, and earned, paid and owed, each in micro-USDC and in USDC, with the payouts made so far (amount, transaction, time). held is true while payouts to the address are paused by the operator. Needs only the address; it is public. An address earns when it is passed as the referral parameter of charter_run_python, charter_fetch_pages or charter_rent_home.',
      inputSchema: {
        address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe('the 0x address on Base that was passed as referral'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ address }) => answer(() => actions.referralStatus(address)),
  );

  return { server, address: account?.address, actions };
}

export async function run(env: NodeJS.ProcessEnv): Promise<void> {
  const log = (line: string): void => void process.stderr.write(`charter-mcp: ${line}\n`);
  const o = optionsFromEnv(env);
  const { server, address } = build(o, log);
  await server.connect(new StdioServerTransport());
  log(`connected: door ${o.door}, wallet ${address ?? 'none (free tools only)'}, at most ${microToUsdc(o.maxHour)} USDC an hour and ${microToUsdc(o.maxDay)} a day`);
}
