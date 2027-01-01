import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateKeyToAccount } from 'viem/accounts';
import { headerOf } from '../rattle-host/payments.js';
import { asks, exact, idOf, isPaid, paidCalls, sendTo, withLeases } from './hours.js';
import { skip } from './made.js';
import { asksRent, FETCH, isOpen, offerId, opens } from './rents.js';
import { DOOR } from './town.js';

/** The door may use 256 MiB in all, and Linux keeps what its connections have on the way beside that. */
const MOST_MIB = 128;
/** The door lets no more opens through in an hour, and only 8 of them may wait for their hour. The others are at a host each. */
const [RENTS, AT_HOSTS] = [30, 22];

test('30 rents of the largest crate under way, 22 of them at their hour, and 2 paid ticks, with 64 free reads and 40 more of the largest bodies beside them: the memory of the door', { skip, timeout: 600_000 }, async (t) => {
  const it = await withLeases(Array.from({ length: 34 }, (_, n) => ({ k: n < 32 ? n % 4 : n - 32 + AT_HOSTS })), { hosts: AT_HOSTS + 2, price: 10_000n, doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000', CHARTER_HOST_CAPITAL_CAP: '100000000' } });
  const door = it.doors[0]!;
  const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  // Each has a payer of its own, since a payer has one rent at a time.
  const payers = Array.from({ length: RENTS }, (_, n) => privateKeyToAccount(`0x${(n + 1).toString(16).padStart(2, '0').repeat(32)}`));
  // For a deposit at each host.
  it.base.chains[0]!.balances.set(DOOR.address.toLowerCase(), 100_000_000n);
  for (const { address } of payers) it.base.chains[0]!.balances.set(address.toLowerCase(), 1_000_000n);
  // 65,536 bytes of crate, most of them written with an escape, so that the body is as large as one may be.
  const files: Record<string, string> = { 'src/main.rt': 'fn main() {}' };
  for (let n = 0; n < 63; n++) files[`src/f${n}.rt`] = 'x'.repeat(1000);
  const crate = (k: number): string => {
    let left = 15_500;
    const text = JSON.stringify({ offerId: offerId(it, k), rattle: { files } }).replace(/x/g, (x) => (left-- > 0 ? '\\u0078' : x));
    return text + ' '.repeat(163_000 - text.length);
  };
  const required = await asksRent(it, { offerId: offerId(it), rattle: { files } });
  const ticks = await Promise.all([32, 33].map(async (n) => [n, await exact(await asks(it, n))] as const));
  const first = mib('VmHWM');
  for (const host of it.hosts) {
    host.next('hang', isPaid);
  }
  const send = (body: string, from: string, payment?: unknown): Promise<number> => fetch(`${door.url}/v1/rent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from, ...(payment ? { 'payment-signature': headerOf(payment) } : {}) }, body,
  }).then(async (res) => { await res.text(); return res.status; }, () => 0);
  const rents = await Promise.all(payers.map(async (who, n) => [crate(n % AT_HOSTS), `10.3.${n}.1`, await exact(required, who)] as const));
  const all: Promise<number>[] = [];
  const until = Date.now() + 25_000;
  // One more as soon as there is a place for it: a rent at its hour has given its own back.
  for (const [n, one] of rents.entries()) {
    if (n === AT_HOSTS) {
      for (; paidCalls(it, 0) < AT_HOSTS; await sleep(20)) assert.ok(Date.now() < until, `${paidCalls(it, 0)} at their hour`);
      for (const host of it.hosts) for (let i = 0; i < 8; i++) host.next('hang', isOpen);
    }
    for (; n - Math.min(paidCalls(it, 0), AT_HOSTS) >= 8; await sleep(20)) assert.ok(Date.now() < until, `${n} rents, ${paidCalls(it, 0)} at their hour`);
    all.push(send(...one));
  }
  for (; opens(it, 0) < RENTS; await sleep(20)) assert.ok(Date.now() < until, `${opens(it, 0)} opens`);
  const paid = ticks.map(([n, payment]) => sendTo(it, 0, n, 0, payment));
  let [reads, bodies, isOver] = [0, 0, false];
  await Promise.all([
    ...Array.from({ length: 64 }, async (_, n) => {
      while (!isOver) {
        const answer = await fetch(`${door.url}/v1/leases/${idOf(n % 32)}`, { headers: { 'x-forwarded-for': `10.2.${n}.${reads % 250}` } });
        await answer.text();
        assert.ok([200, 429, 503].includes(answer.status), String(answer.status));
        reads++;
      }
    }),
    // They find no place, or ask for the terms.
    ...Array.from({ length: 40 }, async (_, n) => {
      while (!isOver) {
        assert.ok([0, 402, 503].includes(await send(crate(n % 4), `10.1.${n}.${bodies % 250}`)));
        bodies++;
        await sleep(20);
      }
    }),
    sleep(12_000).then(() => { isOver = true; }),
  ]);
  const highest = mib('VmHWM');
  t.diagnostic(`${first.toFixed(1)} MiB before, ${highest.toFixed(1)} MiB at the highest, ${reads} reads, ${bodies} large bodies, bodies of ${rents[0]![0].length} bytes`);
  assert.ok(highest < MOST_MIB, `${highest} MiB`);
  assert.deepEqual([...new Set(await Promise.all(all))], [502]);
  await Promise.all(paid);
  // Each place is free again.
  assert.equal(await send(JSON.stringify(FETCH), '10.1.200.1'), 402);
});
