import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { asks, exact, HOUR, idOf, isPaid, isReport, keysBetween, sendTo } from './hours.js';
import { hash, hostsFile, recordOf, skip } from './made.js';
import { homes } from './papers.js';
import { atRest, dueHost, isOffer } from './probes.js';
import { RENTER, type Call } from './town.js';

/** What the rounds may add to the memory of the door, and what the door may use here. The rest of the 256 MiB is for what README.md counts. */
const [MORE_MIB, MOST_MIB] = [20, 128];
const [HOSTS, LEASES, PAID, LISTED] = [200, 2000, 32, 100];
/** Each lease has a home of its own. */
const homeAt = (n: number): string => hash(`home ${n}`).slice(0, 16);
/** A home that has paid for a day. `ticks` would write the whole ledger for each of these hours. */
const AT = Date.now() - 1000;
const PAID_DAY = { payer: RENTER.address.toLowerCase(), ticksPaidByRenter: 24, ticksPaidToHost: 24, nextIndex: 24, lastTickAt: AT, paidThrough: AT + 24 * HOUR };
const isWeb = ({ method, path }: Call): boolean => method !== 'GET' && path.endsWith('/web');

/** 2,000 homes at 200 hosts, of which 168 are due for a probe, with 32 paid hours under way and 64 readers for 20 seconds. */
async function load(t: { after(f: () => unknown): void }, times: Record<string, number>): Promise<{ highest: number; started: number; held: number; resident: number; reads: number; slowest: number; late: number; web: number; probes: number; cards: number; reaps: number; locks: Array<[string, string, string]> }> {
  const all = Object.keys(times).length > 0;
  const it = await atRest({
    doors: ['rattle'], hosts: HOSTS, price: 10_000n, times, settings: { CHARTER_HOST_DAILY_LOSS: '100000000' },
    records: (it) => it.hosts.map((_, k) => (all && k >= PAID ? dueHost(it, k) : recordOf(it, k))),
    files: (it) => ({
      ...homes(it, Array.from({ length: LEASES }, (_, n) => ({ k: n % HOSTS, more: { ...PAID_DAY, homeId: homeAt(n) }, host: { homeId: homeAt(n), state: 'running' as const, paidIntervals: 24, paidThrough: AT + 24 * HOUR } }))),
      'hosts.json': hostsFile(it.hosts.map((_, k) => (all && k >= PAID ? dueHost(it, k) : recordOf(it, k)))),
      ...(all ? {
        'web-blocks.json': JSON.stringify(Array.from({ length: LEASES - LISTED }, (_, n) => ({ homeId: homeAt(n + LISTED), blocked: true, at: 1 }))),
        'residents.json': JSON.stringify(Array.from({ length: LISTED }, (_, n) => ({ homeId: homeAt(n), leaseId: idOf(n), web: `https://h${homeAt(n)}.host${n % HOSTS}.example`, category: 'other', wallet: RENTER.address.toLowerCase(), listedAt: Date.now() - HOUR, selfPaidHours: 3, cardSeenAt: Date.now() }))),
      } : {}),
    }),
  });
  const door = it.doors[0]!;
  await door.keys!.start();
  const keys = await keysBetween(t, it, 0);
  await door.startAlone!();
  // The highest so far and what it has now, in MiB.
  const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  const started = mib('VmHWM');
  const payments = [];
  for (let n = 0; n < PAID; n++) payments.push(await exact(await asks(it, n, 24)));
  // Each answer is as large as the door takes, and it is held until the key program has taken the report of it.
  for (const host of it.hosts.slice(0, PAID)) host.next({ status: 200, raw: `{"more":"${'x'.repeat(131_072 - 11)}"}` }, isPaid);
  let held = 0;
  keys.how = (path, body) => (isReport(path) && JSON.parse(body).status === 200 && body.length > 4000 ? (held++, 'hang') : 'pass');
  const early: string[] = [];
  const ticks: Array<Promise<unknown>> = [];
  // A few at a time, since the key program does one thing at a time and has 200 hosts to reckon for.
  for (const [n, payment] of payments.entries()) {
    ticks.push(sendTo(it, 0, n, 24, payment).then((it) => void early.push(`${n} ${it.status} ${JSON.stringify(it.body)}`), (e: unknown) => void early.push(`${n} ${String(e)}`)));
    for (const until = Date.now() + 60_000; held < n - 2; await sleep(20)) assert.ok(Date.now() < until, `${held} held, ${early.join()}`);
  }
  for (const until = Date.now() + 60_000; held < PAID; await sleep(20)) assert.ok(Date.now() < until, `${held} held, ${early.join()} ${door.said!().slice(-1000)}`);
  const heldAt = mib('VmHWM');
  let isOver = false;
  const took: number[] = [];
  await Promise.all([
    ...Array.from({ length: 64 }, async (_, n) => {
      for (let i = 0; !isOver; i++) {
        const began = performance.now();
        const answer = await fetch(`${door.url}${n < 8 ? '/v1/door' : `/v1/leases/${idOf(PAID + (n * 31 + i) % (LEASES - PAID))}`}`, { headers: { 'x-forwarded-for': `10.6.${n}.${i % 250}` } });
        await answer.text();
        assert.ok([200, 429, 503].includes(answer.status), String(answer.status));
        if (n < 8) took.push(performance.now() - began);
      }
    }),
    sleep(20_000).then(() => { isOver = true; }),
  ]);
  const [highest, resident] = [mib('VmHWM'), mib('VmRSS')];
  const calls = it.hosts.flatMap(({ calls }) => calls);
  took.sort((a, b) => a - b);
  const counts = { highest, started, held: heldAt, resident, reads: took.length, slowest: took.at(-1)!, late: took[Math.floor(took.length * 0.99)]!, web: calls.filter(isWeb).length, probes: it.hosts.slice(PAID).filter((h) => h.calls.some(isOffer)).length, cards: it.homes.length, reaps: keys.asked.filter((path) => path === '/v1/reap').length };
  keys.how = () => 'pass';
  keys.drop();
  await Promise.all(ticks);
  await door.stop();
  // What the door held is on its disk now. How long each round has a lock on it, with nobody else beside.
  const { Asker } = await import('./ask.js');
  const asker = new Asker(120_000);
  assert.ok(Array.isArray(await asker.ask('b', [door.dataDir, 100_000, Date.now()])));
  const locks = (await asker.ask('Z', [500])) as Array<[string, string, string]>;
  await asker.end();
  return { ...counts, locks };
}

test('all rounds at once, with 2,000 homes at 200 hosts, 32 paid hours under way and 64 readers: the memory of the door, and how long a read waits', { skip, timeout: 900_000 }, async (t) => {
  const without = await load(t, {});
  const all = await load(t, { events: 200, look: 1000, probes: 500, poll: 50, reaper: 100, webFirst: 100, web: 100, residentsFirst: 100, residents: 500, pitches: 100 });
  t.diagnostic(`without: ${JSON.stringify(without)}`);
  t.diagnostic(`with: ${JSON.stringify(all)}`);
  assert.ok(all.web > 50 && all.probes > 4 && all.cards > 10 && all.reaps > 2, `each round ran: ${JSON.stringify(all)}`);
  t.diagnostic(`microseconds under a lock, the median and the longest of 500: ${all.locks.map(([what, middle, longest]) => `${what} ${middle} ${longest}`).join(', ')}`);
  assert.equal(all.locks.length, 5);
  // A read waits that long at the most for a round.
  for (const [what, middle] of all.locks) assert.ok(Number(middle) < 20_000, `${what}: ${middle}`);
  assert.ok(all.highest < MOST_MIB, `${all.highest} MiB`);
  assert.ok(all.highest - without.highest < MORE_MIB, `${all.highest - without.highest} MiB more`);
});
