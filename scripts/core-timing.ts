// What CHARTER_CORE=shadow adds to a tick, on the machine that runs it. Pays a host on this machine through the
// door's own payer, in turns with and without charter-core: no chain, no facilitator, no real key.
//
//   npx tsx scripts/core-timing.ts [ticks]
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { CoreShadow } from '../src/door/core-shadow.js';
import { doorPayer } from '../src/door/host-http.js';
import type { Offer } from '../src/types.js';
import { BASE_USDC } from '../src/x402/seller.js';

const TICKS = Number(process.argv[2] ?? 1500);
// A non-numeric count is NaN, and every loop bound against NaN is false: the
// run would measure nothing, print NaN medians, and still exit 0.
if (process.argv.length > 3 || !Number.isInteger(TICKS) || TICKS < 1) {
  console.error('usage: core-timing.ts [ticks, a positive integer]');
  process.exit(2);
}
const PRICE = 5000n;
const payTo = `0x${'3'.repeat(40)}`;
const accepts = [{
  scheme: 'batch-settlement', network: 'eip155:8453', asset: BASE_USDC, amount: String(PRICE), payTo, maxTimeoutSeconds: 300,
  extra: { receiverAuthorizer: `0x${'4'.repeat(40)}`, withdrawDelay: 3600, name: 'USD Coin', version: '2' },
}];
const server = createServer((req, res) => {
  const paid = req.headers['payment-signature'];
  if (typeof paid !== 'string') {
    res.setHeader('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource: { url: '/' }, accepts } as never));
    return void res.writeHead(402).end('{}');
  }
  const { voucher } = (decodePaymentSignatureHeader(paid) as unknown as { payload: { voucher: { maxClaimableAmount: string } } }).payload;
  const extra = { chargedAmount: String(PRICE), channelState: { chargedCumulativeAmount: voucher.maxClaimableAmount } };
  res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra } as never));
  res.writeHead(200).end('{}');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const dir = mkdtempSync(join(tmpdir(), 'core-timing-'));
const file = join(dir, 'core.jsonl');
const core = new CoreShadow({ file });
const timed = {
  ask: (...a: Parameters<CoreShadow['ask']>) => {
    const t = process.hrtime.bigint();
    core.ask(...a);
    asks.push(Number(process.hrtime.bigint() - t) / 1000);
  },
  signed: core.signed.bind(core),
};
const asks: number[] = [];
const payer = (id: string, on: boolean) => {
  const offer = { hostId: id.repeat(32), url, payTo, tickPrice: PRICE } as unknown as Offer;
  return doorPayer({
    key: `0x${'11'.repeat(32)}`, channelDir: join(dir, 'channels'), depositFor: () => 1_000_000_000n, atRisk: () => 0n, ...(on ? { core: timed } : {}),
  }).paidFetch(offer, PRICE);
};
const off = payer('aa', false);
const on = payer('bb', true);
const times: { off: number[]; on: number[] } = { off: [], on: [] };
for (let i = -100; i < TICKS; i++) {
  // Which goes first takes turns too.
  for (const which of i % 2 === 0 ? (['off', 'on'] as const) : (['on', 'off'] as const)) {
    const t = process.hrtime.bigint();
    const res = await (which === 'on' ? on : off)(url, { method: 'POST', body: '{}' });
    await res.text();
    if (res.status !== 200) throw new Error(`tick answered ${res.status}`);
    if (i >= 0) times[which].push(Number(process.hrtime.bigint() - t) / 1000);
  }
}
await core.settled();
const at = (xs: number[], p: number): string => `${Math.round([...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)]!)}`;
const row = (name: string, xs: number[]): void => console.log(`${name.padEnd(44)} median ${at(xs, 0.5).padStart(6)} us   99% ${at(xs, 0.99).padStart(6)} us   worst ${at(xs, 1).padStart(6)} us`);
console.log(`${cpus()[0]!.model}, ${process.platform} ${process.arch}, node ${process.version}, ${TICKS} ticks each`);
row('a tick, off', times.off);
row('a tick, shadow', times.on);
row('the part of a tick spent asking', asks.slice(-TICKS));
const answers = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; us?: number });
row('question to answer', answers.filter((l) => l.kind === 'answer').slice(-TICKS).map((l) => l.us!));
console.log(JSON.stringify(core.counts));
await core.stop();
server.close();
