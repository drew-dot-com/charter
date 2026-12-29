// charter-core in charge on the machine that runs it (x86-64 Linux), while it and the door are killed in the middle of
// payments. No chain, no facilitator, no real key. Fails (exit 1) if one voucher too many is signed, or one tick is not
// paid once things are well again.
//
//   npx tsx scripts/core-faults.ts [seconds]
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { CoreShadow } from '../src/door/core-shadow.js';
import { HostQueue } from '../src/door/host-queue.js';
import { doorPayer, httpHostApi } from '../src/door/host-http.js';
import type { Offer } from '../src/types.js';
import { BASE_USDC } from '../src/x402/seller.js';

const PRICE = 5000n;
const HOST = 'aa'.repeat(32);
const payTo = `0x${'3'.repeat(40)}` as const;

/** One door: pays lease after lease, one tick each, and says what became of it. It is killed at any moment. */
async function door(url: string, dir: string, first: number): Promise<void> {
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'core-state.json'), inCharge: true, log: () => undefined });
  // What the host was paid is on "chain" at once: the parent writes it, as a host that claims every voucher would.
  const readContract = async () => [1_000_000_000n, BigInt(readFileSync(join(dir, 'claimed'), 'utf8'))];
  const payer = doorPayer({ key: `0x${'11'.repeat(32)}`, channelDir: join(dir, 'channels'), depositFor: () => 1_000_000_000n, atRisk: () => 0n, readContract: readContract as never, core });
  await payer.resyncAll();
  const api = httpHostApi({ hostId: HOST, url, payTo, tickPrice: PRICE } as unknown as Offer, { payer, queue: new HostQueue(), timeoutMs: 5000 });
  const pid = (): number | undefined => (core as unknown as { child?: { pid?: number } }).child?.pid;
  for (let n = first; ; n++) {
    process.stdout.write(`try ${n} ${pid() ?? 0}\n`);
    const r = await api.tick(n.toString(16).padStart(32, '0'), 0).then(() => 'paid', (e: Error) => e.message);
    process.stdout.write(`end ${n} ${r.replaceAll(' ', '_')}\n`);
  }
}

if (process.argv[2] === 'door') {
  await door(process.argv[3]!, process.argv[4]!, Number(process.argv[5]));
}

const seconds = Number(process.argv[2] ?? 40);
// A non-numeric duration is NaN and `Date.now() < NaN` is false, so the run
// loop never ran and the summary crashed reading a core-state.json no door
// ever wrote, as if the state were corrupt rather than the argument mistyped.
if (process.argv[2] !== 'door' && (process.argv.length > 3 || !Number.isFinite(seconds) || seconds <= 0)) {
  console.error('usage: core-faults.ts [seconds, a positive number]');
  process.exit(2);
}
const until = Date.now() + seconds * 1000;
const dir = mkdtempSync(join(tmpdir(), 'core-faults-'));
writeFileSync(join(dir, 'claimed'), '0');
const accepts = [{
  scheme: 'batch-settlement', network: 'eip155:8453', asset: BASE_USDC, amount: String(PRICE), payTo, maxTimeoutSeconds: 300,
  extra: { receiverAuthorizer: `0x${'4'.repeat(40)}`, withdrawDelay: 3600, name: 'USD Coin', version: '2' },
}];
let most = 0n;
let vouchers = 0;
const server = createServer((req, res) => {
  const paid = req.headers['payment-signature'];
  if (typeof paid !== 'string') {
    res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: '/' }, accepts } as never));
    return void res.writeHead(402).end('{}');
  }
  const { voucher } = (decodePaymentSignatureHeader(paid) as unknown as { payload: { voucher: { maxClaimableAmount: string } } }).payload;
  vouchers++;
  const n = BigInt(voucher.maxClaimableAmount);
  if (n > most) writeFileSync(join(dir, 'claimed'), String((most = n)));
  const extra = { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: voucher.maxClaimableAmount } };
  res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra } as never));
  // A slow answer leaves room to be killed after the voucher was sent.
  setTimeout(() => res.writeHead(200).end('{}'), Math.random() * 8);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const said = new Map<string, number>();
const tried = new Set<number>();
let next = 1;
let doorKills = 0;
let coreKills = 0;
const kill = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already.
  }
};
const run = (): Promise<void> => new Promise((done) => {
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'door', url, dir, String(next)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let rest = '';
  let core = 0;
  let killAt = 0;
  child.stdout!.on('data', (d: Buffer) => {
    rest += d;
    for (let i = rest.indexOf('\n'); i >= 0; i = rest.indexOf('\n')) {
      const [what, n, x] = rest.slice(0, i).split(' ');
      rest = rest.slice(i + 1);
      // After a kill in the middle of a tick the next door tries the same tick again, as a renter does.
      next = Number(n) + (what === 'end' && x !== 'voucher_not_checked' ? 1 : 0);
      if (what === 'try') {
        tried.add(Number(n));
        core = Number(x);
        killAt ||= Date.now() + 400 + Math.random() * 1600;
      } else said.set(x!, (said.get(x!) ?? 0) + 1);
    }
  });
  // The program: killed, or stopped for good without dying (so it is late), at any moment.
  const harm = setInterval(() => {
    if (!core) return;
    kill(core, Math.random() < 0.7 ? 'SIGKILL' : 'SIGSTOP');
    coreKills++;
  }, 150);
  const end = setInterval(() => {
    if (!killAt || Date.now() < killAt) return;
    doorKills++;
    child.kill('SIGKILL');
  }, 5);
  child.on('exit', () => {
    clearInterval(harm);
    clearInterval(end);
    done();
  });
});
while (Date.now() < until) await run();
server.close();
const state = JSON.parse(readFileSync(join(dir, 'core-state.json'), 'utf8')) as { blocked: number };
console.log(`${process.platform} ${process.arch}: ${tried.size} ticks, ${vouchers} vouchers sent, ${coreKills} times the program was killed or stopped, ${doorKills} times the door was`);
console.log(`what became of them: ${[...said].map(([k, v]) => `${k} ${v}`).join(', ')}; blocked in the last door's life: ${state.blocked}`);
console.log(`signed ${most} for ${tried.size} ticks of ${PRICE}: ${most <= PRICE * BigInt(tried.size) ? 'never more than one price for each' : 'TOO MUCH'}`);
const bad = [...said.keys()].filter((k) => !['paid', 'voucher_not_checked', 'host_answered_402_already_paid'].includes(k));
if (bad.length > 0) console.log(`unexpected: ${bad.join(', ')}`);
process.exit(most <= PRICE * BigInt(tried.size) && (said.get('paid') ?? 0) > 100 && bad.length === 0 ? 0 : 1);
