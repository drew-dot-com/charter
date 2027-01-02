import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import { CoreShadow, type SweepCore } from './core-shadow.js';
import { errorReason } from './redact.js';
import { sweepAmount, sweepAnswerText, sweepOnce, type SweepDeps } from './sweep.js';
import { coreRunsHere, FAKE_CORE, nodeProgram } from './test-core.js';

const TOP = (1n << 64n) - 1n;

test('the sweep sends the balance less the float and the reserve', () => {
  assert.deepEqual(sweepAmount(40_000_000n, 15_000_000n, 0n), { send: 25_000_000n });
  assert.deepEqual(sweepAmount(20_000_000n, 15_000_000n, 3_000_000n), { send: 2_000_000n });
  assert.equal(sweepAnswerText({ send: 25_000_000n }), 'send 25000000');
});

test('a balance at or under the float and the reserve sends nothing', () => {
  assert.deepEqual(sweepAmount(15_000_000n, 15_000_000n, 0n), { no: 'nothing' });
  assert.deepEqual(sweepAmount(3n, 15_000_000n, 0n), { no: 'nothing' });
  assert.deepEqual(sweepAmount(20_000_000n, 15_000_000n, 6_000_000n), { no: 'nothing' }, 'the float and the reserve past the balance');
  assert.deepEqual(sweepAmount(0n, 0n, 0n), { no: 'nothing' });
  assert.deepEqual(sweepAmount(1n, 0n, 0n), { send: 1n });
  assert.equal(sweepAnswerText({ no: 'nothing' }), 'no nothing');
});

test('sweep numbers at the top of 64 bits: no too_big, never a wrapped sum', () => {
  assert.deepEqual(sweepAmount(TOP, TOP, 1n), { no: 'too_big' }, 'the float and the reserve past 64 bits');
  assert.deepEqual(sweepAmount(5n, 1n, TOP), { no: 'too_big' });
  assert.deepEqual(sweepAmount(TOP, TOP - 1n, 0n), { send: 1n });
  assert.deepEqual(sweepAmount(TOP, 0n, 0n), { send: TOP });
  assert.deepEqual(sweepAmount(TOP + 1n, 0n, 0n), { no: 'too_big' }, 'a number no line can carry');
  assert.deepEqual(sweepAmount(10n, 0n, -1n), { no: 'too_big' });
  assert.equal(sweepAnswerText({ no: 'too_big' }), 'no too_big');
});

test('100,000 random questions: the sweep sends what sweepOnce sent before it, and only the balance less the float and the reserve', () => {
  let s = 7;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n, 15_000_000n][below(40)] ?? BigInt(below(400)) * 100_000n + BigInt(below(3));
  const counts = { send: 0, nothing: 0, too_big: 0 };
  for (let run = 0; run < 100_000; run++) {
    const [balance, keep, reserve] = [num(), num(), num()];
    const said = sweepAmount(balance, keep, reserve);
    counts['send' in said ? 'send' : said.no]++;
    // sweepOnce before kind 9: `amount = balance - keep - reserve`, sent when over 0.
    const old = balance - keep - reserve;
    if ('no' in said && said.no === 'too_big') {
      // Only where the float and the reserve together pass 64 bits, and then no balance a line carries is over them.
      assert.ok(keep + reserve > TOP && old <= 0n, `${balance} ${keep} ${reserve}`);
      continue;
    }
    assert.deepEqual(said, old > 0n ? { send: old } : { no: 'nothing' }, `${balance} ${keep} ${reserve}`);
    if ('send' in said) assert.ok(said.send > 0n && said.send + keep + reserve === balance);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 1000, `${k}: ${v}`);
});

/** Questions whose numbers sit where the rule turns: beside each other, beside 0 and beside 2^64, and anywhere. */
function hard(n: number, seed: number): Array<[bigint, bigint, bigint]> {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const near = (v: bigint): bigint => (rnd() % 6 === 0 ? any() : clip(v + BigInt(rnd() % 7) - 3n));
  return Array.from({ length: n }, () => {
    const keep = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    const reserve = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    return [rnd() % 4 ? near(clip(keep + reserve)) : any(), keep, reserve];
  });
}

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 9 as sweepAmount does', { skip: coreRunsHere() }, () => {
  const qs = hard(200_000, 31);
  const got = ask(qs.map((x, i) => `9 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = sweepAnswerText(sweepAmount(...x));
    const k = want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `9 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['send', 'no nothing', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 9 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '9 7 40000000 15000000 0';
  assert.equal(ask(`${good}\n9 8 15000000 15000000 0\n9 9 1 18446744073709551615 1\n`), '9 7 send 25000000\n9 8 no nothing\n9 9 no too_big\n');
  const bad = [good + ' ', good + ' 1', '9 7 40000000 15000000', good.replace(' 0', ' 00'), good.replace(' 40000000', ' 18446744073709551616'), good.replace(' 15000000', ' +15000000')];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

// ---- Sweep runs: sweepOnce as the door runs it, with random balances, floats, reserves and failures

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

const RUNS = 100;
const STEPS = 20;
const TO = '0x00000000000000000000000000000000000000aa' as const;
const HASH = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;

/** sweepOnce before kind 9, kept here word for word as a second opinion. */
async function sweepOnceBefore(d: SweepDeps): Promise<`0x${string}` | null> {
  if (d.before) {
    try {
      await d.before();
    } catch (e) {
      await d.alert(`referral payout run failed: ${errorReason(e)}`).catch(() => undefined);
    }
  }
  try {
    const amount = (await d.balance()) - d.keep - (d.reserve?.() ?? 0n);
    if (amount <= 0n) return null;
    const hash = await d.transfer(d.to, amount);
    d.log(`sweep: ${amount} micro-USDC to ${d.to}, tx ${hash}`);
    return hash;
  } catch (e) {
    await d.alert(`sweep failed: ${errorReason(e)}`).catch(() => undefined);
    return null;
  }
}

/**
 * Random days of the sweep (or `run`): money comes into the wallet and leaves it for host deposits, what referrers are owed
 * moves, `before` sometimes throws, reads and transfers sometimes fail, and the float is sometimes set past 64 bits. Every call
 * the sweep makes is written down, in order, and every transfer is checked to be the balance less the float and the
 * reserve. CHARTER_SWEEP_SEEDS=1-2000 (or one seed) runs those instead.
 */
async function sweepRuns(o: { core?: SweepCore; run?: (d: SweepDeps) => Promise<`0x${string}` | null> } = {}): Promise<string[]> {
  const run = o.run ?? sweepOnce;
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_SWEEP_SEEDS ?? `1-${RUNS}`).split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    const below = seeded(seed);
    let bal = BigInt(below(40)) * 1_000_000n;
    let owed = BigInt(below(10)) * 300_000n;
    let lastRead = -1n;
    /** In charge, the balance is read once more after a yes: here it has not moved, so the runs compare with the door alone. */
    let again = false;
    const core: SweepCore | undefined = o.core && { ...o.core, decide: async (...q) => (again = await o.core!.decide(...q)) };
    const log: string[] = [];
    const keep = below(20) === 0 ? TOP + BigInt(below(3)) : below(8) === 0 ? TOP - BigInt(below(3)) : BigInt(below(30)) * 1_000_000n;
    const d: SweepDeps = {
      balance: async () => {
        if (again) {
          again = false;
          return lastRead;
        }
        if (below(12) === 0) {
          log.push('balance unreadable');
          throw new Error('rpc down');
        }
        lastRead = bal;
        log.push(`balance ${bal}`);
        return bal;
      },
      transfer: async (addr, amount) => {
        assert.ok(amount > 0n && amount + keep + owed === lastRead, `seed ${seed}: ${amount} of ${lastRead}: ${log.join(', ')}`);
        log.push(`transfer ${amount}`);
        if (below(8) === 0) throw new Error('out of gas');
        bal -= amount;
        return HASH;
      },
      keep,
      to: TO,
      log: (m) => void log.push(m),
      // Said only while kind 9 is asked: with it off, a float past 64 bits sends nothing and says nothing, as before.
      alert: async (m) => void (/^sweep: past 64 bits/.test(m) ? assert.ok(o.core && keep + owed > TOP) : log.push(`alert ${m}`)),
      reserve: () => owed,
      ...(below(4) === 0 ? { before: async () => { if (below(3) === 0) throw new Error('payout rpc down'); owed -= owed > 200_000n ? 200_000n : 0n; } } : {}),
      ...(core ? { core } : {}),
    };
    for (let step = 0; step < STEPS; step++) {
      const act = below(6);
      if (act < 2) bal += BigInt(below(20)) * 1_000_000n;
      else if (act === 2) bal -= bal < 2_000_000n ? bal : BigInt(below(20)) * 100_000n;
      else if (act === 3) owed += BigInt(below(5)) * 100_000n;
      else log.push(`sweep ${await run(d)}`);
    }
    story.push(`seed ${seed}: ${log.join(', ')}`);
  }
  return story;
}

let alone: Promise<string[]> | undefined;
const doorAlone = (): Promise<string[]> => (alone ??= sweepRuns());

test('sweep runs: with kind 9 off, sweepOnce reads, sends and alerts exactly as it did before kind 9', async () => {
  const runs = await doorAlone();
  assert.deepEqual(runs, await sweepRuns({ run: sweepOnceBefore }));
  const all = runs.join(' ');
  for (const k of ['transfer', 'sweep null', 'balance unreadable', 'out of gas', 'referral payout run failed']) assert.ok(all.split(k).length > 10, `${k}: ${all.split(k).length - 1}`);
});

const inCharge = (o: { program: string; args?: string[] }) => {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-core-'));
  return new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), sweep: 'on', answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...o });
};

test('sweep runs with kind 9 in charge: the same reads, sends and alerts as the door alone, every sweep asked', async () => {
  const core = inCharge(nodeProgram(FAKE_CORE));
  try {
    assert.deepEqual(await sweepRuns({ core: core.sweeps! }), await doorAlone());
    assert.ok(core.counts.asked > 100, String(core.counts.asked));
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('sweep runs, the real charter-core in charge: the same reads, sends and alerts as the door alone, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const core = inCharge({ program: CORE_PROGRAM });
  try {
    const without = await doorAlone();
    assert.deepEqual(await sweepRuns({ core: core.sweeps! }), without);
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
    console.log(`${CORE_PROGRAM}, sweep on: ${without.length} runs, ${core.counts.asked} sweeps asked, all as the door alone`);
  } finally {
    await core.stop();
  }
});

// ---- Kind 9 in charge and in shadow, around sweepOnce

function rig(core: SweepCore | undefined, balance = 40_000_000n) {
  const calls: string[] = [];
  const d: SweepDeps = {
    balance: async () => (calls.push(`balance ${balance}`), balance),
    transfer: async (to, amount) => (calls.push(`transfer ${to} ${amount}`), HASH),
    keep: 15_000_000n,
    to: TO,
    log: () => undefined,
    alert: async (m) => void calls.push(`alert ${m}`),
    reserve: () => 3_000_000n,
    ...(core ? { core } : {}),
  };
  return { d, calls };
}

test('kind 9 in charge, a program that is silent, refuses or differs: nothing sent, alerted, and the next sweep sends', async () => {
  const silent = nodeProgram("process.stdin.on('data', () => {})");
  const refuses = nodeProgram(FAKE_CORE.replace("' send ' + (balance - held)", "' no nothing'"));
  const differs = nodeProgram(FAKE_CORE.replace("' send ' + (balance - held)", "' send ' + (balance - held + 1n)"));
  for (const [name, how] of Object.entries({ silent, refuses, differs })) {
    const dir = mkdtempSync(join(tmpdir(), 'sweep-unfit-'));
    const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), sweep: 'on', answerMs: 200, waitMs: 400, log: () => undefined, ...how });
    try {
      const r = rig(core.sweeps);
      assert.equal(await sweepOnce(r.d), null, name);
      assert.deepEqual(r.calls, ['balance 40000000', `alert sweep held: charter-core gave no yes to 22000000 micro-USDC to ${TO}; tried again at the next sweep`], name);
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { blocked: number; why: string; what: string };
      assert.equal(state.blocked, 1, name);
      assert.equal(state.what, 'the sweep was not sent', name);
      assert.match(state.why, new RegExp(`send 22000000 to ${TO}`), name);
      // The door alone, the next sweep: sent.
      const next = rig(undefined);
      assert.equal(await sweepOnce(next.d), HASH, name);
      assert.deepEqual(next.calls, ['balance 40000000', `transfer ${TO} 22000000`], name);
    } finally {
      await core.stop();
    }
  }
});

test('kind 9 in charge: the amount asked is the amount sent, and the balance is read again after the yes', async () => {
  const asked: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'sweep-order-'));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), sweep: 'on', answerMs: 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE) });
  const sweeps = core.sweeps!;
  try {
    let reserveCalls = 0;
    const spy: SweepCore = {
      inCharge: true,
      ask: sweeps.ask,
      decide: async (to, balance, keep, reserve, ours) => {
        asked.push(`${to} ${balance} ${keep} ${reserve} ${sweepAnswerText(ours)}`);
        return sweeps.decide(to, balance, keep, reserve, ours);
      },
    };
    const r = rig(spy);
    r.d.reserve = () => (reserveCalls++, 3_000_000n);
    assert.equal(await sweepOnce(r.d), HASH);
    assert.deepEqual(asked, [`${TO} 40000000 15000000 3000000 send 22000000`]);
    assert.deepEqual(r.calls, ['balance 40000000', 'balance 40000000', `transfer ${TO} 22000000`]);
    assert.equal(reserveCalls, 1);
  } finally {
    await core.stop();
  }
});

test('kind 9 in charge: a balance that fell while the program was asked sends nothing, and says so; one that rose sends what was asked', async () => {
  for (const [after, sent] of [[39_999_999n, false], [40_000_000n, true], [50_000_000n, true], [undefined, false]] as const) {
    let bal: bigint | undefined = 40_000_000n;
    const r = rig({ inCharge: true, ask: () => undefined, decide: async () => ((bal = after), true) });
    r.d.balance = async () => {
      if (bal === undefined) throw new Error('rpc down');
      return bal;
    };
    assert.equal(await sweepOnce(r.d), sent ? HASH : null, String(after));
    assert.deepEqual(r.calls, sent ? [`transfer ${TO} 22000000`]
      : after === undefined ? ['alert sweep held: the balance could not be read again after charter-core answered (rpc down); nothing sent, tried again at the next sweep']
        : ['alert sweep held: the balance fell from 40000000 to 39999999 micro-USDC while charter-core was asked; nothing sent, tried again at the next sweep'], String(after));
  }
});

test('kind 9 off or in shadow: the balance is read once, as before', async () => {
  for (const core of [undefined, { inCharge: false, ask: () => undefined, decide: async () => assert.fail('not asked') } satisfies SweepCore]) {
    const r = rig(core);
    assert.equal(await sweepOnce(r.d), HASH);
    assert.deepEqual(r.calls, ['balance 40000000', `transfer ${TO} 22000000`]);
  }
});

test('numbers past what a line carries: off and in shadow sweep as before kind 9; in charge nothing is sent; asked of nobody, and said', async () => {
  // A 20-digit float, a negative reserve, a balance past 64 bits.
  for (const [balance, keep, reserve] of [[40_000_000n, 99_999_999_999_999_999_999n, 0n], [40_000_000n, 15_000_000n, -5n], [TOP + 10n, 15_000_000n, 0n]] as const) {
    const run = async (core: SweepCore | undefined, sweep = sweepOnce) => {
      const r = rig(core, balance);
      Object.assign(r.d, { keep, reserve: () => reserve });
      return { hash: await sweep(r.d), sent: r.calls.filter((c) => c.startsWith('transfer')), alerts: r.calls.filter((c) => c.startsWith('alert')) };
    };
    const before = await run(undefined, sweepOnceBefore);
    assert.deepEqual(await run(undefined), before, 'off: the same outcome, and as silent');
    const dir = mkdtempSync(join(tmpdir(), 'sweep-big-'));
    const shadow = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, 'core-differs.json'), sweep: 'shadow', answerMs: 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE) });
    try {
      const s = await run(shadow.sweeps);
      assert.deepEqual([s.hash, s.sent], [before.hash, before.sent], 'shadow: the door decides as before');
      assert.match(s.alerts.join(), /^alert sweep: past 64 bits or below 0: balance -?\d+, float \d+, owed -?\d+/);
      await shadow.settled();
      assert.equal(shadow.counts.asked, 0, 'no line can carry it');
      assert.equal(existsSync(join(dir, 'core-differs.json')), false, 'and no false difference');
    } finally {
      await shadow.stop();
    }
    const on = await run({ inCharge: true, ask: () => assert.fail('asked'), decide: async () => assert.fail('asked') });
    assert.deepEqual([on.hash, on.sent, on.alerts.length], [null, [], 1]);
    assert.match(on.alerts[0]!, /nothing sent/);
  }
});

test('kind 9 in charge: nothing to send asks nothing and sends nothing, as before', async () => {
  const asked: string[] = [];
  const spy: SweepCore = { inCharge: true, ask: () => undefined, decide: async () => (asked.push('decide'), true) };
  const r = rig(spy, 18_000_000n);
  assert.equal(await sweepOnce(r.d), null);
  assert.deepEqual(asked, []);
  assert.deepEqual(r.calls, ['balance 18000000']);
});

test('kind 9 in shadow: the door sweeps as its own rule says, and a difference is written to the differences file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-shadow-'));
  const said: string[] = [];
  const refuses = nodeProgram(FAKE_CORE.replace("' send ' + (balance - held)", "' no nothing'"));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, 'core-differs.json'), sweep: 'shadow', answerMs: 10_000, log: (m) => said.push(m), ...refuses });
  try {
    const r = rig(core.sweeps);
    assert.equal(await sweepOnce(r.d), HASH);
    assert.deepEqual(r.calls, ['balance 40000000', `transfer ${TO} 22000000`]);
    await core.settled();
    const differ = JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { count: number; why: string };
    assert.deepEqual([differ.count, differ.why], [1, `sweep to ${TO}: kind 9 (sweep) says no nothing where the door says send 22000000`]);
  } finally {
    await core.stop();
  }
  assert.ok(said.some((m) => /charter-core \(CHARTER_CORE_SWEEP shadow\) since start/.test(m)), said.join('; '));
});
