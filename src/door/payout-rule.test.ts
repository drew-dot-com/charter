import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import { CoreShadow, type PayoutCore } from './core-shadow.js';
import { utcDay } from './ledger.js';
import { payoutAnswerText, payoutFields, payoutVerdict, type PayoutQuestion } from './payout-rule.js';
import { errorReason } from './redact.js';
import { REFERRALS_FILE, ReferralStore } from './referrals.js';
import { applyReferralOps, holdOpenIntents, PAYOUTS_FILE, PayoutLog, payoutOnce, REFERRAL_OPS_FILE, type PayoutDeps, type SendResult } from './referral-payouts.js';
import { coreRunsHere, FAKE_CORE, nodeProgram } from './test-core.js';

const TOP = (1n << 64n) - 1n;
const q = (o: Partial<PayoutQuestion>): PayoutQuestion => ({ owed: 200_000n, left: 5_000_000n, min: 100_000n, balance: 100_000_000n, keep: 5_000_000n, ...o });

test('a payout inside what is owed, the day\'s cap and the float pays what is owed', () => {
  assert.deepEqual(payoutVerdict(q({})), { pay: 200_000n });
  assert.equal(payoutAnswerText(payoutVerdict(q({}))), 'pay 200000');
  assert.deepEqual(payoutFields(q({ owed: 1n, left: 2n, min: 3n, balance: 4n, keep: 5n })), [1n, 2n, 3n, 4n, 5n]);
});

test('the day\'s cap has less room: a part of what is owed, never under the minimum', () => {
  assert.deepEqual(payoutVerdict(q({ owed: 200_000n, left: 150_000n })), { pay: 150_000n });
  assert.deepEqual(payoutVerdict(q({ owed: 200_000n, left: 100_000n })), { pay: 100_000n }, 'the minimum exactly');
  assert.deepEqual(payoutVerdict(q({ owed: 200_000n, left: 99_999n })), { no: 'min' });
  assert.deepEqual(payoutVerdict(q({ left: 0n })), { no: 'min' });
  assert.deepEqual(payoutVerdict(q({ owed: 99_999n })), { no: 'min' });
  assert.equal(payoutAnswerText({ no: 'min' }), 'no min');
  // A minimum of 0 never pays nothing.
  assert.deepEqual(payoutVerdict(q({ min: 0n, left: 0n })), { no: 'min' });
  assert.deepEqual(payoutVerdict(q({ min: 0n, owed: 0n })), { no: 'min' });
  assert.deepEqual(payoutVerdict(q({ min: 0n, owed: 1n })), { pay: 1n });
});

test('a payout that would take the wallet under its float is short; one that leaves it the float exactly is paid', () => {
  assert.deepEqual(payoutVerdict(q({ balance: 5_200_000n })), { pay: 200_000n });
  assert.deepEqual(payoutVerdict(q({ balance: 5_199_999n })), { no: 'short' });
  assert.deepEqual(payoutVerdict(q({ balance: 0n })), { no: 'short' });
  assert.deepEqual(payoutVerdict(q({ balance: 4_000_000n, keep: 5_000_000n })), { no: 'short' }, 'a balance under the float itself');
  assert.equal(payoutAnswerText({ no: 'short' }), 'no short');
  // Too little owed or left comes first, as payoutOnce skipped it before reading the balance.
  assert.deepEqual(payoutVerdict(q({ left: 0n, balance: 0n })), { no: 'min' });
});

test('payout numbers at the top of 64 bits: no wrapped sum ever pays, and a number no line can carry is too_big', () => {
  assert.deepEqual(payoutVerdict(q({ owed: TOP, left: TOP, min: 0n, balance: TOP, keep: TOP })), { no: 'short' });
  assert.deepEqual(payoutVerdict(q({ owed: TOP, left: TOP, min: 0n, balance: TOP, keep: 1n })), { no: 'short' });
  assert.deepEqual(payoutVerdict(q({ owed: TOP - 1n, left: TOP, min: 0n, balance: TOP, keep: 1n })), { pay: TOP - 1n });
  assert.deepEqual(payoutVerdict(q({ owed: TOP, left: TOP, min: TOP, balance: TOP, keep: 0n })), { pay: TOP });
  assert.deepEqual(payoutVerdict(q({ balance: TOP + 1n })), { no: 'too_big' });
  assert.deepEqual(payoutVerdict(q({ left: -1n })), { no: 'too_big' });
  assert.equal(payoutAnswerText({ no: 'too_big' }), 'no too_big');
});

/** payoutOnce's decision before it was a function, kept here word for word as a second opinion. */
function before(x: PayoutQuestion): bigint | 'min' | 'short' {
  const amount = x.owed < x.left ? x.owed : x.left;
  if (amount < x.min || amount <= 0n) return 'min';
  if (x.balance - amount < x.keep) return 'short';
  return amount;
}

test('100,000 random questions: the rule pays what payoutOnce paid before it, and only inside every limit', () => {
  let s = 3;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n, 100_000n, 5_000_000n][below(40)] ?? BigInt(below(400)) * 25_000n + BigInt(below(3));
  const counts = { pay: 0, min: 0, short: 0 };
  for (let run = 0; run < 100_000; run++) {
    const x: PayoutQuestion = { owed: num(), left: num(), min: num(), balance: num(), keep: num() };
    const said = payoutVerdict(x);
    assert.ok(!('no' in said && said.no === 'too_big'), 'every number fits');
    counts['pay' in said ? 'pay' : (said.no as 'min' | 'short')]++;
    assert.equal('pay' in said ? said.pay : said.no, before(x), JSON.stringify(payoutFields(x).map(String)));
    if ('pay' in said) {
      const a = said.pay;
      assert.ok(a > 0n && x.min <= a && a <= x.owed && a <= x.left && a + x.keep <= x.balance);
    }
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 1000, `${k}: ${v}`);
});

/** Questions whose numbers sit where the rule turns: beside each other, beside 0 and beside 2^64, and anywhere. */
function hard(n: number, seed: number): PayoutQuestion[] {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const near = (v: bigint): bigint => (rnd() % 6 === 0 ? any() : clip(v + BigInt(rnd() % 7) - 3n));
  const top = (): bigint => TOP - BigInt(rnd() % 3);
  return Array.from({ length: n }, () => {
    const owed = rnd() % 8 === 0 ? top() : rnd() % 2 ? BigInt(rnd() % 30) : any();
    const left = rnd() % 3 === 0 ? near(owed) : rnd() % 8 === 0 ? top() : any();
    const amount = owed < left ? owed : left;
    const min = rnd() % 3 ? near(amount) : BigInt(rnd() % 10);
    const keep = rnd() % 8 === 0 ? top() : rnd() % 2 ? BigInt(rnd() % 30) : any();
    const balance = rnd() % 4 ? near(clip(amount + keep)) : rnd() % 3 === 0 ? top() : any();
    return { owed, left, min, balance, keep };
  });
}

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 8 as payoutVerdict does', { skip: coreRunsHere() }, () => {
  const qs = hard(200_000, 29);
  const got = ask(qs.map((x, i) => `8 ${i} ${payoutFields(x).join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = payoutAnswerText(payoutVerdict(x));
    const k = want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `8 ${i} ${want}`, payoutFields(x).join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['pay', 'no min', 'no short']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 8 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '8 7 200000 5000000 100000 5200000 5000000';
  assert.equal(ask(`${good}\n8 8 200000 5000000 100000 5199999 5000000\n8 9 200000 99999 100000 5200000 5000000\n`), '8 7 pay 200000\n8 8 no short\n8 9 no min\n');
  const bad = [good + ' ', good + ' 1', '8 7 200000 5000000 100000 5200000', good.replace(' 100000', ' 0100000'), good.replace(' 5200000', ' 18446744073709551616'), good.replace('8 7', '8 -7')];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

// ---- Payout runs: payoutOnce as the door runs it, with random accruals, days, balances and send outcomes

/** A small seeded generator (mulberry32), so a failing run is replayed from its seed. */
function seeded(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n);
  };
}

const RUNS = 30;
const STEPS = 40;
const DAY = 86_400_000;

async function quietly(alert: (s: string) => Promise<void>, m: string): Promise<void> {
  try {
    await alert(m);
  } catch {
    // an alert that cannot be raised must not stop the run
  }
}

/** payoutOnce before kind 8, kept here word for word (but for the two helpers above and below) as a second opinion. */
async function payoutOnceBefore(d: PayoutDeps): Promise<void> {
  const unresolved = (id: string) => `unresolved payout ${id}`;
  try {
    applyReferralOps(d);
    await holdOpenIntents(d);
    let balance: bigint;
    try {
      balance = await d.balance();
    } catch {
      await quietly(d.alert, 'referral payout skipped: balance unreadable');
      return;
    }
    const due = d.store
      .all()
      .filter((r) => r.held === undefined && r.earned - r.paid > 0n && r.earned - r.paid >= d.cfg.minPayout)
      .sort((x, y) => (x.owedSince ?? Infinity) - (y.owedSince ?? Infinity));
    for (const r of due) {
      const to = r.address as `0x${string}`;
      const at = d.now();
      const left = d.cfg.dailyCap - d.log.intendedOn(utcDay(at));
      const owed = r.earned - r.paid;
      const amount = owed < left ? owed : left;
      if (amount < d.cfg.minPayout || amount <= 0n) continue;
      let fresh: bigint;
      try {
        fresh = await d.balance();
      } catch {
        await quietly(d.alert, 'referral payout skipped: balance unreadable');
        return;
      }
      if (fresh < balance) balance = fresh;
      if (balance - amount < d.cfg.keep) {
        await quietly(d.alert, `referral payout skipped: wallet short for ${to}`);
        continue;
      }
      const id = d.log.intent(to, amount, at);
      let res: SendResult;
      try {
        res = await d.send(to, amount);
      } catch (e) {
        res = { status: 'unknown', reason: errorReason(e) };
      }
      if (res.status === 'sent') {
        d.store.markPaid(to, amount, id);
        d.log.sent(id, res.tx, d.now());
        balance -= amount;
        try {
          d.info(`referral payout: ${amount} micro-USDC to ${to}, tx ${res.tx}`);
        } catch {
          // a log line must not stop the run
        }
      } else if (res.status === 'reverted') {
        d.store.hold(to, 'transfer reverted');
        d.log.failed(id, 'reverted', d.now());
        await quietly(d.alert, `referral payout reverted: ${amount} micro-USDC to ${to}; address held`);
      } else if (res.status === 'not_sent') {
        d.log.failed(id, res.reason, d.now());
        await quietly(d.alert, `referral payout not sent: ${amount} micro-USDC to ${to}: ${res.reason}; retried next run`);
      } else {
        d.store.hold(to, unresolved(id));
        await quietly(d.alert, `referral payout unresolved: ${id}, ${amount} micro-USDC to ${to}: ${res.reason}; address held`);
        return;
      }
    }
  } catch (e) {
    await quietly(d.alert, `referral payout run failed: ${errorReason(e)}`);
  }
}

const TX = ('0x' + '12'.repeat(32)) as `0x${string}`;

/**
 * Random runs of payoutOnce (or `run`): referrers earn, days pass, the wallet's balance moves between reads (host deposits
 * leave it, the operator tops it up), reads fail, sends are sent, revert, are not sent or are unknown, the operator releases
 * held addresses and closes open intents. Every call the run makes to the wallet and to the alert is written down, in
 * order, and every send is checked against the door's own records. CHARTER_PAYOUT_SEEDS=1-2000 (or one seed) runs those.
 */
async function payoutRuns(o: { core?: PayoutCore; run?: (d: PayoutDeps) => Promise<void> } = {}): Promise<string[]> {
  const run = o.run ?? payoutOnce;
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_PAYOUT_SEEDS ?? `1-${RUNS}`).split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    const below = seeded(seed);
    const dir = mkdtempSync(join(tmpdir(), 'payout-runs-'));
    const cfg = { minPayout: BigInt(below(4)) * 50_000n, dailyCap: BigInt(below(8)) * 400_000n + BigInt(below(3)), keep: BigInt(below(6)) * 1_000_000n };
    const addresses = Array.from({ length: 2 + below(4) }, (_, i) => '0x' + `${i + 1}`.repeat(40));
    let now = Date.UTC(2027, 0, 1) + below(DAY);
    let bal = BigInt(below(12)) * 1_000_000n;
    let lastRead = 0n;
    /** In charge, the balance is read once more after a yes: here it has not moved, so the runs compare with the door alone. */
    let again = false;
    const core: PayoutCore | undefined = o.core && { ...o.core, decide: async (...q) => (again = await o.core!.decide(...q)) };
    const log: string[] = [];
    const d: PayoutDeps = {
      store: new ReferralStore(join(dir, REFERRALS_FILE)),
      log: new PayoutLog(join(dir, PAYOUTS_FILE)),
      opsFile: join(dir, REFERRAL_OPS_FILE),
      cfg,
      balance: async () => {
        if (again) {
          again = false;
          return lastRead;
        }
        if (below(15) === 0) {
          log.push('balance unreadable');
          throw new Error('rpc down');
        }
        // A host channel deposit leaves the wallet while the run is in flight.
        if (below(4) === 0) bal -= bal < 700_000n ? bal : BigInt(below(8)) * 100_000n;
        lastRead = bal;
        log.push(`balance ${bal}`);
        return bal;
      },
      send: async (addr, amount) => {
        // What the door's records say at the send: the intent is written, the store not yet paid.
        const owed = d.store.owed(addr);
        assert.ok(amount > 0n && amount >= cfg.minPayout && amount <= owed, `seed ${seed}: ${amount} of ${owed}: ${log.join(', ')}`);
        assert.ok(d.log.intendedOn(utcDay(now)) <= cfg.dailyCap, `seed ${seed}: past the day's cap: ${log.join(', ')}`);
        assert.ok(amount + cfg.keep <= lastRead, `seed ${seed}: ${amount} leaves less than ${cfg.keep} of ${lastRead}: ${log.join(', ')}`);
        const out = below(12);
        const res: SendResult | 'throw' =
          out < 8 ? { status: 'sent', tx: TX } : out === 8 ? { status: 'reverted' } : out === 9 ? { status: 'not_sent', reason: 'nonce' } : out === 10 ? { status: 'unknown', reason: 'timeout' } : 'throw';
        log.push(`send ${addr.slice(2, 3)} ${amount} ${typeof res === 'string' ? res : res.status}`);
        if (res === 'throw') throw new Error('boom');
        if (res.status === 'sent') bal -= amount;
        return res;
      },
      now: () => now,
      info: () => undefined,
      alert: async (m) => void log.push(`alert ${m.replace(/[0-9a-f]{32}/, '<id>').replace(/0x(\d)\1{39}/g, '$1')}`),
      ...(core ? { core } : {}),
    };
    for (let step = 0; step < STEPS; step++) {
      const act = below(10);
      if (act < 4) {
        const a = addresses[below(addresses.length)]!;
        d.store.accrue(a, BigInt(1 + below(30)) * 10_000n + BigInt(below(2)), now);
      } else if (act < 7) {
        log.push('run');
        await run(d);
      } else if (act === 7) {
        now += below(3) === 0 ? DAY / 2 : 3_600_000;
      } else if (act === 8) {
        bal += BigInt(below(6)) * 1_000_000n;
      } else {
        // The operator: an open intent is closed as failed, and a held address released.
        for (const p of d.log.open()) d.log.failed(p.id, 'operator', now);
        d.store.release(addresses[below(addresses.length)]!);
        log.push('operator');
      }
    }
    story.push(`seed ${seed}: ${log.join(', ')}`);
  }
  return story;
}

let alone: Promise<string[]> | undefined;
const doorAlone = (): Promise<string[]> => (alone ??= payoutRuns());

test('payout runs: with kind 8 off, payoutOnce reads, sends and alerts exactly as it did before kind 8, and inside every limit', async () => {
  const runs = await doorAlone();
  assert.deepEqual(runs, await payoutRuns({ run: payoutOnceBefore }));
  const all = runs.join(' ');
  for (const k of ['send', 'wallet short', 'balance unreadable', 'reverted', 'not sent', 'unresolved']) assert.ok(all.split(k).length > 10, `${k}: ${all.split(k).length - 1}`);
});

const inCharge = (o: { program: string; args?: string[] }) => {
  const dir = mkdtempSync(join(tmpdir(), 'payout-core-'));
  return new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), referral: 'on', answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...o });
};

test('payout runs with kind 8 in charge: the same reads, sends and alerts as the door alone, every payout asked', async () => {
  const core = inCharge(nodeProgram(FAKE_CORE));
  try {
    assert.deepEqual(await payoutRuns({ core: core.referrals! }), await doorAlone());
    assert.ok(core.counts.asked > 50, String(core.counts.asked));
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('payout runs, the real charter-core in charge: the same reads, sends and alerts as the door alone, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const core = inCharge({ program: CORE_PROGRAM });
  try {
    const without = await doorAlone();
    assert.deepEqual(await payoutRuns({ core: core.referrals! }), without);
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
    console.log(`${CORE_PROGRAM}, referral on: ${without.length} runs, ${core.counts.asked} payouts asked, all as the door alone`);
  } finally {
    await core.stop();
  }
});

// ---- Kind 8 in charge and in shadow, around payoutOnce

const A = '0x' + 'aa'.repeat(20);
const B = '0x' + 'bb'.repeat(20);

function rig(core: PayoutCore | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'payout-kind8-'));
  const calls: string[] = [];
  let bal = 100_000_000n;
  const d: PayoutDeps = {
    store: new ReferralStore(join(dir, REFERRALS_FILE)),
    log: new PayoutLog(join(dir, PAYOUTS_FILE)),
    opsFile: join(dir, REFERRAL_OPS_FILE),
    cfg: { minPayout: 100_000n, dailyCap: 5_000_000n, keep: 5_000_000n },
    balance: async () => (calls.push(`balance ${bal}`), bal),
    send: async (to, amount) => (calls.push(`send ${to} ${amount}`), { status: 'sent', tx: TX }),
    now: () => Date.UTC(2027, 0, 1, 12),
    info: () => undefined,
    alert: async (m) => void calls.push(`alert ${m}`),
    ...(core ? { core } : {}),
  };
  return { dir, d, calls, setBalance: (b: bigint) => (bal = b) };
}

const payoutLines = (dir: string): string[] => (existsSync(join(dir, PAYOUTS_FILE)) ? readFileSync(join(dir, PAYOUTS_FILE), 'utf8').trim().split('\n').filter(Boolean) : []);

test('kind 8 in charge, a program that is silent, refuses or differs: nothing sent, no intent, still owed with its owedSince, alerted; the next run pays', async () => {
  const silent = nodeProgram("process.stdin.on('data', () => {})");
  const refuses = nodeProgram(FAKE_CORE.replace("' pay ' + amount", "' no short'"));
  const differs = nodeProgram(FAKE_CORE.replace("' pay ' + amount", "' pay ' + (amount + 1n)"));
  for (const [name, how] of Object.entries({ silent, refuses, differs })) {
    const dir = mkdtempSync(join(tmpdir(), 'payout-unfit-'));
    const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), referral: 'on', answerMs: 200, waitMs: 400, log: () => undefined, ...how });
    try {
      const r = rig(core.referrals);
      r.d.store.accrue(A, 200_000n, 7);
      r.d.store.accrue(B, 300_000n, 9);
      await payoutOnce(r.d);
      assert.deepEqual(r.calls.filter((c) => c.startsWith('send')), [], name);
      assert.deepEqual(payoutLines(r.dir), [], `${name}: no intent is written`);
      assert.deepEqual(r.d.log.open(), [], name);
      assert.equal(r.d.store.owed(A), 200_000n, name);
      assert.equal(r.d.store.get(A)?.owedSince, 7, name);
      assert.equal(r.d.store.get(A)?.held, undefined, `${name}: not held`);
      assert.equal(r.d.store.owed(B), 300_000n, name);
      // The run ends at the first payout without a yes, so B is not asked about in this run.
      assert.deepEqual(r.calls.filter((c) => c.startsWith('alert')), [`alert referral payout held: charter-core gave no yes to 200000 micro-USDC to ${A}; still owed, tried again next run`], name);
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { blocked: number; why: string; what: string };
      assert.equal(state.blocked, 1, name);
      assert.equal(state.what, 'a referral payout was not sent', name);
      assert.match(state.why, new RegExp(`pay 200000 to ${A}`), name);
      // The door alone, the next run: A and B are paid in full.
      const next = rig(undefined);
      Object.assign(next.d, { store: r.d.store, log: r.d.log });
      await payoutOnce(next.d);
      assert.deepEqual(next.calls.filter((c) => c.startsWith('send')), [`send ${A} 200000`, `send ${B} 300000`], name);
    } finally {
      await core.stop();
    }
  }
});

test('kind 8 in charge: asked after the balance is re-read, with the lower balance, and the amount sent is the amount asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payout-order-'));
  const said: string[] = [];
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), referral: 'on', answerMs: 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE) });
  const asked: string[] = [];
  const referrals = core.referrals!;
  const spy: PayoutCore = {
    inCharge: true,
    ask: referrals.ask,
    decide: async (to, x, ours) => {
      asked.push(`${to} ${payoutFields(x).join(' ')} ${payoutAnswerText(ours)}`);
      return referrals.decide(to, x, ours);
    },
  };
  try {
    const r = rig(spy);
    r.d.store.accrue(A, 200_000n, 1);
    r.d.store.accrue(B, 300_000n, 2);
    // The first read says 100 USDC, the re-read before A 6 USDC: A is asked about with 6, and paid.
    let reads = 0;
    r.d.balance = async () => (reads++ === 0 ? 100_000_000n : 6_000_000n);
    r.d.send = async (to, amount) => (said.push(`send ${to} ${amount}`), { status: 'sent', tx: TX });
    await payoutOnce(r.d);
    assert.deepEqual(asked, [`${A} 200000 5000000 100000 6000000 5000000 pay 200000`, `${B} 300000 4800000 100000 5800000 5000000 pay 300000`]);
    assert.deepEqual(said, [`send ${A} 200000`, `send ${B} 300000`]);
    // The intent is written after the yes, for the amount asked.
    const lines = payoutLines(r.dir).map((l) => JSON.parse(l) as { state: string; amount?: string });
    assert.deepEqual(lines.map((l) => [l.state, l.amount]), [['intent', '200000'], ['sent', undefined], ['intent', '300000'], ['sent', undefined]]);
  } finally {
    await core.stop();
  }
});

test('kind 8 in charge: a balance that fell while the program was asked sends nothing, writes no intent and ends the run; one that rose pays', async () => {
  for (const [after, paid] of [[99_999_999n, false], [100_000_000n, true], [200_000_000n, true], [undefined, false]] as const) {
    const r = rig({ inCharge: true, ask: () => undefined, decide: async () => ((bal = after), true) });
    let bal: bigint | undefined = 100_000_000n;
    r.d.balance = async () => {
      if (bal === undefined) throw new Error('rpc down');
      return bal;
    };
    r.d.store.accrue(A, 200_000n, 7);
    await payoutOnce(r.d);
    if (paid) {
      assert.deepEqual(r.calls, [`send ${A} 200000`], String(after));
      continue;
    }
    assert.deepEqual(r.calls, [after === undefined
      ? `alert referral payout held: the balance could not be read again after charter-core answered; nothing sent to ${A}, still owed, tried again next run`
      : `alert referral payout held: the balance fell from 100000000 to 99999999 micro-USDC while charter-core was asked; nothing sent to ${A}, still owed, tried again next run`]);
    assert.deepEqual(payoutLines(r.dir), [], 'no intent');
    assert.deepEqual([r.d.store.owed(A), r.d.store.get(A)?.owedSince, r.d.store.get(A)?.held], [200_000n, 7, undefined]);
  }
});

test('kind 8 in charge: a refusal of the door\'s own (no min, no short) asks nothing and is as before', async () => {
  const asked: string[] = [];
  const spy: PayoutCore = { inCharge: true, ask: () => undefined, decide: async () => (asked.push('decide'), true) };
  const r = rig(spy);
  r.setBalance(5_100_000n);
  r.d.store.accrue(A, 200_000n, 1);
  await payoutOnce(r.d);
  assert.deepEqual(asked, []);
  assert.deepEqual(r.calls, ['balance 5100000', 'balance 5100000', `alert referral payout skipped: wallet short for ${A}`]);
});

test('kind 8 in shadow: the door pays as its own rule says, and a difference is written to the differences file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payout-shadow-'));
  const said: string[] = [];
  const refuses = nodeProgram(FAKE_CORE.replace("' pay ' + amount", "' no short'"));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, 'core-differs.json'), referral: 'shadow', answerMs: 10_000, log: (m) => said.push(m), ...refuses });
  try {
    const r = rig(core.referrals);
    r.d.store.accrue(A, 200_000n, 1);
    await payoutOnce(r.d);
    assert.deepEqual(r.calls.filter((c) => c.startsWith('send')), [`send ${A} 200000`]);
    await core.settled();
    const differ = JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { count: number; why: string };
    assert.deepEqual([differ.count, differ.why], [1, `referral to ${A}: kind 8 (referral) says no short where the door says pay 200000`]);
  } finally {
    await core.stop();
  }
  assert.ok(said.some((m) => /charter-core \(CHARTER_CORE_REFERRAL shadow\) since start/.test(m)), said.join('; '));
});

test('kind 8 in shadow, a program that is silent: the door pays as before, without waiting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'payout-shadow-silent-'));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), referral: 'shadow', answerMs: 100, log: () => undefined, ...nodeProgram("process.stdin.on('data', () => {})") });
  try {
    const r = rig(core.referrals);
    r.d.store.accrue(A, 200_000n, 1);
    await payoutOnce(r.d);
    assert.deepEqual(r.calls, ['balance 100000000', 'balance 100000000', `send ${A} 200000`]);
  } finally {
    await core.stop();
  }
});
