import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { runOnce as billOnce } from '../allow/main.js';
import type { Chain } from '../allow/chain.js';
import { emptyState as noEntries, type AllowState } from '../allow/state.js';
import { USDC_BASE, type SignedPermission } from '../door/allowances.js';
import { doorClient } from '../fund/door-client.js';
import type { Verdict } from '../fund/judge.js';
import { fundLeft, runOnce as fundOnce } from '../fund/main.js';
import { makeJudgeOne, MAX_TICK_MICRO } from '../fund/paymaster.js';
import { emptyState, type FundState } from '../fund/state.js';
import { allowanceOf, ALLOWANCES, DAY, GRANTS, grantOf, homes, lines, madeId, stopsIt, tell, tokenOf } from './papers.js';
import { HOUR, idOf, leaseIn, type Opened } from './hours.js';
import { both, ended, hash, hostsFile, recordOf, skip } from './made.js';
import { homeOf, keyOf } from './rents.js';
import { BILLER_TOKEN, FUND_TOKEN, RENTER, type Town } from './town.js';

/** The fund and the biller as they are, src/fund and src/allow, with their own client, beside each door. Only the chain, the judge and the money are made up. What they ask, what they are told, and what they keep has to be the same. */

const [FUND_KEY, BILLER_KEY] = [`0x${'c1'.repeat(32)}`, `0x${'c2'.repeat(32)}`] as const;
const [FUND_WALLET, BILLER_WALLET] = [privateKeyToAccount(FUND_KEY).address, privateKeyToAccount(BILLER_KEY).address];
const own = mkdtempSync(join(tmpdir(), 'charter-cycles-'));
after(() => rmSync(own, { recursive: true, force: true }));

/** A text without what is another at each door: the ids and hashes that it made itself, by the order in which they came, and the time. */
function plainer(): (text: string) => string {
  const seen = new Map<string, string>();
  const shared = new Set([...Array(40).keys()].flatMap((n) => [madeId(n), idOf(n), homeOf(n)]));
  return (text) => text.replace(/(?<![0-9a-zA-Z])(?:0x)?[0-9a-f]{16,}(?![0-9a-zA-Z])/g, (it) => {
    if (shared.has(it)) return it;
    if (!seen.has(it)) seen.set(it, `<${seen.size}>`);
    return seen.get(it)!;
  }).replace(/(?<!\d)1[6-9]\d{11}(?!\d)/g, '<ms>').replace(/(?<!\d)1[6-9]\d{8}(?!\d)/g, '<s>');
}

type Between = (method: string, path: string) => Promise<Response | undefined> | Response | undefined;
/** The client that both use, with what goes through it. `between` may answer in place of the door. */
async function client(it: Town, door: number, key: `0x${string}`, fundToken: string, calls: string[], state: { between?: Between }): ReturnType<typeof doorClient> {
  const watched = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = request.url.slice(it.doors[door]!.url.length);
    const [body, isPaid] = [await request.clone().text(), request.headers.has('payment-signature')];
    const answer = await state.between?.(request.method, path) ?? await fetch(request);
    calls.push(`${request.method} ${path} ${body}${isPaid ? ' paid' : ''} -> ${answer.status} ${await answer.clone().text()}`);
    return answer;
  }) as typeof fetch;
  return doorClient({ doorUrl: it.doors[door]!.url, key, fundToken, maxTickMicro: MAX_TICK_MICRO, fetch: watched });
}
const file = (dir: string, name: string): string => readFileSync(join(dir, name), 'utf8');
/** Without the texts that say at which door it was. */
const kept = (dir: string): Record<string, unknown> => Object.fromEntries(['state.json', 'public.json', 'health.json'].flatMap((name) => { try { return [[name, JSON.parse(file(dir, name))]]; } catch { return []; } }));

const busy = (): Response => new Response('{"error":"busy"}', { status: 503, headers: { 'content-type': 'application/json' } });
/** A home whose hour ends soon, at its host and in the ledger: a door never shows less paid time than it has counted. */
const ending = (n: number): Opened => { const at = Date.now() - 50 * 60_000; return { ticks: 1, host: { state: 'running', paidThrough: at + HOUR }, more: { homeId: homeOf(n), createdAt: at, lastTickAt: at, paidThrough: at + HOUR } }; };
function rich(it: Town): void {
  for (const chain of it.base.chains) for (const who of [FUND_WALLET, BILLER_WALLET]) chain.balances.set(who.toLowerCase(), 50_000_000n);
}
/** The hosts of the town as the fund takes them for a new home: with leases that went well, and with a place that is free, which a host says of itself (src/host/main.ts). */
const proven = (it: Town): object => { for (const { offer } of it.hosts) offer.home!.free = 3; return hostsFile(it.hosts.map((_, k) => recordOf(it, k, { leases: ended(12, 0) }))) as object; };

test('the fund, cycle by cycle beside each door: a pitch is judged, a home is rented and paid, a move is refused, and a door that says 503 is asked again', { skip, timeout: 600_000 }, async (t) => {
  const decided = Date.now() - HOUR;
  const it = await both({
    settings: { CHARTER_FUND_ADDRESS: FUND_WALLET },
    files: (it) => {
      const files = homes(it, [ending(0)], {
        [GRANTS]: lines([
          // One is paid, one waits for a home, one was stopped here while the fund still has it, and two wait for the judge.
          grantOf(0, { state: 'active', leaseId: idOf(0), paidHours: 1, decidedAt: decided }), grantOf(1, { state: 'approved_waiting', decidedAt: decided }), grantOf(2, { state: 'stopped', decidedAt: decided, leaseId: 'c'.repeat(32) }), grantOf(3, { link: 'https://example.com/' }), grantOf(4),
        ]),
      });
      return { ...files, 'hosts.json': { ...proven(it), homes: (files['hosts.json'] as { homes: object }).homes } };
    },
  });
  rich(it);
  const all = await Promise.all([0, 1].map(async (door) => {
    const dir = join(own, `fund ${door}`);
    mkdirSync(dir);
    const state: FundState = emptyState();
    state.grants = {
      [madeId(0)]: { grantId: madeId(0), leaseId: idOf(0), fundTicks: 1, leaseTicks: 1, reopened: false, home: { sshKeys: [keyOf(0)], image: 'charter-home' }, offerId: `${it.hosts[0]!.id}:${it.hosts[0]!.offer.id}` },
      [madeId(2)]: { grantId: madeId(2), leaseId: 'c'.repeat(32), fundTicks: 9, reopened: false, endedAt: decided, pending: { state: 'ended_early', paidHours: 9 } },
    };
    const calls: string[] = [];
    const way: { between?: Between } = {};
    const asks = await client(it, door, FUND_KEY, FUND_TOKEN, calls, way);
    const balance = async (): Promise<bigint> => 50_000_000n;
    const judged: string[] = [];
    const judge = async (pitch: object, ctx: object): Promise<Verdict> => {
      judged.push(JSON.stringify([pitch, ctx]));
      return judged.length === 1 ? { decision: 'grant', summary: 'A made up shop.', reason: 'It says what it does.' } : { decision: 'decline', summary: 'Nothing.', reason: 'It says nothing.' };
    };
    const once = (): Promise<void> => fundOnce({
      dir, state, door: asks, address: FUND_WALLET, balance, now: Date.now, minLeases: 5, grantHomesPerHost: 2,
      judgeOne: makeJudgeOne({ door: asks, judge, grantsLeft: () => fundLeft(asks, state, 50_000_000n), state, save: () => {} }),
    });
    const after: unknown[] = [];
    // What the fund says is not taken in the first cycle. Then it goes well.
    way.between = (method, path) => (method !== 'GET' && path.startsWith('/v1/fund/') ? busy() : undefined);
    for (let n = 0; n < 4; n++) {
      await once();
      after.push(kept(dir));
      way.between = undefined;
    }
    const plain = plainer();
    return { calls: calls.map(plain), after: after.map((it) => plain(JSON.stringify(it))), judged, file: plain(readFileSync(join(it.doors[door]!.dataDir, GRANTS), 'utf8')) };
  }));
  const [ts, rattle] = all as [typeof all[0], typeof all[0]];
  assert.deepEqual(rattle, ts);
  const said = rattle.calls.join('\n');
  t.diagnostic(`${rattle.calls.length} calls: ${rattle.calls.map((it) => `${it.split(' ').slice(0, 2).join(' ')} ${/ -> (\d+)/.exec(it)![1]}`).join(', ')}`);
  assert.match(said, /-> 409 \{"error":"bad_move"\}/);
  assert.match(said, /POST \/v1\/rent .* paid -> 200/);
  assert.match(said, /POST \/v1\/leases\/8+b0\/ticks \{"index":1\} paid -> 200/);
  assert.match(said, /-> 503 /);
  assert.ok(rattle.judged.length >= 2);
  assert.equal(leaseIn(it, 0).ticksPaidByRenter, 2);
  // The fund's hours earn nobody a share, and the public list shows what it said.
  assert.match((await tell(it, 1, { method: 'GET', path: '/v1/grants' })).body, /"open":true/);
});

test('the biller, cycle by cycle beside each door: it pulls, pays an hour and ends what was stopped, a move is refused, and a door that says 503 is asked again', { skip, timeout: 600_000 }, async (t) => {
  const at = Math.floor(Date.now() / 1000) - 60;
  const signed = (n: number): SignedPermission => ({ signature: `0x${'ab'.repeat(65)}`, chainId: 8453, permission: { account: RENTER.address, spender: BILLER_WALLET, token: USDC_BASE, allowance: '20000000', period: 2_592_000, start: at, end: at + 30_000_000, salt: `0x${(n + 1).toString(16)}`, extraData: '0x' } });
  const it = await both({
    settings: { CHARTER_ALLOW_ADDRESS: BILLER_WALLET },
    files: (it) => {
      const files = homes(it, [0, 1, 2, 3].map(ending), {
        // Approved just now, paid for a while, stopped by its owner, stopped while the biller has its turn, and one too old to approve.
        [ALLOWANCES]: lines([
          allowanceOf(0, { state: 'approved', tickMicro: '11000', signed: signed(0), account: RENTER.address }), allowanceOf(1, { state: 'active', tickMicro: '11000', signed: signed(1), account: RENTER.address, hoursPaid: 4, creditMicro: '0' }),
          allowanceOf(2, { state: 'stopping', tickMicro: '11000', signed: signed(2), account: RENTER.address, creditMicro: '5000' }), allowanceOf(3, { state: 'active', tickMicro: '11000', signed: signed(3), account: RENTER.address }), allowanceOf(4, {}, Date.now() - 8 * DAY),
        ]),
      });
      return { ...files, 'hosts.json': { ...proven(it), homes: (files['hosts.json'] as { homes: object }).homes } };
    },
  });
  rich(it);
  const all = await Promise.all([0, 1].map(async (door) => {
    const dir = join(own, `biller ${door}`);
    mkdirSync(dir);
    const state: AllowState = noEntries();
    state.entries[madeId(2)] = { allowanceId: madeId(2), creditMicro: '5000' };
    const calls: string[] = [];
    const way: { between?: Between } = {};
    const asks = await client(it, door, BILLER_KEY, BILLER_TOKEN, calls, way);
    const chained: string[] = [];
    const spent = new Map<string, bigint>();
    const revoked = new Set<string>();
    const tx = (): { tx: string } => ({ tx: `0x${hash(`tx ${chained.length}`)}` });
    const period = (at + 2_592_000) * 1000;
    const chain: Chain = {
      spender: BILLER_WALLET,
      status: async ({ permission: { salt } }) => ({ isRevoked: revoked.has(salt), isExpired: false, notYet: false, remainingMicro: 20_000_000n - (spent.get(salt) ?? 0n), periodSpentMicro: spent.get(salt) ?? 0n, periodEndsAt: period }),
      canPull: async () => ({ ok: true }),
      pull: async ({ permission: { salt } }, micro) => { chained.push(`pull ${salt} ${micro}`); spent.set(salt, (spent.get(salt) ?? 0n) + micro); return { ...tx(), periodEndsAt: period }; },
      revoke: async ({ permission: { salt } }) => { chained.push(`revoke ${salt}`); revoked.add(salt); return tx(); },
      refund: async (to, micro) => { chained.push(`refund ${to} ${micro}`); return tx(); },
      usdc: async () => 50_000_000n, eth: async () => 10n ** 18n,
    };
    const once = (): Promise<void> => billOnce({ dir, state, door: asks, chain, address: BILLER_WALLET, now: Date.now, log: () => {} });
    const after: unknown[] = [];
    let isStopped = false;
    way.between = async (method, path) => {
      if (method !== 'POST' || !path.startsWith('/v1/biller/')) return undefined;
      // Its owner stops it in the middle of the biller's turn.
      if (path.endsWith(madeId(3)) && !isStopped) { isStopped = true; assert.equal((await tell(it, door, stopsIt(madeId(3), { 'x-allowance-token': tokenOf(3) }))).status, 200); return undefined; }
      return path.endsWith(madeId(1)) ? busy() : undefined;
    };
    for (let n = 0; n < 4; n++) {
      await once();
      after.push(kept(dir));
      if (n > 0) way.between = undefined;
    }
    // What the biller says of one that was stopped meanwhile.
    calls.push(JSON.stringify(await asks.fund('POST', `/v1/biller/allowances/${madeId(2)}`, { state: 'active' })));
    const plain = plainer();
    return { calls: calls.map(plain), chained, after: after.map((it) => plain(JSON.stringify(it))), file: plain(readFileSync(join(it.doors[door]!.dataDir, ALLOWANCES), 'utf8')) };
  }));
  const [ts, rattle] = all as [typeof all[0], typeof all[0]];
  assert.deepEqual(rattle, ts);
  t.diagnostic(`${rattle.calls.length} calls: ${rattle.calls.map((it) => `${it.split(' ').slice(0, 2).join(' ')} ${/ -> (\d+)/.exec(it)?.[1] ?? ''}`).join(', ')}; on the chain: ${rattle.chained.join(', ')}`);
  const said = rattle.calls.join('\n');
  assert.match(said, /"status":409,"body":\{"error":"bad_move"\}/);
  assert.match(said, /ticks \{"index":1\} paid -> 200/);
  assert.match(said, /-> 503 /);
  assert.ok(rattle.chained.some((it) => it.startsWith('refund')) && rattle.chained.some((it) => it.startsWith('revoke')));
  assert.match(rattle.file, /"endReason":"stopped"/);
});
