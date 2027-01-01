import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { BOUNTIES, bountiesCommand, BountyStore, BOUNTY_CLAIMS_FILE, publicBounty, slotsOf, type Bounty, type BountyClaim } from '../door/bounties.js';
import type { DoorLease } from '../door/ledger.js';
import { claimPeriod, nextPeriodOpensAt, paidHoursBetween, proofReused, publicRecurring, RECURRING_BOUNTIES, recurringRefusal, type RecurringBounty } from '../door/recurring.js';
import { RESIDENTS_FILE } from '../door/residents.js';
import { seeded } from '../door/test-core.js';
import { askJson } from './ask.js';
import { sameAnswers, type Sent } from './both.js';
import { HOUR, idOf, type Files, type Opened } from './hours.js';
import { both, get, hash, skip } from './made.js';
import { DAY, homes, lines, tell } from './papers.js';
import { homeOf } from './rents.js';
import { BILLER_ADDRESS, FUND_ADDRESS, POOR, RENTER, type Town } from './town.js';

/** Bounties and the claims for them (bounties.rt and routes/bounties.rt) beside the door in TypeScript. */

const WALLET = RENTER.address.toLowerCase();
const BOARD = get('/v1/bounties');
/** As a town has it: the bounties opened then, and the first week of the one that comes back began. */
const START = Math.floor(Date.now() / DAY) * DAY - 6 * DAY;
const iso = (at: number): string => new Date(at).toISOString();
const TX = `0x${'ee'.repeat(32)}`;
const REPORT = 'POST /v1/rent answered 402 with no hint about the header; '.repeat(5);
const walletOf = (n: number): string => `0x${hash(`wallet ${n}`).slice(0, 40)}`;
let clients = 0;
/** Each from another address, so that no limit is met. */
const from = (): Record<string, string> => ({ 'x-forwarded-for': `10.77.${++clients >> 8}.${clients & 255}` });
const claims = (bounty: string, body: unknown, more: Partial<Sent> = {}): Sent => ({ method: 'POST', path: `/v1/bounties/${bounty}/claims`, body, headers: from(), ...more });
const cold = (n: number, more: object = {}): Sent => claims('rent-cold', { payoutWallet: WALLET, leaseId: idOf(n), report: REPORT, ...more });
const fault = (n: number, more: object = {}): Sent => claims('weekly-fault', { payoutWallet: WALLET, leaseId: idOf(n), report: REPORT, ...more });
const paidFor = (n: number, more: object = {}): Sent => claims('paid-inference', { payoutWallet: WALLET, leaseId: idOf(n), txHash: TX, ...more });
const withHomes = (leases: Opened[], files: Files = {}, o: Omit<NonNullable<Parameters<typeof both>[0]>, 'files'> = {}): Promise<Town> => both({ ...o, files: (it) => homes(it, leases, { [BOUNTY_CLAIMS_FILE]: '', ...files }) });
const inFile = (it: Town, door = 1): BountyClaim[] => { const file = join(it.doors[door]!.dataDir, BOUNTY_CLAIMS_FILE); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as BountyClaim) : []; };
/** A home that was paid all week. */
const week = (more: Opened['more'] = {}): Opened => ({ ticks: 200, more: { createdAt: START - DAY, paidThrough: START + 7 * DAY, ...more } });
const claimOf = (n: number, more: Partial<BountyClaim> = {}): BountyClaim => ({ claimId: hash(`claim ${n}`).slice(0, 32), bountyId: 'rent-cold', state: 'pending', payoutWallet: walletOf(n), leaseId: idOf(900 + n), tokenHash: hash(`token ${n}`), createdAt: START + n, updatedAt: START + n, ...more });
const ofWeek = (n: number, more: Partial<BountyClaim> = {}): BountyClaim => claimOf(n, { bountyId: 'weekly-fault', period: 1, periodStart: START, payMicro: '3000000', homeId: homeOf(900 + n), report: `Fault ${n}`, ...more });
const errorOf = ({ status, body }: { status: number; body: string }): string => `${status} ${(JSON.parse(body) as { error?: string }).error ?? ''}`;

test('the board, a claim for each bounty, and what its owner reads of it: nothing of a claim is on the board or in the log', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }, { ticks: 168 }, { ticks: 1, more: { homeId: undefined, payer: RENTER.address } }, { ticks: 1 }, week()], { [RESIDENTS_FILE]: JSON.stringify([{ homeId: homeOf(3), leaseId: idOf(3), web: 'https://a.example', category: 'data', wallet: walletOf(1), listedAt: 1, selfPaidHours: 0 }]) });
  const own = (which: string, token = `$token${which}`): Sent => get(`/v1/bounty-claims/$id${which}`, { 'x-claim-token': token });
  await sameAnswers(it, [
    BOARD, { ...cold(0, { payoutWallet: RENTER.address, more: 1 }), keep: { ida: 'claimId', tokena: 'claimToken' } }, BOARD,
    { ...claims('watch-door', { payoutWallet: WALLET, leaseId: idOf(1), url: `HTTPS://H${homeOf(1)}.a.example/a b/../log?x#y` }), keep: { idb: 'claimId', tokenb: 'claimToken' } },
    { ...paidFor(2, { txHash: `0x${'EE'.repeat(32)}` }), keep: { idc: 'claimId', tokenc: 'claimToken' } },
    { ...claims('list-and-sell', { payoutWallet: WALLET, leaseId: idOf(3), txHash: `0x${'ef'.repeat(32)}` }), keep: { idd: 'claimId', tokend: 'claimToken' } },
    { ...fault(4, { report: `And ${REPORT}` }), keep: { ide: 'claimId', tokene: 'claimToken' } }, BOARD,
    ...['a', 'b', 'c', 'd', 'e'].map((n) => own(n)), own('a', '$tokenb'), own('a', ''), own('a', 'x'.repeat(5000)), get('/v1/bounty-claims/$ida'), get(`/v1/bounty-claims/${'a'.repeat(32)}`), get('/v1/bounty-claims/%zz'), { method: 'POST', path: '/v1/bounties', body: {} }, get('/v1/bounties/rent-cold/claims'), { ...BOARD, path: '/V1/Bounties/?a=b' },
    claims('nope', {}), claims('network-week', {}), claims('Rent-Cold', {}), claims('%zz', {}),
  ]);
  assert.equal(inFile(it).length, 5);
  const said = it.doors[1]!.said!() + (await tell(it, 1, BOARD)).body + readFileSync(join(it.doors[1]!.dataDir, 'requests.jsonl'), 'utf8');
  assert.deepEqual([idOf(0), WALLET, RENTER.address, 'no hint about', 'a.example/log', homeOf(1)].filter((word) => said.includes(word)), []);
});

test('who can\'t claim: each check of the lease in its turn', { skip, timeout: 300_000 }, async () => {
  const old = START - HOUR;
  const it = await withHomes([
    { ticks: 1 }, { ticks: 1, more: { createdAt: old } }, { ticks: 1, more: { payer: undefined } }, { ticks: 1, more: { payer: FUND_ADDRESS } }, { ticks: 1, more: { payer: BILLER_ADDRESS } }, { ticks: 1, more: { payer: POOR.address } }, { ticks: 1, more: { homeId: undefined } },
    // Homes that were here before: that of 7 has another lease, 8, and 9 has 167 hours in two leases and more before the start.
    { ticks: 1 }, { ticks: 1, more: { homeId: homeOf(7), createdAt: old } }, { ticks: 100 }, { ticks: 67, more: { homeId: homeOf(9) } }, { ticks: 50, more: { homeId: homeOf(9), createdAt: old } }, { ticks: 1 }, { ticks: 1, more: { createdAt: START } },
  ], { [RESIDENTS_FILE]: JSON.stringify([{ homeId: homeOf(12), leaseId: idOf(12), web: 'https://a.example', category: 'data', wallet: FUND_ADDRESS.toLowerCase(), listedAt: 1, selfPaidHours: 0 }]) }, { settings: { CHARTER_FIRST_PARTY_PAYERS: POOR.address } });
  const watch = (n: number): Sent => claims('watch-door', { payoutWallet: WALLET, leaseId: idOf(n), url: 'https://a.example/log' });
  const sells = (n: number): Sent => claims('list-and-sell', { payoutWallet: WALLET, leaseId: idOf(n), txHash: TX });
  await sameAnswers(it, [
    cold(99), cold(1), cold(2), cold(3, { payoutWallet: FUND_ADDRESS }), cold(3), cold(4), cold(5), cold(0, { payoutWallet: walletOf(1) }), cold(6), cold(7), watch(0), watch(9), watch(6), sells(0), sells(12), sells(6), paidFor(1),
    // Now those that have a place, and then have it.
    cold(13), cold(13), cold(0), paidFor(6), paidFor(6), paidFor(0, { txHash: `0x${'aa'.repeat(32)}` }), fault(0), fault(99), fault(2), fault(3), fault(6), fault(0, { payoutWallet: walletOf(1) }), BOARD,
  ]);
  assert.equal(errorOf(await tell(it, 1, watch(9))), '422 not_yet');
  const sold = await withHomes([{ ticks: 1 }, { ticks: 1, more: { payer: walletOf(1) } }], { [RESIDENTS_FILE]: JSON.stringify([{ homeId: homeOf(1), leaseId: idOf(1), web: 'https://a.example', category: 'data', wallet: walletOf(2), listedAt: 1, selfPaidHours: 0 }]) });
  await sameAnswers(sold, [paidFor(0), claims('list-and-sell', { payoutWallet: walletOf(1), leaseId: idOf(1), txHash: TX }), BOARD]);
});

test('what a claim has to say: its form, for each member at its limits', { skip, timeout: 600_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }, { ticks: 1, more: { payer: walletOf(1) } }]);
  const [ok, web] = [{ payoutWallet: WALLET, leaseId: idOf(0) }, 'https://a.example/'];
  // The lease is not known, so that whoever has the right form is told that.
  const [unknown, x200] = [{ payoutWallet: WALLET, leaseId: 'f'.repeat(32) }, 'x'.repeat(200)];
  const reports: unknown[] = [undefined, null, 5, 'x'.repeat(199), x200, `${'x'.repeat(199)} `, `\u00a0\ufeff${'x'.repeat(199)}\u2029`, `\u0085${'x'.repeat(199)}`, '\u{1f600}'.repeat(100), `${'\u{1f600}'.repeat(99)}x`, 'x'.repeat(8000), 'x'.repeat(8001), '\u{1f600}'.repeat(4000), `${'\u{1f600}'.repeat(4000)}x`, `${x200}\ud800`, `\udc00\ud800${x200}`, [x200]];
  const urls: unknown[] = [undefined, 5, '', 'a.example', 'http://a.example/', web, `${web}${'a'.repeat(200 - web.length)}`, `${web}${'a'.repeat(201 - web.length)}`, `${web}${'\u00e9'.repeat(30)}`, `${web}${'\u00e9'.repeat(31)}`, 'https://u@a.example/', 'https://:p@a.example/', 'https://:@a.example/', 'https://a.example', ' https://a.example/ ', `https://a.example/${' '.repeat(190)}`, 'javascript:alert(1)', 'https:///a.example', 'https://[::1]/', 'https://1/', [web], `${web}\ud800`];
  const txs: unknown[] = [undefined, 5, '', TX, TX.toUpperCase(), `0x${'EE'.repeat(32)}`, TX.slice(1), `${TX}0`, TX.slice(0, -1), `${TX.slice(0, -1)}g`, `${TX}\n`];
  await sameAnswers(it, [
    ...[undefined, '[]', 'null', '5', '"x"', '{}'].map((body) => claims('rent-cold', body)),
    ...[undefined, 5, WALLET.slice(1), `${WALLET}0`, `0X${WALLET.slice(2)}`, `${WALLET}\n`, [WALLET]].map((payoutWallet) => cold(0, { payoutWallet })),
    ...[undefined, 5, idOf(0).toUpperCase(), idOf(0).slice(1), `${idOf(0)}\n`, `${idOf(0)}0`, [idOf(0)]].map((leaseId) => cold(0, { leaseId })),
    ...reports.map((report) => claims('rent-cold', { ...unknown, report })), ...urls.map((url) => claims('watch-door', { ...unknown, url })), ...txs.map((txHash) => claims('paid-inference', { ...unknown, txHash })),
    claims('rent-cold', `{"payoutWallet":"x","payoutWallet":"${WALLET}","leaseId":"${idOf(0)}","report":"${x200}"}`), claims('rent-cold', { ...ok, payoutWallet: walletOf(1), leaseId: idOf(1), report: `<b>\u2028"\\\n${x200}`, url: 5, txHash: 5 }), BOARD,
  ]);
  assert.equal(inFile(it).length, 2);
});

test('the bounty that comes back each week: the hours of the week, one claim for a wallet and a home, and the places of a week', { skip, timeout: 300_000 }, async () => {
  const both2 = `weekly-fault@${iso(START)},network-week@${iso(START)}`;
  const slept = week({ slept: true, payer: walletOf(5), ticksPaidByRenter: 300 });
  const settled = (n: number, hours: number): object[] => Array.from({ length: hours }, (_, i) => ({ leaseId: idOf(n), tx: `0x${hash(`${n} ${i}`)}`, at: START + i * HOUR }));
  const it = await withHomes([
    week(), week({ payer: walletOf(1) }), { ticks: 100, more: { createdAt: START, paidThrough: START + 100 * HOUR } }, week({ homeId: homeOf(0) }), week({ homeId: homeOf(0), payer: walletOf(2) }), slept, { ...slept, more: { ...slept.more, payer: walletOf(6) } }, week({ payer: walletOf(7) }),
  ], { 'tick-txs.jsonl': `${lines([...settled(5, 143), ...settled(5, 2), ...settled(6, 144)])}{"leaseId":"${idOf(5)}","tx` }, { settings: { CHARTER_RECURRING_BOUNTIES: both2 } });
  const by = (n: number, k: number, more: object = {}): Sent => fault(n, { payoutWallet: walletOf(k), ...more });
  const logs = (n: number, k: number, url: string): Sent => claims('network-week', { payoutWallet: walletOf(k), leaseId: idOf(n), url });
  await sameAnswers(it, [
    BOARD, fault(0, { report: 'short' }), fault(2), by(5, 5), { ...by(6, 6), keep: { id: 'claimId', token: 'claimToken' } }, BOARD, get('/v1/bounty-claims/$id', { 'x-claim-token': '$token' }), by(6, 6), fault(0), fault(0, { report: `  ${REPORT.toUpperCase()}` }), by(4, 2),
    ...[`https://h${homeOf(1)}.a.example/w.json`, `https://h${homeOf(7)}/w.json`, 'https://a.example/w.json', `https://x.h${homeOf(7)}.a.example/`, `https://H${homeOf(7).toUpperCase()}.A.example:8443/w.json?a#b`].map((url) => logs(7, 7, url)),
    logs(7, 7, `https://h${homeOf(7)}.a.example/2`), logs(1, 1, `https://h${homeOf(1)}.a.example/w.json`), logs(6, 6, `https://h${homeOf(6)}.a.example/w.json`), BOARD, paidFor(0),
  ]);
  const { claimsCountFor, status } = JSON.parse((await tell(it, 1, BOARD)).body).bounties[5];
  assert.deepEqual([status, claimsCountFor.placesLeft, inFile(it).length], ['full', 0, 3]);
});

test('a week whose places, money or proof are gone, as claims in the file have it', { skip, timeout: 600_000 }, async () => {
  const report = 'One fault  in the\u00a0Documents. '.repeat(10);
  const cases: [string, BountyClaim[]][] = [
    ['201 ', [ofWeek(1, { state: 'rejected', payoutWallet: WALLET, reason: 'no' })]], ['201 ', [ofWeek(1, { periodStart: START - 7 * DAY })]], ['409 period_full', [ofWeek(1, { periodStart: START - 7 * DAY + 1 })]], ['409 period_full', [ofWeek(1, { state: 'paid', payoutTx: TX })]],
    ['409 already_claimed', [ofWeek(1, { homeId: homeOf(0) })]], ['409 already_claimed', [ofWeek(1, { payoutWallet: WALLET, periodStart: START + DAY })]],
    ['409 cap_reached', [ofWeek(1, { periodStart: START - 7 * DAY, payMicro: '9000001' })]], ['201 ', [ofWeek(1, { periodStart: START - 7 * DAY, payMicro: '9000000' })]], ['409 cap_reached', [ofWeek(1, { periodStart: START - 7 * DAY, state: 'paid', payoutTx: TX, payMicro: '12000000' })]],
    ['409 closed', [1, 2, 3, 4].map((n) => ofWeek(n, { periodStart: START - 7 * n * DAY, payMicro: '1' }))], ['409 closed', [1, 2, 3, 4].map((n) => ofWeek(n, { ...(n === 1 ? { periodStart: undefined } : { periodStart: START - 7 * n * DAY }), payMicro: '1' }))],
    ['409 proof_already_used', [claimOf(1, { report: ` ${report.toUpperCase().replaceAll(' ', '\n\t')}` })]], ['201 ', [claimOf(1, { state: 'rejected', report })]],
  ];
  for (const [wanted, all] of cases) {
    const it = await withHomes([week()], { [BOUNTY_CLAIMS_FILE]: lines(all) });
    await sameAnswers(it, [BOARD, fault(0, { report }), BOARD]);
    const status = [inFile(it).length - all.length === 1 ? '201 ' : errorOf(await tell(it, 1, fault(0, { report })))];
    assert.deepEqual(status, [wanted]);
  }
});

test('before the bounties open, after they close, and in a door that has none', { skip, timeout: 600_000 }, async () => {
  const now = Math.floor(Date.now() / DAY) * DAY;
  const all = [BOARD, cold(0, { payoutWallet: 5 }), cold(0), fault(0, { payoutWallet: 5 }), fault(0), claims('network-week', {}), get(`/v1/bounty-claims/${'a'.repeat(32)}`)];
  const of = (opens: string, again: string): Promise<Town> => withHomes([week()], {}, { settings: { CHARTER_BOUNTIES_OPEN_AT: opens, CHARTER_RECURRING_BOUNTIES: again } });
  for (const [opens, again] of [[now + DAY, `weekly-fault@${iso(now + DAY)}`], [now - 31 * DAY, `network-week@${iso(now - 31 * DAY)},weekly-fault@${iso(now - 24 * DAY)}`], [now - 30 * DAY, ''], [now - 9 * DAY, `weekly-fault@${iso(now - 9 * DAY)}`]] as const) await sameAnswers(await of(iso(opens), again), all);
  await sameAnswers(await of('', ''), [...all, { method: 'PUT', path: '/v1/bounties/rent-cold/claims', body: {} }]);
});

test('a door that has no bounties counts nothing that is asked of them: the client has as many other reads as before', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([week()], {}, { settings: { CHARTER_BOUNTIES_OPEN_AT: '', CHARTER_RECURRING_BOUNTIES: '' } });
  const headers = { 'x-forwarded-for': '10.77.0.1' };
  const reads = [`/v1/bounties`, `/v1/bounty-claims/${'a'.repeat(32)}`].flatMap((path) => Array.from({ length: 61 }, () => get(path, headers)));
  await sameAnswers(it, [...reads, get(`/v1/leases/${idOf(0)}`, headers)]);
  // 20 claims in an hour are the most where there are bounties.
  await sameAnswers(it, Array.from({ length: 21 }, () => ({ method: 'POST', path: '/v1/bounties/a/claims', headers, body: {} })));
});

test('20 claims of one address in an hour, whatever they say, and 120 reads in a minute', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }]);
  const one = { headers: { 'x-forwarded-for': '10.200.0.1' } };
  await sameAnswers(it, [...Array.from({ length: 21 }, (_, i) => claims(i % 2 ? 'nope' : 'rent-cold', {}, one)), cold(0), ...Array.from({ length: 121 }, (_, i) => ({ ...(i % 2 ? BOARD : get('/v1/bounty-claims/a')), ...one })), BOARD]);
});

test('what the operator\'s command says of a claim is what the next request finds, and a place that it gives back is free', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes([{ ticks: 1 }, { ticks: 1, more: { payer: walletOf(1) } }]);
  const command = (...args: string[]): void => { for (const [door, { dataDir }] of it.doors.entries()) assert.equal(bountiesCommand([args[0]!, inFile(it, door).at(-1)!.claimId, ...args.slice(1)], { CHARTER_DATA_DIR: dataDir }, Date.now, () => {}), 0); };
  const own = get('/v1/bounty-claims/$id', { 'x-claim-token': '$token' });
  const keep = { id: 'claimId', token: 'claimToken' };
  await sameAnswers(it, [paidFor(0), { ...cold(0), keep }]);
  command('reject', 'no commands named');
  await sameAnswers(it, [BOARD, { ...cold(0), keep }, own]);
  command('paid', `0x${'ab'.repeat(32)}`);
  await sameAnswers(it, [BOARD, cold(0), { ...paidFor(1, { payoutWallet: walletOf(1), txHash: `0x${'cd'.repeat(32)}` }), keep }]);
  // The payment of a claim that was turned down may be shown again.
  command('reject', 'not this one');
  await sameAnswers(it, [{ ...paidFor(1, { payoutWallet: walletOf(1), txHash: `0x${'cd'.repeat(32)}` }), keep }]);
  command('paid', `0x${'ac'.repeat(32)}`);
  await sameAnswers(it, [BOARD, paidFor(1, { payoutWallet: walletOf(1), txHash: `0x${'ce'.repeat(32)}` })]);
  const { bounties } = JSON.parse((await tell(it, 1, BOARD)).body);
  assert.deepEqual([bounties[0].slotsLeft, bounties[2].status, bounties[2].payoutTx, inFile(it).filter(({ state }) => state === 'paid').length], [slotsOf(BOUNTIES[0]!) - 1, 'taken', `0x${'ac'.repeat(32)}`, 2]);
});

test('a bounty with several places: each is given and paid until none is left, and the next one is told so', { skip, timeout: 300_000 }, async () => {
  const several = BOUNTIES.filter((bounty) => slotsOf(bounty) > 1);
  assert.deepEqual(several.map(({ id, slots }) => [id, slots]), [['rent-cold', 5], ['watch-door', 2]]);
  for (const { id } of several) {
    const slots = slotsOf(BOUNTIES.find((bounty) => bounty.id === id)!);
    const it = await withHomes(Array.from({ length: slots + 1 }, (_, n) => ({ ticks: 168, more: { payer: walletOf(n) } })));
    const claim = (n: number): Sent => claims(id, { payoutWallet: walletOf(n), leaseId: idOf(n), report: `${n}: ${REPORT}`, url: `https://h${homeOf(n)}.a.example/log` });
    const shown = async (door: number): Promise<{ status: string; slots: number; slotsLeft: number }> => (JSON.parse((await tell(it, door, BOARD)).body) as { bounties: { id: string; status: string; slots: number; slotsLeft: number }[] }).bounties.find((bounty) => bounty.id === id)!;
    for (let n = 0; n < slots; n++) {
      await sameAnswers(it, [BOARD, claim(n)]);
      for (const [door, { dataDir }] of it.doors.entries()) {
        const { status, slotsLeft } = await shown(door);
        assert.deepEqual([status, slotsLeft], ['open', slots - n], `${id} at door ${door}`);
        assert.equal(bountiesCommand(['paid', inFile(it, door).at(-1)!.claimId, `0x${hash(`payout ${n}`)}`], { CHARTER_DATA_DIR: dataDir }, Date.now, () => {}), 0);
      }
    }
    await sameAnswers(it, [BOARD, claim(slots), BOARD]);
    for (const door of [0, 1]) {
      const { status, slotsLeft } = await shown(door);
      assert.deepEqual([status, slotsLeft, new Set(inFile(it, door).map(({ claimId }) => claimId)).size, errorOf(await tell(it, door, claim(slots)))], ['taken', 0, slots, '409 taken'], `${id} at door ${door}`);
    }
  }
});

test('claims while the command writes: no line is lost, joined or torn, and no claim is judged on what was before', { skip, timeout: 300_000 }, async () => {
  const it = await withHomes(Array.from({ length: 40 }, (_, n) => ({ ticks: 1, more: { payer: walletOf(n) } })), { [BOUNTY_CLAIMS_FILE]: lines(Array.from({ length: 20 }, (_, n) => claimOf(n + 100))) }, { doors: ['rattle'] });
  const beside = new BountyStore(join(it.doors[0]!.dataDir, BOUNTY_CLAIMS_FILE), Date.now);
  let rejected = 0;
  const asked = Promise.all(Array.from({ length: 40 }, async (_, n) => { await new Promise((done) => setTimeout(done, n * 10)); return tell(it, 0, cold(n, { payoutWallet: walletOf(n) })); }));
  for (const { claimId } of beside.all()) { beside.reject(claimId, 'x'.repeat(500)); rejected++; await new Promise((done) => setTimeout(done, 15)); }
  const said = (await asked).map(errorOf);
  const [taken, full] = ['201 ', '503 full'].map((word) => said.filter((it) => it === word).length);
  assert.equal(taken! + full!, 40, JSON.stringify(said));
  const all = inFile(it, 0);
  // 20 that were there, 20 that were rejected, and each that was taken, a line for each.
  assert.deepEqual([rejected, all.length, new Set(all.map(({ claimId }) => claimId)).size], [20, 40 + taken!, 20 + taken!]);
  assert.ok(taken! > 0 && taken! <= 20);
});

test('50 at once for one place, or with one lease, or with one proof, are given what they would be one after the other', { skip, timeout: 600_000 }, async () => {
  const many = <T>(f: (n: number) => T): T[] => Array.from({ length: 50 }, (_, n) => f(n));
  const it = await withHomes([week({ createdAt: START }), ...many((n) => week({ createdAt: START, payer: walletOf(n) }))]);
  const by = (n: number): object => ({ payoutWallet: walletOf(n), leaseId: idOf(n + 1) });
  for (const [all, wanted] of [
    [many((n) => paidFor(0, { txHash: `0x${hash(`tx ${n}`)}` })), { '201 ': 1, '409 already_claimed': 49 }],
    [many((n) => paidFor(0, { ...by(n), txHash: TX })), { '201 ': 1, '409 tx_already_used': 49 }],
    [many((n) => cold(0, by(n))), { '201 ': 20, '503 full': 30 }],
    [many((n) => fault(0, { ...by(n), report: `${n} ${REPORT}` })), { '201 ': 1, '409 period_full': 49 }],
  ] as const) {
    const counted = (said: string[]): Record<string, number> => { const out: Record<string, number> = {}; for (const one of said.sort()) out[one] = (out[one] ?? 0) + 1; return out; };
    const theirs: string[] = [];
    for (const one of all) theirs.push(errorOf(await tell(it, 0, one)));
    assert.deepEqual([counted(theirs), counted((await Promise.all(all.map((one) => tell(it, 1, one)))).map(errorOf))], [wanted, wanted]);
  }
  const [a, b] = [0, 1].map((door) => inFile(it, door).map(({ bountyId, state, period }) => `${bountyId} ${state} ${period}`).sort());
  assert.deepEqual(a, b);
});

test('claims that can\'t be read are a 500 and never an empty board', { skip, timeout: 120_000 }, async () => {
  const it = await withHomes([week()], { [BOUNTY_CLAIMS_FILE]: lines([ofWeek(1)]) });
  const files = it.doors.map(({ dataDir }) => join(dataDir, BOUNTY_CLAIMS_FILE));
  await sameAnswers(it, [BOARD]);
  for (const file of files) { renameSync(file, `${file}.away`); mkdirSync(file); }
  const asked = [BOARD, fault(0), cold(0), get('/v1/bounty-claims/a')];
  for (const door of [0, 1]) for (const one of asked) assert.equal((await tell(it, door, { ...one, headers: { ...one.headers, ...from() } })).status, 500);
  for (const file of files) { rmdirSync(file); renameSync(`${file}.away`, file); }
  await sameAnswers(it, [BOARD, fault(0)]);
});

test('a claim in the file whose pay is no number counts as all that its bounty may pay', { skip, timeout: 120_000 }, async () => {
  const it = await withHomes([week()], { [BOUNTY_CLAIMS_FILE]: lines([ofWeek(1, { periodStart: START - 7 * DAY, payMicro: 'x' })]) });
  const said = await Promise.all([0, 1].map(async (door) => { return (await tell(it, door, { ...BOARD, headers: from() })).status; }));
  assert.deepEqual(said, [500, 200]);
  assert.equal(errorOf(await tell(it, 1, fault(0))), '409 cap_reached');
});

test('the hours of a week, its places, limits and proofs, for 100,000 made histories as the functions of the other door judge them', { skip, timeout: 900_000 }, async (t) => {
  const seed = Number(process.env.SEED ?? Date.now() % 1e9);
  t.diagnostic(`SEED=${seed}`);
  const n = seeded(seed);
  const pick = <T>(all: readonly T[]): T => all[n(all.length)]!;
  const T0 = Date.parse('2027-01-04T00:00:00Z');
  const near = (at: number): number => at + pick([-1, 0, 1, 0, n(2 * DAY) - DAY]);
  const leaseOf = (i: number): Record<string, unknown> => {
    const interval = pick([3600, 3600, 3600, 60, 86_400]);
    const ticks = pick([0, 1, 2, 24, 143, 144, 168, 200, n(400)]);
    const createdAt = near(T0 + pick([-10, -7, -1, 0, 0, 1, 5, 7, 8]) * DAY);
    return {
      leaseId: hash(`lease ${i}`).slice(0, 32), offerId: 'a:o', ticksPaidByRenter: ticks, ticksPaidToHost: ticks, losses: '0', stopped: false, createdAt, nextIndex: ticks, hostReads: 0, homeId: pick([homeOf(0), homeOf(0), homeOf(0), homeOf(1), undefined]), payer: pick([WALLET, WALLET, WALLET, RENTER.address, walletOf(1), undefined]),
      offer: { id: 'o', hostId: 'a'.repeat(64), url: 'https://a.example', payTo: walletOf(9), cpu: 1, memoryMiB: 512, intervalSeconds: interval, firstTickGraceSeconds: 90, tickPrice: '1000', openPrice: '0', statusPrice: '0', images: [], hiddenHost: false, hiddenEgress: true, expiresAt: 9_999_999_999_000 },
      ...(n(3) ? { paidThrough: near(createdAt + ticks * interval * 1000) } : {}), ...(n(4) ? {} : { slept: true }),
    };
  };
  const REPORTS = ['One  two', ' one two\n', 'ONE\u00a0TWO', 'one\u0085two', '\u0130 one', 'i\u0307 ONE', '\u03a3\u03a3', '\u03c3\u03c2', '\u03c3\u03c3', 'three', '\u1e9e', '\u00df', '\ufeffthree\u2028'];
  const URLS = ['https://h1.x.test/log.json', 'https://h1.x.test/log.json?week=2', 'https://h1.x.test/log.json#a?b', 'https://h1.x.test/Log.json', 'https://h1.x.test:8443/log.json', 'https://h1.x.test/'];
  const made = (b: Bounty): BountyClaim[] => Array.from({ length: n(7) }, (_, i) => {
    const state = pick(['pending', 'paid', 'paid', 'rejected'] as const);
    const start = near(T0 + 7 * DAY * (n(6) - 1));
    return JSON.parse(JSON.stringify(claimOf(i, {
      bountyId: b.id, state, createdAt: T0 + n(3), payoutWallet: walletOf(n(4)), report: pick([undefined, ...REPORTS]), url: pick([undefined, ...URLS]), txHash: pick([undefined, `0x${hash(String(n(3)))}`]), ...(state === 'paid' ? { payoutTx: pick([`0x${hash(`payout ${i}`)}`, `0x${hash(`payout ${i}`)}`, '', undefined]) } : {}),
      ...(b.recurring ? { period: pick([1, 2, 3, 4]), periodStart: n(9) ? pick([start, T0 + 7 * DAY * n(4)]) : undefined, payMicro: pick(['3000000', '3000000', '1', '12345678', undefined]), homeId: pick([homeOf(0), homeOf(1), homeOf(2), undefined]) } : {}),
    })));
  });
  let count = 0;
  for (let round = 0; round < 1000; round++) {
    const plain = pick([...BOUNTIES, ...RECURRING_BOUNTIES, ...RECURRING_BOUNTIES, ...RECURRING_BOUNTIES]);
    const b = plain.recurring ? { ...plain, payMicro: pick([plain.payMicro, '1234567']), recurring: { ...plain.recurring, periodDays: pick([7, 7, 1, 30]), takersPerPeriod: pick([1, 2, 3]), maxPeriods: pick([1, 4, 4, 12]), capMicro: pick([plain.recurring.capMicro, '8999999', '9000000', '99000000', '1']), claimGraceHours: pick([48, 1, 24]) } } as RecurringBounty : plain;
    const all = made(b);
    const store = { paidFor: () => all.filter(({ state }) => state === 'paid').sort((x, y) => x.createdAt - y.createdAt), forBounty: () => all } as unknown as BountyStore;
    const questions: unknown[][] = [];
    const wanted: unknown[] = [];
    for (let i = 0; i < 100; i++) {
      count++;
      const proof = { report: pick([undefined, ...REPORTS]), url: pick([undefined, ...URLS]), txHash: pick([undefined, `0x${hash(String(n(4)))}`]) };
      if (n(8) === 0) { questions.push(['reused', proof.report ?? null, proof.url ?? null, proof.txHash ?? null]); wanted.push(proofReused(all.filter(({ state }) => state !== 'rejected'), JSON.parse(JSON.stringify(proof)))); continue; }
      if (!b.recurring || n(3) === 0) {
        if (!b.recurring && n(2)) { const now = near(T0 + pick([0, 0, 15, 30]) * DAY); questions.push(['once', T0, now]); wanted.push(publicBounty(store, b, T0, now)); continue; }
        const leases = Array.from({ length: n(5) }, (_, k) => leaseOf(k));
        const [a, z] = [near(T0), near(T0 + pick([0, 1, 7]) * DAY)];
        const settled = leases.map(({ leaseId }) => [leaseId, pick([0, 1, 24, 144, n(300)])] as [string, number]);
        questions.push(['hours', leases, homeOf(0), WALLET, a, z, settled]);
        wanted.push(paidHoursBetween(leases as unknown as DoorLease[], homeOf(0), WALLET, a, z, (id) => settled.find(([one]) => one === id)![1]));
        continue;
      }
      const again = b as RecurringBounty;
      const now = near(T0 + pick([0, 0, 1, 7, 7, 9, 9, 14, 21, 28, 30, 45, 90]) * DAY);
      const what = pick(['again', 'period', 'next', 'place']);
      if (what === 'place') {
        const [period, periodStart, payoutWallet, homeId] = [pick([1, 2, 4, 5, 13]), near(T0 + 7 * DAY * n(5)), walletOf(n(5)), homeOf(n(4))];
        questions.push(['place', period, periodStart, payoutWallet, homeId]);
        wanted.push(recurringRefusal(again, all.filter(({ state }) => state !== 'rejected'), { period, periodStart, payoutWallet, homeId }) ?? null);
        continue;
      }
      questions.push([what, T0, now]);
      const period = claimPeriod(again, T0, now);
      wanted.push(what === 'again' ? publicRecurring(all, again, T0, now) : what === 'next' ? nextPeriodOpensAt(all, again, T0, now) : period ? [period.period, period.periodStart] : null);
    }
    const said = await askJson('e', [b, all, ...questions]) as unknown[];
    assert.ok(Array.isArray(said), JSON.stringify(said));
    const off = questions.findIndex((_, i) => JSON.stringify(said[i]) !== JSON.stringify(wanted[i]));
    assert.equal(off, -1, `${JSON.stringify(b)} ${JSON.stringify(all)}\n${JSON.stringify(questions[off])}:\n${JSON.stringify(said[off])}\n${JSON.stringify(wanted[off])}`);
  }
  assert.equal(count, 100_000);
});
