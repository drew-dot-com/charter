// The other records of the door in Rattle (rattle/door/src/stores/), against the stores in TypeScript.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AllowanceStore, type AllowanceState } from '../door/allowances.js';
import { bountiesCommand, BountyStore } from '../door/bounties.js';
import { GrantStore, readFundPublic, type GrantState } from '../door/grants.js';
import { OptinCodes, optinCodeOf, optinHash } from '../door/optin-codes.js';
import { bookLeftOver, EventLog, logged } from '../door/keys/events.js';
import type { KeyEvents } from '../door/pay/books.js';
import { PayoutLog } from '../door/referral-payouts.js';
import { ReferralStore } from '../door/referrals.js';
import { residentsCommand, ResidentStore, type ResidentListing } from '../door/residents.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { webCommand, WebBlocks } from '../door/web-blocks.js';
import { Asker } from './ask.js';
import { EARLIER } from './earlier-forms.js';
import { ran } from './programs.js';

const skip = coreRunsHere();
const noStrace = !process.env.PATH?.split(':').some((at) => existsSync(join(at, 'strace'))) && 'there is no strace in PATH';
const SMALL_DISK = process.env.RATTLE_SMALL_DISK;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 27, 9);
const [GRANTS, ALLOWANCES, CLAIMS, REFERRALS, RESIDENTS, BLOCKS, CODES] = ['grants.jsonl', 'allowances.jsonl', 'bounty-claims.jsonl', 'referrals.json', 'residents.json', 'web-blocks.json', 'optin-codes.jsonl'];

type Below = (n: number) => number;
type Step = [name: string, ...args: unknown[]];

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const id = (kind: string, i: number): string => hash(`${kind} ${i}`).slice(0, 32);
const home = (i: number): string => hash(`home ${i}`).slice(0, 16);
const WALLETS = Array.from({ length: 5 }, (_, i) => `0x${hash(`wallet ${i}`).slice(0, 40)}`);
const TX = `0x${hash('tx')}`;
const LATER = { a: [1, null, 'é', 1.5, 1e21, { b: false }], $bigint: 'x' };
const pick = <T>(below: Below, from: readonly T[]): T => from[below(from.length)]!;
const some = <T extends object>(below: Below, it: T): T | object => (below(2) ? it : {});
const upper = (address: string): string => address.toUpperCase().replace('X', 'x');
/** Without what is undefined, and with a bigint as a text. */
const json = (v: unknown): any => (v === undefined ? null : JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x))));
const lines = (list: unknown[]): string => list.map((it) => `${JSON.stringify(it)}\n`).join('');
const readLines = (dir: string, name: string): any[] => readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line.trim() !== '').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
const all = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, statSync(join(dir, name)).isDirectory() ? 'a folder' : readFileSync(join(dir, name), 'utf8')]));

function folder(t: TestContext, under = tmpdir()): string {
  const dir = mkdtempSync(join(under, 'door-stores-'));
  t.after(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function opened(t: TestContext, dir: string, notes: string[] = [], before: string[] = []): Promise<Asker> {
  // Long enough beside the tests of the host, which keep the disk busy.
  const it = new Asker(240_000, before);
  t.after(() => it.stop());
  assert.deepEqual(await it.ask('b', [dir, 100, NOW]), notes);
  return it;
}

const step = (door: Asker, store: string, ...steps: Step[]): Promise<any> => door.ask('T', [store, steps]);
const ask = (door: Asker, store: string, ...question: unknown[]): Promise<any> => door.ask('t', [store, ...question]);

// ---- Made-up records

const GRANT_STATES: GrantState[] = ['queued', 'declined', 'approved_waiting', 'active', 'completed', 'ended_early', 'stopped', 'expired'];
const ALLOWANCE_STATES: AllowanceState[] = ['waiting', 'approved', 'active', 'short', 'spent_for_period', 'stopping', 'refused', 'ended', 'expired'];
const signed = (account: string, salt: string): any => ({ signature: '0xabcd', chainId: 8453, permission: { account, spender: WALLETS[0], token: WALLETS[1], allowance: '9'.repeat(48), period: 2_592_000, start: 1, end: 2, salt, extraData: '0x' } });

const randomGrant = (below: Below, i: number): any => ({
  grantId: id('grant', i), state: pick(below, GRANT_STATES), name: `n${i}`, ...some(below, { link: 'https://a.example/' }), image: pick(below, ['charter-home', 'charter-hermes']), sshKeys: ['ssh-ed25519 AAAA'], homeId: home(below(20)),
  ...some(below, { pitch: 'é"\\\n' }), ...some(below, { foundVia: 'x' }), tokenHash: hash(`token ${i}`), createdAt: NOW - below(60 * DAY), ...some(below, { decidedAt: NOW, summary: 's', reason: 'r' }), ...some(below, { leaseId: id('lease', i) }),
  paidHours: below(720), renewedByGrantee: !below(2), updatedAt: NOW,
});
const randomAllowance = (below: Below, i: number): any => ({
  allowanceId: id('allowance', i), state: pick(below, ALLOWANCE_STATES), homeId: home(below(20)), sshKeys: ['ssh-ed25519 AAAA'], image: 'charter-home', tickMicro: '7000', tokenHash: hash(`token ${i}`), createdAt: NOW - below(20 * DAY), updatedAt: NOW, hoursPaid: below(99),
  ...some(below, { signed: { ...signed(pick(below, WALLETS), `0x${i}`), ...some(below, { permissionHash: TX }) }, account: WALLETS[2] }), ...some(below, { reason: 'r', endReason: 'cancelled' }), ...some(below, { remainingMicro: '9'.repeat(78), periodEndsAt: NOW, creditMicro: '5', lastPullTx: TX, leaseId: id('lease', i) }),
});
const randomClaim = (below: Below, i: number): any => ({
  claimId: id('claim', i), bountyId: pick(below, ['rent-cold', 'watch-door', 'weekly']), state: pick(below, ['pending', 'paid', 'rejected']), payoutWallet: pick(below, WALLETS), leaseId: id('lease', i), ...some(below, { report: 'é'.repeat(300) }), ...some(below, { url: 'https://a.example/' }), ...some(below, { txHash: TX }),
  tokenHash: hash(`token ${i}`), createdAt: NOW - below(5), updatedAt: NOW, ...some(below, { payoutTx: TX }), ...some(below, { reason: 'r' }), ...some(below, { period: 3, periodStart: NOW, payMicro: '5000000', homeId: home(1) }),
});
const randomReferrer = (below: Below): any => ({ earned: String(below(1e6)), paid: pick(below, ['0', '7', '9007199254740993']), hours: below(99), ...some(below, { held: 'open payout' }), ...some(below, { owedSince: NOW }), ...some(below, { lastPayoutId: id('payout', below(9)) }) });
const randomResident = (below: Below, i: number): ResidentListing => ({
  homeId: home(i), leaseId: id('lease', i), web: `https://h${home(i)}.a.example`, category: pick(below, ['inference', 'data', 'other']), wallet: pick(below, WALLETS), listedAt: NOW - below(DAY), selfPaidHours: below(99), ...some(below, { cardSeenAt: NOW }), ...some(below, { cardFailingSince: NOW - 1 }),
});

/** The first form of each kind of record, from the first commit that has it: without what came later. */
const first = {
  grant: { grantId: id('earlier', 0), state: 'queued', name: 'first', image: 'charter-home', sshKeys: ['k'], homeId: home(0), pitch: 'p', tokenHash: hash('token'), createdAt: NOW - 90 * DAY, paidHours: 0, renewedByGrantee: false, updatedAt: NOW },
  allowance: { allowanceId: id('earlier', 1), state: 'waiting', homeId: home(0), sshKeys: ['k'], image: 'charter-home', tickMicro: '7000', tokenHash: hash('token'), createdAt: NOW, updatedAt: NOW, hoursPaid: 0 },
  claim: { claimId: id('earlier', 2), bountyId: 'rent-cold', state: 'pending', payoutWallet: WALLETS[0], leaseId: id('lease', 0), report: 'r', tokenHash: hash('token'), createdAt: NOW, updatedAt: NOW },
};

const LINE_STORES = [
  { store: 'grants', file: GRANTS, first: first.grant, random: randomGrant, id: 'grantId', theirs: (dir: string): any => new GrantStore(join(dir, GRANTS), () => NOW), one: ['update', { summary: 'new' }] },
  { store: 'allowances', file: ALLOWANCES, first: first.allowance, random: randomAllowance, id: 'allowanceId', theirs: (dir: string): any => new AllowanceStore(join(dir, ALLOWANCES), () => NOW), one: ['update', { reason: 'new' }] },
  { store: 'bounties', file: CLAIMS, first: first.claim, random: randomClaim, id: 'claimId', theirs: (dir: string): any => new BountyStore(join(dir, CLAIMS), () => NOW), one: ['add'] },
] as const;

/** A step that adds a line to one of the three files. */
const adds = (store: string, at: string): Step => store === 'bounties'
  ? ['add', at, 'rent-cold', { payoutWallet: WALLETS[0], leaseId: id('lease', 1), report: 'x' }, 'token', null, NOW]
  : store === 'grants' ? ['add', at, home(1), { name: 'n', image: 'charter-home', sshKeys: ['k'], pitch: 'p' }, 'token', NOW] : ['add', at, home(1), ['k'], 'charter-home', '7000', 'token', NOW];

// ---- The tests

test('read and written back: grants, allowances and claims', { skip }, async (t) => {
  for (const it of LINE_STORES) {
    const below = seeded(61);
    const dir = folder(t);
    const records = [it.first, { later: LATER, ...it.random(below, 900), alsoLater: 1 }, ...Array.from({ length: 200 }, (_, i) => it.random(below, i))];
    // Some have an earlier line, some lines are no record, and the last is torn.
    const text = lines(records.slice(5, 30)) + 'x\n\n  \n5\nnull\n[]\n{"a":1}\n' + `{"${it.id}":5}\n` + lines(records) + JSON.stringify(it.random(below, 901)).slice(0, 60);
    writeFileSync(join(dir, it.file), text);
    const door = await opened(t, dir);
    // As in TypeScript the torn line is ended at the start.
    assert.equal(readFileSync(join(dir, it.file), 'utf8'), `${text}\n`);
    const theirs = it.theirs(dir);
    const want = json(theirs.all());
    assert.equal(want.length, 202, it.store);
    assert.deepEqual(await ask(door, it.store, 'all'), want);
    assert.deepEqual((await ask(door, it.store, 'get', records[1]![it.id as never])).later, json(LATER));
    // One is changed or added: one line more, which has what nobody knows too.
    const strange = records[1]![it.id as never] as string;
    const before = readLines(dir, it.file).length;
    if (it.one[0] === 'add') assert.deepEqual(await step(door, it.store, adds(it.store, id('new', 1))), [null]);
    else assert.deepEqual(await step(door, it.store, ['update', strange, it.one[1], NOW + 5]), [null]);
    const after = readLines(dir, it.file);
    assert.equal(after.length, before + 1);
    if (it.one[0] !== 'add') {
      assert.deepEqual([after.at(-1).later, after.at(-1).updatedAt], [json(LATER), NOW + 5]);
      // Each member stays where it was, and what is new comes last, as in an object of JavaScript.
      assert.deepEqual(Object.keys(after.at(-1)), Object.keys(json({ ...records[1], ...it.one[1] })));
    }
    assert.deepEqual(await ask(door, it.store, 'all'), json(it.theirs(dir).all()));
    // What TypeScript writes, Rattle reads.
    if (it.store !== 'bounties') it.theirs(dir).update(strange, it.one[1]);
    else it.theirs(dir).add('watch-door', { payoutWallet: WALLETS[1], leaseId: id('lease', 2) }, 'token');
    assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
    assert.deepEqual(await ask(door, it.store, 'all'), json(it.theirs(dir).all()));
  }
});

test('read and written back: referrals, residents, web blocks and codes', { skip }, async (t) => {
  const below = seeded(62);
  const dir = folder(t);
  const referrers = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`0x${hash(`r ${i}`).slice(0, 40)}`, { ...randomReferrer(below), ...(i === 7 ? { later: LATER } : {}) }]));
  const homes = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [home(i), pick(below, WALLETS)]));
  writeFileSync(join(dir, REFERRALS), JSON.stringify({ later: LATER, referrers, homes }, null, 2));
  const listed = [{ later: LATER, ...randomResident(below, 900) }, ...Array.from({ length: 200 }, (_, i) => randomResident(below, i)), { ...randomResident(below, 3), wallet: WALLETS[4] }];
  writeFileSync(join(dir, RESIDENTS), JSON.stringify(listed));
  writeFileSync(join(dir, BLOCKS), JSON.stringify([...Array.from({ length: 200 }, (_, i) => ({ homeId: home(i), blocked: !below(2), at: NOW, later: LATER })), { homeId: home(3), blocked: 'x', at: NOW }]));
  const kinds = ['lease', 'grant'] as const;
  writeFileSync(join(dir, CODES), `${lines(Array.from({ length: 200 }, (_, i) => ({ kind: kinds[i % 2], id: id('code', i), hash: hash(String(i)), later: LATER })))}x\n{"kind":5,"id":"x"}\n{"kind":"lease","id":"${id('code', 901)}`);
  const before = all(dir);
  const door = await opened(t, dir);
  const theirs = { referrals: new ReferralStore(join(dir, REFERRALS)), residents: new ResidentStore(join(dir, RESIDENTS)), blocks: new WebBlocks(join(dir, BLOCKS)) };
  assert.deepEqual((await ask(door, 'referrals', 'all')).map(({ later: _, ...it }: any) => it), json(theirs.referrals.all()));
  assert.equal(await ask(door, 'referrals', 'totalOwed'), String(theirs.referrals.totalOwed()));
  assert.deepEqual(await ask(door, 'residents', 'all'), json(theirs.residents.all()));
  for (let i = 0; i < 201; i++) {
    assert.equal(await ask(door, 'blocks', 'blocked', home(i)), theirs.blocks.blocked(home(i)));
    assert.equal(await ask(door, 'referrals', 'homeReferrer', home(i)), theirs.referrals.homeReferrer(home(i)) ?? null);
    assert.equal(await ask(door, 'codes', 'isServed', kinds[i % 2], id('code', i)), i < 200);
  }
  assert.deepEqual(all(dir), before);

  // One change of each, and what nobody knows is there.
  assert.deepEqual(await step(door, 'referrals', ['accrue', WALLETS[0], '5', NOW]), [null]);
  assert.deepEqual(await step(door, 'residents', ['cardOk', home(5), NOW + 7]), [null]);
  const file = JSON.parse(readFileSync(join(dir, REFERRALS), 'utf8'));
  assert.deepEqual([file.later, Object.values<any>(file.referrers)[7].later, file.homes], [json(LATER), json(LATER), homes]);
  assert.deepEqual(file.referrers, { ...json(referrers), [WALLETS[0]!]: { earned: '5', paid: '0', hours: 1, owedSince: NOW } });
  theirs.residents.cardOk(home(5), NOW + 7);
  assert.deepEqual(await ask(door, 'residents', 'all'), json(theirs.residents.all()));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, RESIDENTS), 'utf8'))[0].later, json(LATER));

  // The torn line of the codes is ended before the next one.
  const key = Buffer.from('key');
  const code = optinCodeOf(key, 'grant', 'new');
  assert.equal(await ask(door, 'codes', 'note', 'grant', 'new', `${code.toUpperCase()} `), null);
  assert.equal(await ask(door, 'codes', 'note', 'grant', 'new', code), null);
  assert.deepEqual(readFileSync(join(dir, CODES), 'utf8').split('\n').slice(-3).slice(1), [JSON.stringify({ kind: 'grant', id: 'new', hash: optinHash(code) }), '']);
  const size = statSync(join(dir, CODES)).size;
  assert.equal(new OptinCodes(join(dir, CODES), key).codeFor('grant', 'new'), code);
  assert.equal(statSync(join(dir, CODES)).size, size);
});

/** What a step gives in TypeScript: its answer, or the name of the refusal. */
function given(run: () => unknown): any {
  try { return [json(run())]; } catch (e) { return { bad: (e as Error).name === 'BadMove' ? 'BadMove' : 'Unknown' }; }
}

test('3,000 random steps: the grants are as in TypeScript', { skip }, async (t) => {
  const below = seeded(63);
  const [mine, other] = [folder(t), folder(t)];
  let at = NOW;
  const open = (): GrantStore => new GrantStore(join(other, GRANTS), () => at);
  let theirs = open();
  const door = await opened(t, mine);
  const ids = ['none'];
  let refusals = 0;
  for (let i = 0; i < 3000; i++) {
    at += below(DAY / 8);
    const one = pick(below, ids.slice(-30));
    if (below(8) === 0) {
      const pitch = { name: 'n', pitch: 'é', sshKeys: [`ssh-ed25519 ${below(9)}`], image: 'charter-home' as const, ...some(below, { link: 'https://a.example/' }), ...some(below, { foundVia: 'x' }) };
      const it = theirs.add(pitch, `token ${i}`);
      ids.push(it.grantId);
      assert.deepEqual(await step(door, 'grants', ['add', it.grantId, it.homeId, pitch, `token ${i}`, at]), [null]);
      assert.deepEqual([await ask(door, 'grants', 'tokenOk', it.grantId, `token ${i}`), await ask(door, 'grants', 'tokenOk', it.grantId, 'token'), await ask(door, 'grants', 'tokenOk', 'none', 'token')], [true, false, false]);
    } else {
      const patch: any = { ...some(below, { state: pick(below, GRANT_STATES) }), ...some(below, { paidHours: below(800) }), ...some(below, { renewedByGrantee: !below(2) }), ...some(below, { summary: 's', leaseId: id('lease', i) }), ...some(below, { reason: 'r', decidedAt: at }) };
      const want = given(() => void theirs.update(one, patch));
      if ('bad' in want) refusals++;
      assert.deepEqual(await step(door, 'grants', ['update', one, patch, at]), want, JSON.stringify(patch));
    }
    assert.deepEqual(await ask(door, 'grants', 'get', one), json(theirs.get(one)));
    assert.equal(await ask(door, 'grants', 'bytes'), String((theirs as any).bytes));
    const of = theirs.get(pick(below, ids))?.homeId ?? home(1);
    for (const name of ['homeIdGranted', 'homeIdPaid', 'homeIdOnGrant', 'grantWeb'] as const) assert.equal(await ask(door, 'grants', name, of), theirs[name](of) ?? null, name);
    if (i % 100 === 99) {
      assert.deepEqual(await ask(door, 'grants', 'queued'), json(theirs.queued()));
      theirs.dropOldPitches();
      assert.equal(await ask(door, 'grants', 'dropOldPitches', at), null);
      assert.deepEqual(readLines(mine, GRANTS), readLines(other, GRANTS));
      assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
      theirs = open();
      assert.deepEqual(await ask(door, 'grants', 'all'), json(theirs.all()));
    }
  }
  assert.ok(refusals > 100 && ids.length > 200, `${refusals} ${ids.length}`);
});

test('3,000 random steps: the allowances are as in TypeScript', { skip }, async (t) => {
  const below = seeded(64);
  const [mine, other] = [folder(t), folder(t)];
  let at = NOW;
  const open = (): AllowanceStore => new AllowanceStore(join(other, ALLOWANCES), () => at);
  let theirs = open();
  const door = await opened(t, mine);
  const ids = ['none'];
  let refusals = 0;
  for (let i = 0; i < 3000; i++) {
    at += pick(below, [0, below(DAY / 2)]);
    const one = pick(below, ids.slice(-20));
    const of = theirs.get(one)?.homeId ?? home(1);
    const kind = below(8);
    if (kind === 0) {
      const it = theirs.add({ sshKeys: [`ssh-ed25519 ${below(9)}`], image: 'charter-home', tickMicro: 7000n }, `token ${i}`);
      ids.push(it.allowanceId);
      assert.deepEqual(await step(door, 'allowances', ['add', it.allowanceId, it.homeId, it.sshKeys, 'charter-home', '7000', `token ${i}`, at]), [null]);
      assert.deepEqual([await ask(door, 'allowances', 'tokenOk', it.allowanceId, `token ${i}`), await ask(door, 'allowances', 'tokenOk', it.allowanceId, 'x')], [true, false]);
    } else if (kind === 1) {
      assert.deepEqual(await step(door, 'allowances', ['liveForHome', of, at]), [json(theirs.liveForHome(of))]);
    } else if (kind === 2) {
      assert.deepEqual(await step(door, 'allowances', ['claimedForHome', of, at]), [json(theirs.claimedForHome(of))]);
    } else if (kind === 3) {
      theirs.expireWaitingForHome(of, one);
      assert.deepEqual(await step(door, 'allowances', ['expireWaitingForHome', of, one, at]), [null]);
    } else {
      const patch: any = { ...some(below, { state: pick(below, ALLOWANCE_STATES) }), ...some(below, { hoursPaid: below(800), creditMicro: String(below(9999)) }), ...some(below, { signed: signed(pick(below, WALLETS), `0x0${below(99)}`), account: WALLETS[1] }), ...some(below, { remainingMicro: '9'.repeat(78), periodEndsAt: at }), ...some(below, { reason: 'r', endReason: 'stopped', lastPullTx: TX, leaseId: id('lease', i) }) };
      const want = given(() => void theirs.update(one, patch));
      if ('bad' in want) refusals++;
      assert.deepEqual(await step(door, 'allowances', ['update', one, patch, at]), want, JSON.stringify(patch));
    }
    assert.deepEqual(await ask(door, 'allowances', 'get', one), json(theirs.get(one)));
    assert.equal(await ask(door, 'allowances', 'bytes'), String((theirs as any).bytes));
    const [account, salt] = [pick(below, WALLETS), `0x${pick(below, ['', '0', '000'])}${below(99)}`];
    assert.equal(await ask(door, 'allowances', 'permissionHolder', upper(account), salt), theirs.permissionHolder(upper(account), salt) ?? null);
    if (i % 100 === 99) {
      assert.deepEqual(readLines(mine, ALLOWANCES), readLines(other, ALLOWANCES));
      assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
      theirs = open();
      assert.deepEqual(await ask(door, 'allowances', 'all'), json(theirs.all()));
      theirs.dropExpiredKeys();
      assert.equal(await ask(door, 'allowances', 'dropExpiredKeys'), null);
      assert.equal(await ask(door, 'allowances', 'bytes'), String((theirs as any).bytes));
    }
  }
  assert.ok(refusals > 100 && ids.length > 200, `${refusals} ${ids.length}`);
});

test('1,500 random steps: the claims are as in TypeScript, with the operator paying and rejecting beside the door', { skip }, async (t) => {
  const below = seeded(65);
  const [mine, other] = [folder(t), folder(t)];
  let at = NOW;
  const theirs = new BountyStore(join(other, CLAIMS), () => at);
  const door = await opened(t, mine);
  const ids = ['none'];
  const states = new Set<string>();
  for (let i = 0; i < 1500; i++) {
    at += below(3);
    const one = pick(below, ids);
    if (below(3) === 0) {
      const claim = { payoutWallet: pick(below, WALLETS), leaseId: id('lease', i), ...some(below, { report: 'é' }), ...some(below, { url: 'https://a.example/', txHash: TX }) };
      const terms = below(2) ? { period: i, periodStart: at, payMicro: '5000000', homeId: home(1) } : undefined;
      const bounty = pick(below, ['rent-cold', 'watch-door', 'list-and-sell'] as const);
      const it = theirs.add(bounty, claim, `token ${i}`, terms);
      ids.push(it.claimId);
      assert.deepEqual(await step(door, 'bounties', ['add', it.claimId, bounty, claim, `token ${i}`, terms ?? null, at]), [null]);
      assert.deepEqual([await ask(door, 'bounties', 'tokenOk', it.claimId, `token ${i}`), await ask(door, 'bounties', 'tokenOk', it.claimId, 'x')], [true, false]);
    } else if (below(3) === 0) {
      // The command is a store of its own on the door's file.
      const args = below(4) ? ['paid', one, `0x${hash(`pay ${i}`)}`] : ['reject', one, 'no', 'good'];
      const said = [mine, other].map((dir) => { const out: string[] = []; return [bountiesCommand(args, { CHARTER_DATA_DIR: dir }, () => at, (m) => out.push(m)), out]; });
      assert.deepEqual(said[0], said[1]);
    }
    const it = theirs.get(one);
    if (it) states.add(it.state);
    assert.deepEqual(await ask(door, 'bounties', 'get', one), json(it));
    if (i % 10 === 0) for (const name of ['forBounty', 'liveFor', 'paidFor'] as const) for (const bounty of ['rent-cold', 'watch-door'] as const) assert.deepEqual(await ask(door, 'bounties', name, bounty), json(theirs[name](bounty)));
  }
  assert.deepEqual(readLines(mine, CLAIMS), readLines(other, CLAIMS));
  assert.deepEqual([...states].sort(), ['paid', 'pending', 'rejected']);
});

test('3,000 random steps: the referrers are as in TypeScript', { skip }, async (t) => {
  const below = seeded(66);
  const [mine, other] = [folder(t), folder(t)];
  const open = (): ReferralStore => new ReferralStore(join(other, REFERRALS));
  let theirs = open();
  const door = await opened(t, mine);
  let at = NOW;
  for (let i = 0; i < 3000; i++) {
    at += below(1000);
    const who = pick(below, [...WALLETS, upper(WALLETS[0]!)]);
    const micro = pick(below, ['0', '1', '700', '9007199254740993']);
    const made = pick<() => Step>(below, [
      () => ['accrue', who, micro, at], () => ['accrue', who, micro, at], () => ['markPaid', who, micro, `p${below(9)}`], () => ['hold', who, 'open'], () => ['release', who], () => ['bindHome', home(below(30)), who], () => ['setHome', home(below(30)), pick(below, [null, who])],
    ])();
    const args = made.slice(1).map((v, k) => (v === null ? undefined : (made[0] === 'accrue' || made[0] === 'markPaid') && k === 1 ? BigInt(v as string) : v));
    const want = (theirs as any)[made[0]](...args) ?? null;
    assert.deepEqual(await step(door, 'referrals', made), [want], JSON.stringify(made));
    assert.deepEqual([await ask(door, 'referrals', 'get', who), await ask(door, 'referrals', 'owed', who)], [json(theirs.get(who)), String(theirs.owed(who))]);
    const one = home(below(30));
    assert.equal(await ask(door, 'referrals', 'homeReferrer', one), theirs.homeReferrer(one) ?? null);
    if (i % 100 === 99) {
      assert.deepEqual(await ask(door, 'referrals', 'all'), json(theirs.all()));
      assert.equal(await ask(door, 'referrals', 'totalOwed'), String(theirs.totalOwed()));
      assert.deepEqual(JSON.parse(readFileSync(join(mine, REFERRALS), 'utf8')), JSON.parse(readFileSync(join(other, REFERRALS), 'utf8')));
      assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
      theirs = open();
    }
  }
});

test('2,000 random steps: the residents are as in TypeScript, with the operator removing some beside the door', { skip }, async (t) => {
  const below = seeded(67);
  const [mine, other] = [folder(t), folder(t)];
  const theirs = new ResidentStore(join(other, RESIDENTS));
  const door = await opened(t, mine);
  for (let i = 0; i < 2000; i++) {
    const at = NOW + i;
    const n = below(30);
    const made = pick<() => Step>(below, [
      () => ['put', { ...randomResident(below, n), wallet: upper(pick(below, WALLETS)) }], () => ['remove', home(n)], () => ['countTick', id('lease', n), pick(below, [null, ...WALLETS, upper(WALLETS[0]!)])], () => ['cardOk', home(n), at], () => ['cardFailed', home(n), at],
    ])();
    const want = (theirs as any)[made[0]](...made.slice(1).map((v) => (v === null ? undefined : v))) ?? null;
    assert.deepEqual(await step(door, 'residents', made), [want], JSON.stringify(made));
    if (below(10) === 0) {
      const gone = home(below(30));
      const said = [mine, other].map((dir) => { const out: string[] = []; residentsCommand(['remove', gone], { CHARTER_DATA_DIR: dir }, (m) => out.push(m)); return out; });
      assert.deepEqual(said[0], said[1]);
    }
    assert.deepEqual([await ask(door, 'residents', 'get', home(n)), await ask(door, 'residents', 'byLease', id('lease', n))], [json(theirs.get(home(n))), json(theirs.byLease(id('lease', n)))]);
    if (i % 50 === 0) assert.deepEqual(await ask(door, 'residents', 'all'), json(theirs.all()));
  }
  assert.deepEqual(JSON.parse(readFileSync(join(mine, RESIDENTS), 'utf8')), JSON.parse(readFileSync(join(other, RESIDENTS), 'utf8')));
});

test('web, referrals, residents and bounties, run beside it, take effect as with the TypeScript door', { skip }, async (t) => {
  const dir = folder(t);
  const env = { CHARTER_DATA_DIR: dir };
  const door = await opened(t, dir);
  const out = (): void => {};
  // web
  assert.equal(await ask(door, 'blocks', 'blocked', home(1)), false);
  for (const verb of ['block', 'unblock', 'block']) {
    assert.equal(webCommand([verb, home(1)], env, () => NOW, out), 0);
    assert.equal(await ask(door, 'blocks', 'blocked', home(1)), verb === 'block');
  }
  // residents
  await step(door, 'residents', ['put', randomResident(seeded(1), 1)], ['put', randomResident(seeded(1), 2)]);
  assert.equal(residentsCommand(['remove', home(1)], env, out), 0);
  assert.deepEqual([await ask(door, 'residents', 'get', home(1)), (await ask(door, 'residents', 'all')).length], [null, 1]);
  await step(door, 'residents', ['cardOk', home(2), NOW]);
  assert.deepEqual(new ResidentStore(join(dir, RESIDENTS)).all().map((it) => it.homeId), [home(2)]);
  // bounties: a claim that the operator paid is paid, also when the door adds one right after.
  await step(door, 'bounties', adds('bounties', id('claim', 1)));
  assert.equal(bountiesCommand(['paid', id('claim', 1), TX], env, () => NOW, out), 0);
  assert.deepEqual(await step(door, 'bounties', adds('bounties', id('claim', 2))), [null]);
  assert.deepEqual([(await ask(door, 'bounties', 'get', id('claim', 1))).payoutTx, (await ask(door, 'bounties', 'paidFor', 'rent-cold')).length], [TX, 1]);
  assert.equal(new BountyStore(join(dir, CLAIMS), () => NOW).get(id('claim', 1))!.state, 'paid');
  // A line that the command has written in part: it is not ended by a read, so the rest of it still fits.
  const paid = JSON.stringify({ ...new BountyStore(join(dir, CLAIMS), () => NOW).get(id('claim', 2)), state: 'rejected', reason: 'no' });
  appendFileSync(join(dir, CLAIMS), paid.slice(0, 50));
  assert.equal((await ask(door, 'bounties', 'get', id('claim', 2))).state, 'pending');
  appendFileSync(join(dir, CLAIMS), `${paid.slice(50)}\n`);
  assert.equal((await ask(door, 'bounties', 'get', id('claim', 2))).state, 'rejected');
  // A file that can't be read is an error of the use, and never an empty one.
  for (const [name, store, question] of [[BLOCKS, 'blocks', ['blocked', home(1)]], [RESIDENTS, 'residents', ['all']], [CLAIMS, 'bounties', ['all']]] as const) {
    const was = await ask(door, store, ...question);
    renameSync(join(dir, name), join(dir, 'aside'));
    writeFileSync(join(dir, name), name === CLAIMS ? `{"claimId":"${id('claim', 1)}"}\n` : '[{');
    assert.match((await ask(door, store, ...question)).bad, /^Unwritten/, name);
    if (store !== 'blocks') assert.match((await step(door, store, store === 'bounties' ? adds('bounties', id('claim', 3)) : ['cardOk', home(2), NOW])).bad, /^Unwritten/);
    renameSync(join(dir, 'aside'), join(dir, name));
    assert.deepEqual(await ask(door, store, ...question), was);
  }
});

/** The calls of `KeyEvents` as this store has them, for the TypeScript store. */
const theirBooks = (store: ReferralStore): KeyEvents => ({
  depositSigned: () => {}, depositLapsed: () => {}, claimedUnbooked: () => {},
  paid: (e) => store.markPaid(e.address, e.amount, e.payoutId), held: (e) => store.hold(e.address, e.reason), released: (e) => store.release(e.address), homeBound: (e) => store.setHome(e.homeId, e.address),
});

test('the events of the key program are booked as in TypeScript, and each once by its number, whatever is booked again', { skip }, async (t) => {
  const below = seeded(68);
  const [mine, other] = [folder(t), folder(t)];
  const door = await opened(t, mine);
  const theirs = new ReferralStore(join(other, REFERRALS));
  for (const who of WALLETS) { theirs.accrue(who, 10_000_000n, NOW); await step(door, 'referrals', ['accrue', who, '10000000', NOW]); }
  const log = new EventLog(other, () => NOW);
  const to = logged(log);
  const steps: Step[] = [];
  for (let n = 1; n <= 300; n++) {
    const who = pick(below, WALLETS);
    const kind = below(5);
    if (kind === 0) { const payoutId = id('payout', n); to.paid({ address: upper(who), amount: 5n, payoutId } as never); steps.push(['book', n, 'paid', who, '5', payoutId]); }
    else if (kind === 1) { to.held({ address: who, reason: `r${n}` } as never); steps.push(['book', n, 'held', who, `r${n}`]); }
    else if (kind === 2) { to.released({ address: who, reason: 'x' } as never); steps.push(['book', n, 'released', who]); }
    else if (kind === 3) { const address = below(3) ? who : undefined; to.homeBound({ homeId: home(below(9)), ...(address ? { address } : {}) } as never); steps.push(['book', n, 'homeBound', readLines(other, 'key-events.jsonl').at(-1).home, address ?? null]); }
    // One that is for the ledger: the numbers have gaps here.
    else to.depositSigned({ hostId: 'h', channelId: 'c', amount: 1n } as never);
  }
  bookLeftOver(other, theirBooks(theirs));
  // Killed at any moment, a door books from some number on again: never less than it had, and nothing twice.
  let done = 0;
  while (done < steps.length) {
    const from = Math.max(0, done - below(40));
    const until = Math.min(steps.length, done + 1 + below(40));
    // Each in a change of its own.
    for (let k = from; k < until; k++) assert.deepEqual(await step(door, 'referrals', steps[k]!), [k >= done]);
    done = until;
    if (below(3) === 0) assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
  }
  assert.deepEqual(await ask(door, 'referrals', 'all'), json(theirs.all()));
  assert.equal(await ask(door, 'referrals', 'booked'), String(steps.at(-1)![1]));
  const { event, ...rest } = JSON.parse(readFileSync(join(mine, REFERRALS), 'utf8'));
  assert.deepEqual([event, rest], [steps.at(-1)![1], JSON.parse(readFileSync(join(other, REFERRALS), 'utf8'))]);
  // TypeScript starts with that file, and leaves the number out when it writes. Then the last payout of each address still counts once.
  const again = new ReferralStore(join(mine, REFERRALS));
  assert.deepEqual(json(again.all()), json(theirs.all()));
  again.accrue(WALLETS[0]!, 1n, NOW);
  assert.equal(JSON.parse(readFileSync(join(mine, REFERRALS), 'utf8')).event, undefined);
  assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
  const last = steps.findLast((it) => it[2] === 'paid')!;
  const paid = (await ask(door, 'referrals', 'get', last[3])).paid;
  assert.deepEqual(await step(door, 'referrals', last), [true]);
  assert.equal((await ask(door, 'referrals', 'get', last[3])).paid, paid);
});

test('killed at any moment: what an address earned and was paid never goes down, and each event counts once', { skip }, async (t) => {
  const below = seeded(69);
  const dir = folder(t);
  let [earned, paid] = [0n, 0n];
  for (let i = 0; i < 40; i++) {
    const door = await opened(t, dir);
    const run = (async () => { for (;;) { const n = Number(await ask(door, 'referrals', 'booked')) + 1; await step(door, 'referrals', ['accrue', WALLETS[0], '2', NOW], ['book', n, 'paid', WALLETS[0], '1', `p${n}`]); } })().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 5 + below(30)));
    door.stop();
    await run;
    if (!existsSync(join(dir, REFERRALS))) continue;
    const file = JSON.parse(readFileSync(join(dir, REFERRALS), 'utf8'));
    const it = new ReferralStore(join(dir, REFERRALS)).get(WALLETS[0]!)!;
    assert.ok(it.earned >= earned && it.paid >= paid && it.earned === 2n * it.paid, `${it.earned} ${it.paid}`);
    assert.equal(BigInt(file.event), it.paid);
    [earned, paid] = [it.earned, it.paid];
  }
  assert.ok(paid > 20n, String(paid));
});

test('the payouts that an address got are read from the log of the key program, again when it has grown', { skip }, async (t) => {
  const below = seeded(70);
  const dir = folder(t);
  const file = join(dir, 'referral-payouts.jsonl');
  const door = await opened(t, dir);
  assert.deepEqual(await ask(door, 'referrals', 'sentTo', WALLETS[0], 50), []);
  const theirs = new PayoutLog(file);
  const same = async (): Promise<void> => { for (const who of [...WALLETS, upper(WALLETS[0]!)]) for (const limit of [50, 3]) assert.deepEqual(await ask(door, 'referrals', 'sentTo', who, limit), theirs.sentTo(who, limit).map((p) => [String(p.amount), p.tx, String(p.at)])); };
  for (let i = 0; i < 300; i++) {
    const one = theirs.intent(pick(below, WALLETS), 2n ** 70n + BigInt(i), NOW + below(20));
    const what = below(4);
    if (what > 1) theirs.sent(one, `0x${i}`, NOW);
    else if (what === 1) theirs.failed(one, 'x', NOW);
    if (i % 30 === 0) await same();
  }
  // Lines that make no sense, a payout that is over, and a torn one, which is not ended: the file is not the door's.
  const [sent] = readLines(dir, 'referral-payouts.jsonl').filter((it) => it.state === 'sent');
  appendFileSync(file, `x\n[]\n{"state":"failed","id":"${sent.id}","reason":"x","at":1}\n{"state":"intent","id":"y","to":"${WALLETS[0]}","amount":"-5","at":1}\n{"state":"sent","id":"y","tx":"0x","at":1}\n{"state":"int`);
  const before = all(dir);
  await same();
  assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
  await same();
  assert.deepEqual(all(dir), before);
});

test('a file that can not be read stops the start, by its name, or counts as empty where TypeScript says so', { skip }, async (t) => {
  const secret = 'words-of-a-renter';
  const theirs: Record<string, (dir: string) => unknown> = {
    [GRANTS]: (dir) => new GrantStore(join(dir, GRANTS), () => NOW), [ALLOWANCES]: (dir) => new AllowanceStore(join(dir, ALLOWANCES), () => NOW), [CLAIMS]: (dir) => new BountyStore(join(dir, CLAIMS), () => NOW), [REFERRALS]: (dir) => new ReferralStore(join(dir, REFERRALS)),
  };
  const line = (it: object): string => `${JSON.stringify(it)}\n`;
  const cases: [name: string, text: string, theyStart: boolean, why: RegExp][] = [
    [REFERRALS, '', false, /it is not JSON$/], [REFERRALS, `{"${secret}`, false, /it is not JSON$/], [REFERRALS, '[]', true, /it is not an object$/], [REFERRALS, '{"referrers":[]}', true, /it has no object `referrers`$/],
    [REFERRALS, `{"referrers":{"${secret}":{"earned":"${secret}","paid":"0","hours":1}}}`, false, /referrer 1 has a wrong or missing earned$/],
    [REFERRALS, `{"referrers":{"a":{"earned":"1","paid":"18446744073709551616","hours":1}}}`, true, /referrer 1 .* paid$/], [REFERRALS, `{"referrers":{"a":{"earned":"1","paid":"-1","hours":1}}}`, true, /referrer 1 .* paid$/],
    [REFERRALS, `{"homes":{"${secret}":5}}`, true, /home 1 .* referrer$/],
    // A line that has an id is a record, and none may be lost.
    [GRANTS, line({ ...first.grant, paidHours: secret }), true, /line 1 has a wrong or missing paidHours$/], [GRANTS, line(first.grant) + line({ ...first.grant, state: secret }), true, /line 2 .* state$/], [GRANTS, line({ grantId: secret }), true, /line 1 .* state$/],
    [ALLOWANCES, line({ ...first.allowance, hoursPaid: -1 }), true, /line 1 .* hoursPaid$/], [ALLOWANCES, line({ ...first.allowance, signed: { signature: secret } }), true, /line 1 .* signed$/],
    [CLAIMS, line({ ...first.claim, state: secret }), true, /line 1 .* state$/], [CLAIMS, line({ ...first.claim, createdAt: 1.5 }), true, /line 1 .* createdAt$/],
  ];
  for (const [name, text, theyStart, why] of cases) {
    const dir = folder(t);
    writeFileSync(join(dir, name), text);
    const before = all(dir);
    if (theyStart) theirs[name]!(dir);
    else assert.throws(() => theirs[name]!(dir), undefined, text);
    const it = new Asker();
    t.after(() => it.stop());
    const said = (await it.ask('b', [dir, 100, NOW])).bad;
    assert.match(said ?? 'it starts', why, text);
    assert.ok(said.startsWith(`can't read ${name} in CHARTER_DATA_DIR: `) && !said.includes(secret), said);
    const looked = await ran(['look', dir], {});
    assert.deepEqual([looked.status, JSON.parse(looked.output)[name].wrong], [1, said]);
    assert.ok(!looked.output.includes(secret));
    assert.deepEqual(all(dir), before);
  }
  // A bad line that a later one of the same record has replaced does no harm.
  const dir = folder(t);
  writeFileSync(join(dir, GRANTS), line({ ...first.grant, state: 'x' }) + line(first.grant));
  assert.equal((await ask(await opened(t, dir), 'grants', 'all')).length, 1);
  for (const name of [GRANTS, ALLOWANCES, CLAIMS, REFERRALS]) {
    const other = folder(t);
    mkdirSync(join(other, name));
    const it = new Asker();
    t.after(() => it.stop());
    assert.throws(() => theirs[name]!(other));
    assert.ok((await it.ask('b', [other, 100, NOW])).bad.startsWith(`can't read ${name} in CHARTER_DATA_DIR: `));
  }
  // The codes: a log line, and empty.
  const other = folder(t);
  mkdirSync(join(other, CODES));
  const door = await opened(t, other, ["optin-codes.jsonl can't be read, and counts as empty"]);
  assert.equal(await ask(door, 'codes', 'isServed', 'lease', 'a'), false);
  assert.match((await ask(door, 'codes', 'note', 'lease', 'a', 'x')).bad, /^Unwritten/);
  assert.equal(await ask(door, 'codes', 'isServed', 'lease', 'a'), false);
});

/** A change of each store, and what it is asked for afterwards. */
const CHANGES: [store: string, file: string, set: Step[], change: Step[]][] = [
  ['grants', GRANTS, [adds('grants', 'a')], [['update', 'a', { state: 'approved_waiting', paidHours: 5 }, NOW], ['update', 'a', { state: 'active' }, NOW], adds('grants', 'b')]],
  ['allowances', ALLOWANCES, [adds('allowances', 'a')], [['update', 'a', { state: 'approved', hoursPaid: 5 }, NOW], adds('allowances', 'b')]],
  ['bounties', CLAIMS, [adds('bounties', 'a')], [adds('bounties', 'b'), adds('bounties', 'c')]],
  ['referrals', REFERRALS, [['accrue', WALLETS[0], '9', NOW], ['bindHome', home(1), WALLETS[0]]], [['accrue', WALLETS[0], '5', NOW], ['accrue', WALLETS[1], '5', NOW], ['book', 4, 'paid', WALLETS[0], '3', 'p'], ['hold', WALLETS[2], 'x'], ['setHome', home(1), null], ['bindHome', home(2), WALLETS[1]]]],
  ['residents', RESIDENTS, [['put', randomResident(seeded(1), 1)]], [['put', randomResident(seeded(1), 2)], ['cardFailed', home(1), NOW], ['remove', home(1)]]],
];
const seen = async (door: Asker, store: string): Promise<unknown> => [await ask(door, store, 'all'), ...(store === 'referrals' ? [await ask(door, store, 'booked'), await ask(door, store, 'homeReferrer', home(1)), await ask(door, store, 'homeReferrer', home(2))] : [])];

test('a change that is declined, or whose write fails, is seen by nobody, in memory or in a file', { skip }, async (t) => {
  for (const [store, file, set, change] of CHANGES) for (const at of ['declined', 'folder', 'file']) {
    const dir = folder(t);
    const door = await opened(t, dir);
    await step(door, store, ...set);
    const [was, before] = [await seen(door, store), all(dir)];
    if (at === 'folder') chmodSync(dir, 0o500);
    if (at !== 'declined') chmodSync(join(dir, file), 0o400);
    for (let i = 0; i < 2; i++) {
      const said = await step(door, store, ...change, ...(at === 'declined' ? [['decline'] as Step] : []));
      // A whole file is replaced, which its own mode does not hinder.
      if (at === 'file' && file.endsWith('.json')) { assert.ok(Array.isArray(said)); break; }
      assert.match(said.bad, at === 'declined' ? /^declined$/ : /^Unwritten PermissionDenied$/, `${store} ${at}`);
      assert.deepEqual(await seen(door, store), was, `${store} ${at}`);
    }
    chmodSync(dir, 0o700);
    chmodSync(join(dir, file), 0o600);
    if (at === 'file' && file.endsWith('.json')) continue;
    assert.deepEqual(all(dir), before);
    assert.equal((await step(door, store, ...change)).length, change.length);
    const now = await seen(door, store);
    assert.notDeepEqual(now, was);
    assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
    assert.deepEqual(await seen(door, store), now);
  }
});

test('several changes of one record in one change are one line', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await step(door, 'grants', adds('grants', 'a'));
  await step(door, 'grants', ...CHANGES[0]![3]);
  assert.deepEqual(readLines(dir, GRANTS).map((it) => [it.grantId, it.state]), [['a', 'queued'], ['a', 'active'], ['b', 'queued']]);
});

test('a full disk: nothing is changed, and what fits is then saved', { skip: skip || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  const dir = folder(t, SMALL_DISK);
  const door = await opened(t, dir);
  for (const [store, , set] of CHANGES) await step(door, store, ...set);
  writeFileSync(join(dir, 'filler'), Buffer.alloc(8192));
  // Longer than what is left, so that a part of it fits. Of a line that part is in the file, and has to be cut out again.
  const long = 'x'.repeat(70_000);
  const large: Record<string, Step> = {
    grants: ['update', 'a', { summary: long }, NOW], allowances: ['update', 'a', { reason: long }, NOW], bounties: ['add', 'b', 'x', { payoutWallet: 'x', leaseId: 'x', report: long }, 't', null, NOW], referrals: ['hold', WALLETS[0], long], residents: ['put', { ...randomResident(seeded(1), 2), web: long }],
  };
  // The claims last: what a failed write left there is spaces, and takes room.
  for (const [store, file, , change] of [...CHANGES].sort((a, b) => Number(a[1] === CLAIMS) - Number(b[1] === CLAIMS))) {
    const [was, before] = [await seen(door, store), all(dir)];
    assert.deepEqual(await step(door, store, ...change, large[store]!), { bad: file.endsWith('.jsonl') ? 'Unwritten WriteZero' : 'Unwritten StorageFull' }, store);
    assert.deepEqual(await seen(door, store), was);
    assert.deepEqual({ ...all(dir), [CLAIMS]: readFileSync(join(dir, CLAIMS), 'utf8').trimEnd() }, { ...before, [CLAIMS]: before[CLAIMS]!.trimEnd() }, store);
    if (file === CLAIMS) rmSync(join(dir, 'filler'));
    assert.equal((await step(door, store, ...change)).length, change.length);
    assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
  }
  assert.deepEqual(await ask(door, 'papers', 'storeReceipt', id('lease', 1), long), { bad: 'Unwritten StorageFull' });
  assert.equal(await ask(door, 'papers', 'storedReceipt', id('lease', 1)), null);
});

test('the operator and the door add claims at once, and no line is lost', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await step(door, 'bounties', ...Array.from({ length: 200 }, (_, i) => adds('bounties', id('old', i))));
  const command = new BountyStore(join(dir, CLAIMS), () => NOW);
  for (let i = 0; i < 200; i++) {
    // The door's answer is not waited for, so either may be first.
    const adding = step(door, 'bounties', adds('bounties', id('new', i)));
    if (i % 2) await new Promise((resolve) => setTimeout(resolve, 0));
    command.reject(id('old', i), 'no');
    assert.deepEqual(await adding, [null]);
    assert.equal((await ask(door, 'bounties', 'get', id('old', i))).state, 'rejected', String(i));
  }
  const theirs = new BountyStore(join(dir, CLAIMS), () => NOW).all();
  assert.deepEqual([theirs.length, theirs.filter((it) => it.state === 'rejected').length], [400, 200]);
  assert.deepEqual(await ask(door, 'bounties', 'all'), json(theirs));
});

test('the text of a pitch goes from the disk after 30 days', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await step(door, 'grants', adds('grants', 'a'), ['add', 'b', home(1), { name: 'n', image: 'charter-home', sshKeys: ['k'], pitch: 'later' }, 't', NOW + 1]);
  const before = all(dir);
  assert.equal(await ask(door, 'grants', 'dropOldPitches', NOW + 30 * DAY), null);
  assert.deepEqual(all(dir), before);
  chmodSync(dir, 0o500);
  assert.match((await ask(door, 'grants', 'dropOldPitches', NOW + 30 * DAY + 1)).bad, /^Unwritten/);
  assert.equal((await ask(door, 'grants', 'get', 'a')).pitch, 'p');
  chmodSync(dir, 0o700);
  assert.equal(await ask(door, 'grants', 'dropOldPitches', NOW + 30 * DAY + 1), null);
  assert.deepEqual(readLines(dir, GRANTS).map((it) => it.pitch), [undefined, 'later']);
  assert.deepEqual(await step(door, 'grants', ['update', 'a', { paidHours: 1 }, NOW]), [null]);
  assert.equal(new GrantStore(join(dir, GRANTS), () => NOW).get('a')!.paidHours, 1);
});

test('a long file with many old lines is written anew with a line for each record, but not that of the claims', { skip }, async (t) => {
  const line = (it: object, n: number): string => `${JSON.stringify({ ...it, reason: 'x'.repeat(10_000), updatedAt: n })}\n`;
  for (const [store, file, one, rewritten] of [['allowances', ALLOWANCES, first.allowance, true], ['bounties', CLAIMS, first.claim, false]] as const) {
    const dir = folder(t);
    writeFileSync(join(dir, file), Array.from({ length: 1800 }, (_, i) => line(one, i)).join(''));
    const door = await opened(t, dir);
    assert.deepEqual(await step(door, store, adds(store, 'new')), [null]);
    assert.equal(readLines(dir, file).length, rewritten ? 2 : 1801);
    assert.equal((await ask(door, store, 'all'))[0].updatedAt, 1799);
    assert.deepEqual(await step(door, store, adds(store, 'more')), [null]);
    assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
    assert.equal((await ask(door, store, 'all')).length, 3);
  }
});

test('the output of a job, its receipt, and what the fund says', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  const lease = id('lease', 1);
  const [largest, over] = [Buffer.alloc(49_152, 7).toString('base64'), Buffer.alloc(49_153, 7).toString('base64')];
  // Whether a host's answer for part 1 is one, and why not.
  const answers: [answer: unknown, isPart: boolean][] = [
    [{ part: 1, parts: 2, data: 'YWI=', later: 1 }, true], [{ part: 1, parts: 171, data: largest }, true], [{ part: 1, parts: 2, data: '' }, true], [{ part: 1, parts: 2, data: 'YWJ=' }, true],
    [{ part: 1, parts: 2, data: over }, false], [{ part: 1, parts: 1, data: '' }, false], [{ part: 1, parts: 172, data: '' }, false], [{ part: 0, parts: 2, data: '' }, false], [{ part: 1, parts: 2, data: 'YWI' }, false], [{ part: 1, parts: 2, data: 'Y===' }, false], [{ part: 1, parts: 2, data: 'YW-=' }, false], [{ part: 1, parts: 2 }, false], [null, false],
  ];
  for (const [answer, isPart] of answers) {
    rmSync(join(dir, 'output'), { recursive: true, force: true });
    assert.equal(await ask(door, 'papers', 'storedPart', lease, 1), null);
    assert.deepEqual(await ask(door, 'papers', 'storePart', lease, 1, answer), isPart ? null : { bad: 'bad_host_answer' });
    const { later: _, ...want } = (answer ?? {}) as Record<string, unknown>;
    assert.deepEqual(await ask(door, 'papers', 'storedPart', lease, 1), isPart ? want : null);
    if (isPart) assert.deepEqual([JSON.parse(readFileSync(join(dir, 'output', lease, '1.json'), 'utf8')), statSync(join(dir, 'output', lease)).mode & 0o777, statSync(join(dir, 'output', lease, '1.json')).mode & 0o777], [want, 0o700, 0o600]);
  }
  // A damaged part is asked for again. One that can't be read is an error.
  mkdirSync(join(dir, 'output', lease), { recursive: true });
  for (const text of ['', '{"part":1', '{"part":2,"parts":3,"data":""}']) {
    writeFileSync(join(dir, 'output', lease, '1.json'), text);
    assert.equal(await ask(door, 'papers', 'storedPart', lease, 1), null);
  }
  mkdirSync(join(dir, 'output', lease, '2.json'));
  assert.match((await ask(door, 'papers', 'storedPart', lease, 2)).bad, /^Unwritten/);

  const signed = '{"receipt":{"v":1,"é":"x"},\n "signature":"0x"}';
  assert.equal(await ask(door, 'papers', 'storedReceipt', lease), null);
  assert.equal(await ask(door, 'papers', 'storeReceipt', lease, signed), null);
  assert.equal(await ask(door, 'papers', 'storedReceipt', lease), signed);
  assert.equal(readFileSync(join(dir, 'receipts', `${lease}.json`), 'utf8'), signed);
  // An id that a host gave can name no other file.
  for (const bad of ['', '..', '../x', 'a/b', 'a.b', 'a\0b', 'x'.repeat(129)]) for (const made of [['storedReceipt', bad], ['storeReceipt', bad, 'x'], ['storedPart', bad, 0], ['storePart', bad, 1, answers[0]![0]]]) assert.deepEqual(await ask(door, 'papers', ...made), { bad: 'Unwritten InvalidInput' }, bad);

  // The fund, read by both.
  const same = async (at: number): Promise<any> => { const it = await ask(door, 'papers', 'fundPublic', at); assert.deepEqual(it && { ...it, grantsLeft: Number(it.grantsLeft) }, readFundPublic(join(dir, 'fund-public.json'), at)); return it; };
  assert.equal(await same(NOW), null);
  assert.equal(await ask(door, 'papers', 'storeFund', WALLETS[0], '9'.repeat(30), 3, true, NOW), null);
  assert.deepEqual([(await same(NOW + 600_000)).open, (await same(NOW + 600_001)).open, (await same(NOW - 1)).grantsLeft], [true, false, '3']);
  const file = { address: 'a', balanceMicro: '1', grantsLeft: 3, open: true, reportedAt: NOW };
  for (const change of [{}, { open: false }, { open: 'true' }, { address: 5 }, { balanceMicro: undefined }, { grantsLeft: -1 }, { grantsLeft: 1.5 }, { grantsLeft: '3' }, { reportedAt: undefined }, { reportedAt: 'x' }, { later: LATER }]) { writeFileSync(join(dir, 'fund-public.json'), JSON.stringify({ ...file, ...change })); await same(NOW); }
  for (const text of ['', '[]', 'null', '5']) { writeFileSync(join(dir, 'fund-public.json'), text); assert.equal(await same(NOW), null); }
});

test('ids and tokens', { skip }, async (t) => {
  const door = await opened(t, folder(t));
  const ids = await Promise.all([ask(door, 'newId')]);
  ids.push(await ask(door, 'newId'));
  for (const it of ids) assert.match(it, /^[0-9a-f]{32}$/);
  assert.notEqual(ids[0], ids[1]);
  for (const [token, want, is] of [['a', hash('a'), true], ['b', hash('a'), false], ['a', '', false], ['a', hash('a').slice(1), false], ['', hash(''), true]] as const) assert.equal(await ask(door, 'isToken', token, want), is);
});

test('look counts these files too, names nobody, and changes nothing', { skip }, async (t) => {
  const below = seeded(71);
  const dir = folder(t);
  const grants = Array.from({ length: 20 }, (_, i) => randomGrant(below, i));
  const allowances = Array.from({ length: 20 }, (_, i) => randomAllowance(below, i));
  const claims = Array.from({ length: 20 }, (_, i) => randomClaim(below, i));
  const referrers = Object.fromEntries(WALLETS.map((it) => [it, randomReferrer(below)]));
  const listed = Array.from({ length: 9 }, (_, i) => randomResident(below, i));
  writeFileSync(join(dir, GRANTS), `x\n${lines(grants)}{"grantId":"to`);
  writeFileSync(join(dir, ALLOWANCES), lines(allowances));
  writeFileSync(join(dir, CLAIMS), lines(claims));
  writeFileSync(join(dir, REFERRALS), JSON.stringify({ referrers, homes: { [home(1)]: WALLETS[0] }, event: 12 }));
  writeFileSync(join(dir, RESIDENTS), JSON.stringify(listed));
  writeFileSync(join(dir, BLOCKS), JSON.stringify([{ homeId: home(1), blocked: true, at: 1 }, { homeId: home(2), blocked: false, at: 1 }]));
  writeFileSync(join(dir, CODES), lines([{ kind: 'lease', id: id('lease', 1), hash: hash('x') }]));
  writeFileSync(join(dir, 'fund-public.json'), JSON.stringify({ address: WALLETS[0], balanceMicro: '5', grantsLeft: 4, open: true, reportedAt: NOW }));
  mkdirSync(join(dir, 'receipts'));
  writeFileSync(join(dir, 'receipts', 'a.json'), '{}');
  const before = all(dir);
  const { status, output } = await ran(['look', dir], {});
  assert.equal(status, 0, output);
  assert.deepEqual(all(dir), before);
  const said = JSON.parse(output);
  const sum = <T,>(list: T[], of: (it: T) => number | bigint | boolean): string => list.reduce((n, it) => n + BigInt(of(it)), 0n).toString();
  const live = ['approved_waiting', 'active'];
  const people = Object.values(referrers);
  assert.deepEqual(Object.fromEntries([GRANTS, ALLOWANCES, CLAIMS, REFERRALS, RESIDENTS, BLOCKS, CODES, 'fund-public.json', 'output', 'receipts'].map((name) => [name, said[name]])), {
    [GRANTS]: { records: '20', queued: sum(grants, (g) => g.state === 'queued'), live: sum(grants, (g) => live.includes(g.state)), paidHours: sum(grants, (g) => g.paidHours), withPitch: sum(grants, (g) => 'pitch' in g), passedOver: ['1', '22'] },
    [ALLOWANCES]: { records: '20', waiting: sum(allowances, (a) => a.state === 'waiting'), claimed: sum(allowances, (a) => ['approved', 'active', 'short', 'spent_for_period', 'stopping'].includes(a.state)), hoursPaid: sum(allowances, (a) => a.hoursPaid) },
    [CLAIMS]: { records: '20', pending: sum(claims, (c) => c.state === 'pending'), paid: sum(claims, (c) => c.state === 'paid') },
    [REFERRALS]: { referrers: '5', held: sum(people, (r) => 'held' in r), earned: sum(people, (r) => BigInt(r.earned)), paid: sum(people, (r) => BigInt(r.paid)), hours: sum(people, (r) => r.hours), homes: '1', event: '12' },
    [RESIDENTS]: { residents: '9', selfPaidHours: sum(listed, (l) => l.selfPaidHours), cardsFailing: sum(listed, (l) => l.cardFailingSince !== undefined) },
    [BLOCKS]: { homes: '2', blocked: '1' }, [CODES]: { lines: '1' }, 'fund-public.json': { grantsLeft: '4' }, output: null, receipts: { receipts: '1' },
  });
  for (const word of [...WALLETS, home(1), hash('token 1'), TX, id('lease', 1), 'example', '2026']) assert.ok(!output.includes(word), word);
  // Those that are read when they are used: the door starts, and `look` says what is wrong.
  for (const name of [RESIDENTS, BLOCKS, 'fund-public.json']) {
    writeFileSync(join(dir, name), '{');
    const it = await ran(['look', dir], {});
    assert.equal(it.status, 1);
    assert.ok(JSON.parse(it.output)[name].wrong, name);
  }
  await opened(t, dir);
});

test('what earlier versions wrote is read, asked and written back as in TypeScript', { skip }, async (t) => {
  for (const { commit, file, text } of EARLIER) {
    const [mine, other] = [folder(t), folder(t)];
    for (const dir of [mine, other]) writeFileSync(join(dir, file), text);
    const door = await opened(t, mine);
    assert.equal(readFileSync(join(mine, file), 'utf8'), text, commit);
    const looked = await ran(['look', mine], {});
    assert.equal(looked.status, 0, looked.output);
    if (file === REFERRALS) {
      const theirs = new ReferralStore(join(other, file));
      const who = Object.keys(JSON.parse(text).referrers)[0]!;
      assert.deepEqual(await ask(door, 'referrals', 'all'), json(theirs.all()), commit);
      theirs.accrue(who, 5n, NOW);
      theirs.markPaid(who, 1n, 'p9');
      await step(door, 'referrals', ['accrue', who, '5', NOW], ['markPaid', who, '1', 'p9']);
      assert.deepEqual(JSON.parse(readFileSync(join(mine, file), 'utf8')), JSON.parse(readFileSync(join(other, file), 'utf8')), commit);
    } else if (file === RESIDENTS) {
      const theirs = new ResidentStore(join(other, file));
      const [one] = theirs.all();
      assert.deepEqual(await ask(door, 'residents', 'all'), json(theirs.all()), commit);
      theirs.countTick(one!.leaseId, one!.wallet);
      theirs.cardOk(one!.homeId, NOW);
      await step(door, 'residents', ['countTick', one!.leaseId, one!.wallet], ['cardOk', one!.homeId, NOW]);
      assert.deepEqual(JSON.parse(readFileSync(join(mine, file), 'utf8')), JSON.parse(readFileSync(join(other, file), 'utf8')), commit);
    } else {
      const it = LINE_STORES.find((s) => s.file === file)!;
      const theirs = it.theirs(other);
      const [one] = theirs.all();
      assert.deepEqual(await ask(door, it.store, 'all'), json(theirs.all()), commit);
      assert.equal(await ask(door, it.store, 'tokenOk', one[it.id], file === CLAIMS ? 't' : 'token'), true);
      if (one.signed) assert.equal(await ask(door, 'allowances', 'permissionHolder', one.account.toLowerCase(), '0x7'), theirs.permissionHolder(one.account.toLowerCase(), '0x7') ?? null, commit);
      if (it.one[0] === 'update') {
        theirs.update(one[it.id], it.one[1]);
        await step(door, it.store, ['update', one[it.id], it.one[1], NOW]);
        assert.deepEqual(readLines(mine, file), readLines(other, file), commit);
      } else await step(door, it.store, adds(it.store, id('new', 1)));
    }
    const now = await ask(door, LINE_STORES.find((s) => s.file === file)?.store ?? (file === REFERRALS ? 'referrals' : 'residents'), 'all');
    assert.deepEqual(await door.ask('b', [mine, 100, NOW]), []);
    assert.deepEqual(await ask(door, LINE_STORES.find((s) => s.file === file)?.store ?? (file === REFERRALS ? 'referrals' : 'residents'), 'all'), now);
  }
});

test('one change books one event, so a door in TypeScript that goes on from any moment counts no payout twice', { skip }, async (t) => {
  const events: Step[] = [['book', 1, 'paid', WALLETS[0], '100', 'p1'], ['book', 2, 'paid', WALLETS[0], '50', 'p2']];
  // Whole events that are booked, and whether `key-events.at` has the last of them.
  for (const [booked, isNoted] of [[0, true], [1, false], [1, true], [2, false], [2, true]] as const) {
    const dir = folder(t);
    const to = logged(new EventLog(dir, () => NOW));
    to.paid({ address: WALLETS[0]!, amount: 100n, payoutId: 'p1' } as never);
    to.paid({ address: WALLETS[0]!, amount: 50n, payoutId: 'p2' } as never);
    const door = await opened(t, dir);
    await step(door, 'referrals', ['accrue', WALLETS[0], '1000', NOW]);
    const was = await seen(door, 'referrals');
    // Two together are declined, whatever else is in the change, and nothing of it stays.
    assert.deepEqual(await step(door, 'referrals', ['accrue', WALLETS[0], '1', NOW], ...events), { bad: 'SecondEvent' });
    assert.deepEqual(await seen(door, 'referrals'), was);
    for (let n = 1; n <= booked; n++) {
      assert.deepEqual(await step(door, 'referrals', events[n - 1]!), [true]);
      if (n < booked || isNoted) writeFileSync(join(dir, 'key-events.at'), String(n));
    }
    // Those that are booked already are no second one.
    if (booked === 2) assert.deepEqual(await step(door, 'referrals', ...events), [false, false]);
    door.stop();
    const theirs = new ReferralStore(join(dir, REFERRALS));
    bookLeftOver(dir, theirBooks(theirs));
    assert.equal(String(new ReferralStore(join(dir, REFERRALS)).get(WALLETS[0]!)!.paid), '150', `${booked} ${isNoted}`);
  }
});

/** How many calls of this name `run` makes, by strace. */
async function calls(t: TestContext, call: string, run: (door: Asker) => Promise<unknown>): Promise<number> {
  const log = join(folder(t), 'log');
  const door = await opened(t, folder(t), [], ['strace', '-f', '-e', `trace=${call}`, '-o', log]);
  await run(door);
  await door.end();
  return readFileSync(log, 'utf8').split('\n').filter((line) => line.includes(`${call}(`)).length;
}
const until = async (is: () => boolean): Promise<void> => {
  for (const end = Date.now() + 5000; !is();) {
    if (Date.now() > end) throw new Error('it did not come');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
const claimOf = (at: string, report: string): Step => ['add', at, 'rent-cold', { payoutWallet: WALLETS[0], leaseId: id('lease', 1), report }, 'token', null, NOW];

test('a claim whose write failed is taken out, and never the line of the operator after it', { skip: skip || noStrace }, async (t) => {
  const [one, two] = [id('claim', 1), id('claim', 2)];
  const setUp = (door: Asker): Promise<unknown> => step(door, 'bounties', claimOf(one, 'x'));
  const lines = await calls(t, 'fdatasync', async (door) => { await setUp(door); await step(door, 'bounties', claimOf(two, 'x'.repeat(3000))); });
  const others = await calls(t, 'fsync', async (door) => { await setUp(door); await step(door, 'bounties', claimOf(two, 'x'.repeat(3000))); });
  const dir = folder(t);
  // The sync of the line fails, and then that of taking it out, once.
  const door = await opened(t, dir, [], ['strace', '-f', '-o', '/dev/null', '-e', 'trace=fsync,fdatasync', '-e', `inject=fdatasync:error=EIO:when=${lines}`, '-e', `inject=fsync:error=EIO:when=${others + 1}`]);
  await setUp(door);
  assert.match((await step(door, 'bounties', claimOf(two, 'x'.repeat(3000)))).bad, /^Unwritten/);
  const out: string[] = [];
  assert.equal(bountiesCommand(['paid', one, TX], { CHARTER_DATA_DIR: dir }, () => NOW, (m) => out.push(m)), 0, out.join());
  for (let i = 0; i < 2; i++) assert.deepEqual((await ask(door, 'bounties', 'all')).map((it: any) => [it.claimId, it.state]), [[one, 'paid']]);
  assert.deepEqual(await step(door, 'bounties', claimOf(id('claim', 3), 'y')), [null]);
  assert.deepEqual(new BountyStore(join(dir, CLAIMS), () => NOW).all().map((it) => [it.claimId, it.state]), [[one, 'paid'], [id('claim', 3), 'pending']]);
});

test('a line of the operator that comes while a part of a claim is in the file stays', { skip: skip || noStrace || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  // The command looks at the file when it starts, and then adds its line. The part of the claim comes before both, or in between.
  for (const isBetween of [false, true]) {
    const dir = folder(t, SMALL_DISK);
    const file = join(dir, CLAIMS);
    const one = id('claim', 1);
    const door = await opened(t, dir, [], ['strace', '-f', '-o', '/dev/null', '-e', 'trace=write', '-P', file, '-e', 'inject=write:delay_exit=700000']);
    await step(door, 'bounties', claimOf(one, 'x'));
    const [size, filler] = [statSync(file).size, join(dir, 'filler')];
    const paid = `${JSON.stringify({ ...new BountyStore(file, () => NOW).get(one), state: 'paid', payoutTx: TX })}\n`;
    writeFileSync(filler, Buffer.alloc(1));
    try { for (;;) appendFileSync(filler, Buffer.alloc(4096)); } catch { /* It is full. */ }
    const adding = step(door, 'bounties', claimOf(id('claim', 2), 'x'.repeat(7000)));
    await until(() => statSync(file).size > size);
    rmSync(filler);
    if (isBetween) appendFileSync(file, paid);
    else assert.equal(bountiesCommand(['paid', one, TX], { CHARTER_DATA_DIR: dir }, () => NOW, () => {}), 0);
    assert.deepEqual(await adding, { bad: 'Unwritten WriteZero' });
    const want = [[one, 'paid']];
    assert.deepEqual((await ask(door, 'bounties', 'all')).map((it: any) => [it.claimId, it.state]), want, String(isBetween));
    assert.deepEqual(await step(door, 'bounties', claimOf(id('claim', 3), 'y')), [null]);
    assert.deepEqual(new BountyStore(file, () => NOW).all().map((it) => [it.claimId, it.state]), [...want, [id('claim', 3), 'pending']]);
    door.stop();
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
  }
});

test('spaces that were written in part, or not synced, are known for the door\'s own and written again', { skip: skip || noStrace }, async (t) => {
  const [one, two] = [id('claim', 1), id('claim', 2)];
  /** A door that could not sync its second claim, and then could not write over it (`write`) or not sync that (`fsync`). `log` has each write to the file and each sync of it from then on. */
  const failed = async (fails: string): Promise<{ door: Asker; file: string; first: Buffer; claim: Buffer; writes: () => number }> => {
    const [dir, log] = [folder(t), join(folder(t), 'log')];
    const file = join(dir, CLAIMS);
    const door = await opened(t, dir, [], ['strace', '-f', '-o', log, '-e', 'trace=write,fsync,fdatasync', '-P', file, '-e', 'inject=fdatasync:error=EIO:when=2', '-e', `inject=${fails}`]);
    await step(door, 'bounties', claimOf(one, 'x'));
    const first = readFileSync(file);
    assert.match((await step(door, 'bounties', claimOf(two, 'y'.repeat(300)))).bad, /^Unwritten/);
    const claim = Buffer.from(JSON.stringify({ claimId: two, bountyId: 'rent-cold', state: 'pending' }).slice(0, -1));
    return { door, file, first, claim, writes: () => readFileSync(log, 'utf8').split('\n').filter((line) => / write\(/.test(line)).length };
  };
  const states = async (door: Asker): Promise<string[][]> => (await ask(door, 'bounties', 'all')).map((it: any) => [it.claimId, it.state]);
  const paid = (file: string): Buffer => Buffer.from(`${JSON.stringify({ ...new BountyStore(file, () => NOW).get(one), state: 'paid', payoutTx: TX })}\n`);

  // The first try wrote some of the spaces: the next one writes them all.
  {
    const { door, file, first, claim } = await failed('write:error=EIO:when=3');
    const whole = readFileSync(file);
    assert.ok(whole.subarray(first.length).toString().startsWith(claim.toString()), whole.toString());
    writeFileSync(file, Buffer.concat([first, Buffer.alloc(100, ' '), whole.subarray(first.length + 100)]));
    assert.deepEqual(await states(door), [[one, 'pending']]);
    assert.equal(readFileSync(file, 'utf8'), `${first.toString()}${' '.repeat(whole.length - first.length - 1)}\n`);
  }
  // The same where only a part of the claim is there, and a line of the operator right behind it.
  {
    const { door, file, first } = await failed('write:error=EIO:when=3');
    const [whole, line] = [readFileSync(file), paid(file)];
    writeFileSync(file, Buffer.concat([first, Buffer.alloc(20, ' '), whole.subarray(first.length + 20, first.length + 150), line]));
    assert.deepEqual(await states(door), [[one, 'paid']]);
    assert.equal(readFileSync(file, 'utf8'), `${first.toString()}${' '.repeat(150)}${line.toString()}`);
  }
  // All were written and not synced: they are written again, also when a line of the operator is there by now.
  for (const isAfter of [false, true]) {
    const { door, file, first, writes } = await failed('fsync:error=EIO:when=1');
    const [before, count] = [readFileSync(file), writes()];
    const line = isAfter ? paid(file) : Buffer.alloc(0);
    appendFileSync(file, line);
    assert.deepEqual(await states(door), [[one, isAfter ? 'paid' : 'pending']]);
    assert.equal(writes(), count + 1, String(isAfter));
    assert.equal(readFileSync(file, 'utf8'), before.toString() + line.toString());
    assert.equal(before.subarray(first.length).toString().trim(), '');
  }
  // Nothing was written over yet, and a whole line of the operator follows: all stays as it is.
  {
    const { door, file } = await failed('write:error=EIO:when=3');
    const line = paid(file);
    appendFileSync(file, line);
    const before = readFileSync(file, 'utf8');
    assert.deepEqual(await states(door), [[one, 'paid'], [two, 'pending']]);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
});

const listTwo: Step[] = [['put', randomResident(seeded(1), 1)], ['put', randomResident(seeded(1), 2)]];
const removed = (dir: string, n: number): void => { const out: string[] = []; residentsCommand(['remove', home(n)], { CHARTER_DATA_DIR: dir }, (m) => out.push(m)); assert.deepEqual(out, [`removed ${home(n)}`]); };
const homesIn = (dir: string): string[] => new ResidentStore(join(dir, RESIDENTS)).all().map((it) => it.homeId);

test('a home that the operator removes right after the door wrote the list stays removed', { skip: skip || noStrace }, async (t) => {
  const dir = folder(t);
  await step(await opened(t, dir), 'residents', ...listTwo);
  const door = await opened(t, dir, [], ['strace', '-f', '-o', '/dev/null', '-e', 'trace=rename,renameat,renameat2', '-e', 'inject=rename,renameat,renameat2:delay_exit=700000']);
  const changing = step(door, 'residents', ['cardOk', home(1), NOW + 9]);
  await until(() => readFileSync(join(dir, RESIDENTS), 'utf8').includes(String(NOW + 9)));
  removed(dir, 2);
  assert.deepEqual(await changing, [null]);
  assert.equal(await ask(door, 'residents', 'get', home(2)), null);
  await step(door, 'residents', ['cardOk', home(1), NOW + 10]);
  assert.deepEqual(homesIn(dir), [home(1)]);
});

test('a home that the operator removes while the door makes the new list stays removed: the change begins again', { skip: skip || noStrace }, async (t) => {
  const dir = folder(t);
  await step(await opened(t, dir), 'residents', ...listTwo);
  const next = join(dir, `${RESIDENTS}.tmp-rt`);
  const door = await opened(t, dir, [], ['strace', '-f', '-o', '/dev/null', '-e', 'trace=fsync', '-P', next, '-e', 'inject=fsync:delay_enter=700000']);
  const changing = step(door, 'residents', ['cardOk', home(1), NOW + 9]);
  await until(() => existsSync(next));
  removed(dir, 2);
  assert.deepEqual(await changing, [null]);
  assert.deepEqual(homesIn(dir), [home(1)]);
  assert.equal(new ResidentStore(join(dir, RESIDENTS)).get(home(1))!.cardSeenAt, NOW + 9);
});

test('a list whose name could not be synced goes back, so an hour that is counted again counts once', { skip: skip || noStrace }, async (t) => {
  const it = randomResident(seeded(1), 1);
  const tick: Step = ['countTick', it.leaseId, it.wallet];
  const last = await calls(t, 'fsync', async (door) => { await step(door, 'residents', ['put', it]); await step(door, 'residents', tick); });
  const dir = folder(t);
  const door = await opened(t, dir, [], ['strace', '-f', '-o', '/dev/null', '-e', 'trace=fsync', '-e', `inject=fsync:error=EIO:when=${last}`]);
  await step(door, 'residents', ['put', it]);
  assert.match((await step(door, 'residents', tick)).bad, /^Unwritten/);
  assert.equal(new ResidentStore(join(dir, RESIDENTS)).get(it.homeId)!.selfPaidHours, it.selfPaidHours);
  assert.deepEqual(await step(door, 'residents', tick), [null]);
  assert.equal(new ResidentStore(join(dir, RESIDENTS)).get(it.homeId)!.selfPaidHours, it.selfPaidHours + 1);
});

test('of what a wallet signed only the members that are known are kept, and of the file all', { skip }, async (t) => {
  const dir = folder(t);
  const door = await opened(t, dir);
  await step(door, 'allowances', adds('allowances', 'a'));
  let deep: unknown = 1;
  for (let i = 0; i < 58; i++) deep = [deep];
  const good = { ...signed(WALLETS[0]!, '0x07'), permissionHash: TX };
  const more = { ...good, later: deep, permission: { ...good.permission, later: deep } };
  assert.deepEqual(await step(door, 'allowances', ['update', 'a', { state: 'approved', signed: more, account: WALLETS[0] }, NOW]), [null]);
  assert.deepEqual(readLines(dir, ALLOWANCES).at(-1).signed, good);
  assert.deepEqual(await door.ask('b', [dir, 100, NOW]), []);
  assert.equal((await ask(door, 'allowances', 'get', 'a')).state, 'approved');
  // One that has not all of them is none.
  for (const name of ['signature', 'chainId', 'permission']) assert.deepEqual(await step(door, 'allowances', ['update', 'a', { signed: { ...good, [name]: undefined } }, NOW]), { bad: 'signed' }, name);
  for (const name of Object.keys(good.permission)) assert.deepEqual(await step(door, 'allowances', ['update', 'a', { signed: { ...good, permission: { ...good.permission, [name]: undefined } } }, NOW]), { bad: 'signed' }, name);
  // What a later version put in the file stays.
  const kept = { ...good, later: LATER, permission: { ...good.permission, later: LATER } };
  writeFileSync(join(dir, ALLOWANCES), lines([{ ...first.allowance, state: 'approved', signed: kept, account: WALLETS[0] }]));
  await door.ask('b', [dir, 100, NOW]);
  await step(door, 'allowances', ['update', first.allowance.allowanceId, { reason: 'x' }, NOW]);
  assert.deepEqual(readLines(dir, ALLOWANCES).at(-1).signed, json(kept));
});

test('the folders of an output and a receipt are on the disk with them', { skip: skip || noStrace }, async (t) => {
  const [dir, log, lease] = [folder(t), join(folder(t), 'log'), id('lease', 1)];
  const door = await opened(t, dir, [], ['strace', '-f', '-y', '-e', 'trace=fsync', '-o', log]);
  const synced = (): string[] => [...readFileSync(log, 'utf8').matchAll(/fsync\(\d+<([^>]*)>/g)].map((m) => m[1]!);
  await ask(door, 'papers', 'storePart', lease, 1, { part: 1, parts: 2, data: 'YWI=' });
  const ofPart = synced();
  await ask(door, 'papers', 'storeReceipt', lease, '{}');
  await door.end();
  const ofReceipt = synced().slice(ofPart.length);
  for (const at of [dir, join(dir, 'output'), join(dir, 'output', lease)]) assert.ok(ofPart.includes(at), `${at} ${ofPart.join()}`);
  for (const at of [dir, join(dir, 'receipts')]) assert.ok(ofReceipt.includes(at), `${at} ${ofReceipt.join()}`);
});
