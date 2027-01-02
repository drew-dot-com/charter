import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { asks, exact, idOf, isPaid, isReport, isTick, keysBetween, longer, openIn, sendTo, settles, withLeases } from './hours.js';
import { skip } from './made.js';

/** The door may use 256 MiB in all, and Linux keeps what its connections have on the way beside that. */
const MOST_MIB = 128;

test('32 paid ticks under way, 64 free reads and one look at the chain beside them: the memory of the door', { skip, timeout: 600_000 }, async (t) => {
  const hosts = 16;
  const it = await withLeases([...Array.from({ length: 32 }, (_, n) => ({ k: n % hosts })), { k: hosts }], { hosts: hosts + 1, doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000' } });
  const door = it.doors[0]!;
  const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  // One after another: the door has 32 places for these requests (`PAID` in rattle/door/src/api.rt), and here are 33.
  const payments: Array<Awaited<ReturnType<typeof exact>>> = [];
  for (let n = 0; n < 33; n++) payments.push(await exact(await asks(it, n)));
  // One whose settlement is refused by nobody's fault, so it is looked for every 5 seconds. It will arrive in a block of 16 MiB.
  it.base.wide = 4;
  it.coinbase.settles = 'no';
  const late = await sendTo(it, 0, 32, 0, payments[32]);
  assert.deepEqual([late.status, settles(it, 0)], [402, 1]);
  const first = mib('VmHWM');
  for (const host of it.hosts.slice(0, hosts)) for (let i = 0; i < 8; i++) host.next('hang', isPaid);
  const ticks = payments.slice(0, 32).map((payment, n) => sendTo(it, 0, n, 0, payment));
  for (const until = Date.now() + 15_000; openIn(it, 'asked').length < hosts; await sleep(20)) assert.ok(Date.now() < until);
  const { from, nonce, to, value } = (payments[32]!.payload as { authorization: Record<'from' | 'nonce' | 'to' | 'value', string> }).authorization;
  const chain = it.base.chains[0]!;
  chain.nonces.set(`${from} ${nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${'ab'.repeat(32)}`, to, value: BigInt(value) });
  const looks = (): number => it.base.calls.filter(({ method }) => method === 'eth_getBlockReceipts').length;
  let [reads, most] = [0, 0];
  let isOver = false;
  await Promise.all([
    ...Array.from({ length: 64 }, async (_, n) => {
      while (!isOver) {
        const answer = await fetch(`${door.url}/v1/leases/${idOf(n % 32)}`, { headers: { 'x-forwarded-for': `10.6.${n}.${reads % 250}` } });
        await answer.text();
        assert.ok([200, 429, 503].includes(answer.status), String(answer.status));
        reads++;
      }
    }),
    (async () => {
      for (const until = Date.now() + 15_000; Date.now() < until; await sleep(20)) most = Math.max(most, mib('VmRSS'));
      isOver = true;
    })(),
  ]);
  assert.ok(looks() >= 1);
  const highest = mib('VmHWM');
  t.diagnostic(`${first.toFixed(1)} MiB before, ${highest.toFixed(1)} MiB at the highest, ${reads} reads, ${looks()} looks, threads ${/^Threads:\s+(\d+)$/m.exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]}`);
  assert.ok(highest < MOST_MIB, `${highest} MiB`);
  await Promise.all(ticks);
});

test('32 paid ticks at 32 hosts, each with an answer as large as the door takes, 64 free reads and one look at the chain beside them: the memory of the door', { skip, timeout: 600_000 }, async (t) => {
  const hosts = 32;
  // At one price for all, so that the hours are within what a door may spend in a day.
  const it = await withLeases([...Array.from({ length: hosts }, (_, n) => ({ k: n })), { k: hosts }], { hosts: hosts + 1, price: 10_000n, doors: ['rattle'], files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000', CHARTER_HOST_CAPITAL_CAP: '100000000' } });
  const door = it.doors[0]!;
  const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  const payments: Array<Awaited<ReturnType<typeof exact>>> = [];
  for (let n = 0; n <= hosts; n++) payments.push(await exact(await asks(it, n)));
  // One whose settlement is refused by nobody's fault, so it is looked for every 5 seconds. It will arrive in a block of 16 MiB.
  it.base.wide = 4;
  it.coinbase.settles = 'no';
  const late = await sendTo(it, 0, 32, 0, payments[32]);
  assert.deepEqual([late.status, settles(it, 0)], [402, 1]);
  const first = mib('VmHWM');
  // The door holds such an answer until the key program has taken the report of it.
  for (const host of it.hosts.slice(0, hosts)) host.next({ status: 200, raw: `{"more":"${'x'.repeat(131_072 - 11)}"}` }, isPaid);
  const keys = await keysBetween(t, it, 0);
  let large = 0;
  // The first report of each is of the host's 402.
  keys.how = (path, body) => (isReport(path) && JSON.parse(body).status === 200 ? (large++, 'hang') : 'pass');
  const ticks = payments.slice(0, hosts).map((payment, n) => sendTo(it, 0, n, 0, payment));
  for (const until = Date.now() + 30_000; large < hosts; await sleep(20)) assert.ok(Date.now() < until, String(large));
  const { from, nonce, to, value } = (payments[32]!.payload as { authorization: Record<'from' | 'nonce' | 'to' | 'value', string> }).authorization;
  const chain = it.base.chains[0]!;
  chain.nonces.set(`${from} ${nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${'ab'.repeat(32)}`, to, value: BigInt(value) });
  const looks = (): number => it.base.calls.filter(({ method }) => method === 'eth_getBlockReceipts').length;
  let [reads, most] = [0, 0];
  let isOver = false;
  await Promise.all([
    ...Array.from({ length: 64 }, async (_, n) => {
      while (!isOver) {
        const answer = await fetch(`${door.url}/v1/leases/${idOf(n % 32)}`, { headers: { 'x-forwarded-for': `10.6.${n}.${reads % 250}` } });
        await answer.text();
        assert.ok([200, 429, 503].includes(answer.status), String(answer.status));
        reads++;
      }
    }),
    (async () => {
      for (const until = Date.now() + 15_000; Date.now() < until; await sleep(20)) most = Math.max(most, mib('VmRSS'));
      isOver = true;
    })(),
  ]);
  assert.ok(looks() >= 1);
  const highest = mib('VmHWM');
  t.diagnostic(`${first.toFixed(1)} MiB before, ${highest.toFixed(1)} MiB at the highest, ${reads} reads, ${looks()} looks, threads ${/^Threads:\s+(\d+)$/m.exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]}`);
  assert.ok(highest < MOST_MIB, `${highest} MiB`);
  // Those that hang end now, and the door reports the same again.
  keys.how = () => 'pass';
  keys.drop();
  await Promise.all(ticks);
});

test('32 paid ticks at 32 hosts with a short payment, with one about as long as a demand can make it, and with that and an answer as large as the door takes: the memory of the door, with 64 free reads and one look at the chain beside them', { skip, timeout: 600_000 }, async (t) => {
  const hosts = 32;
  const highest: number[] = [];
  for (const [isLong, isLarge] of [[false, false], [true, false], [true, true]]) {
    // The hosts take a long head. They say nothing, so that the door holds each payment while it is under way. Or they give a large answer, which the door holds beside the payment until the key program has taken the report of it.
    const it = await withLeases([...Array.from({ length: hosts }, (_, n) => ({ k: n })), { k: hosts }], { hosts: hosts + 1, price: 10_000n, doors: ['rattle'], headBytes: 262_144, files: () => ({ 'asked.jsonl': '', 'settling.jsonl': '' }), settings: { CHARTER_HOST_DAILY_LOSS: '100000000', CHARTER_HOST_CAPITAL_CAP: '100000000' } });
    const door = it.doors[0]!;
    const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
    const payments: Array<Awaited<ReturnType<typeof exact>>> = [];
    for (let n = 0; n <= hosts; n++) payments.push(await exact(await asks(it, n)));
    it.base.wide = 4;
    it.coinbase.settles = 'no';
    const late = await sendTo(it, 0, 32, 0, payments[32]);
    assert.deepEqual([late.status, settles(it, 0)], [402, 1]);
    const first = mib('VmHWM');
    for (const host of it.hosts.slice(0, hosts)) {
      if (isLong) host.next(longer(16_000, true), (call) => isTick(call) && !isPaid(call));
      host.next(isLarge ? { status: 200, raw: `{"more":"${'x'.repeat(131_072 - 11)}"}` } : 'hang', isPaid);
    }
    let large = 0;
    const keys = isLarge ? await keysBetween(t, it, 0) : undefined;
    if (keys) keys.how = (path, body) => (isReport(path) && JSON.parse(body).status === 200 ? (large++, 'hang') : 'pass');
    const ticks = payments.slice(0, hosts).map((payment, n) => sendTo(it, 0, n, 0, payment));
    const heads = (): number[] => it.hosts.slice(0, hosts).flatMap(({ calls }) => calls.filter(isPaid).map(({ headers }) => String(headers['payment-signature']).length));
    for (const until = Date.now() + 60_000; heads().length < hosts || (isLarge && large < hosts); await sleep(20)) assert.ok(Date.now() < until, `${heads().length} ${large}`);
    const { from, nonce, to, value } = (payments[32]!.payload as { authorization: Record<'from' | 'nonce' | 'to' | 'value', string> }).authorization;
    const chain = it.base.chains[0]!;
    chain.nonces.set(`${from} ${nonce}`.toLowerCase(), { block: ++chain.block, tx: `0x${'ab'.repeat(32)}`, to, value: BigInt(value) });
    const looks = (): number => it.base.calls.filter(({ method }) => method === 'eth_getBlockReceipts').length;
    let reads = 0;
    let isOver = false;
    await Promise.all([
      ...Array.from({ length: 64 }, async (_, n) => {
        while (!isOver) {
          const answer = await fetch(`${door.url}/v1/leases/${idOf(n % 32)}`, { headers: { 'x-forwarded-for': `10.6.${n}.${reads % 250}` } });
          await answer.text();
          assert.ok([200, 429, 503].includes(answer.status), String(answer.status));
          reads++;
        }
      }),
      sleep(15_000).then(() => { isOver = true; }),
    ]);
    assert.ok(looks() >= 1);
    highest.push(mib('VmHWM'));
    const lengths = heads();
    t.diagnostic(`${first.toFixed(1)} MiB before, ${highest.at(-1)!.toFixed(1)} MiB at the highest, ${reads} reads, ${looks()} looks, payments of ${Math.min(...lengths)} to ${Math.max(...lengths)} characters at ${lengths.length} hosts${isLarge ? ', each with an answer of 128 KiB' : ''}`);
    // Of the 86,016 that the door has a host sent at the most.
    if (isLong) assert.ok(Math.min(...lengths) > 60_000, String(Math.min(...lengths)));
    assert.ok(highest.at(-1)! < MOST_MIB, `${highest.at(-1)} MiB`);
    // The hours end with the door. They are waited for from before it does, since a promise that fails with nobody there fails the test.
    const over = Promise.allSettled(ticks);
    keys?.drop();
    await it.close();
    await over;
  }
  t.diagnostic(`the long payments took ${(highest[1]! - highest[0]!).toFixed(1)} MiB more, and with the large answers ${(highest[2]! - highest[0]!).toFixed(1)}`);
});
