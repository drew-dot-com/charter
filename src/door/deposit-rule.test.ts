import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import { capitalAtRisk, CapitalBook } from './capital.js';
import { CoreShadow, type DepositCore, type RiskCore, type TimeoutCore } from './core-shadow.js';
import { capitalAllocator, HostRegistry } from './hosts.js';
import { coreRunsHere, FAKE_CORE, nodeProgram } from './test-core.js';
import { depositAnswerText, depositFields, depositVerdict, timeoutOk, type DepositQuestion } from './deposit-rule.js';
import { DoorLedger, type OfferSnapshot } from './ledger.js';

const TOP = (1n << 64n) - 1n;
const q = (o: Partial<DepositQuestion>): DepositQuestion => ({ deposit: 100_000n, cap: 1_000_000n, tier: 0n, locked: 0n, ...o });

test('a first deposit inside its tier gives the deposit', () => {
  assert.deepEqual(depositVerdict(q({})), { give: 100_000n });
  assert.equal(depositAnswerText(depositVerdict(q({}))), 'give 100000');
  assert.deepEqual(depositFields(q({ tier: 7n, locked: 3n })), [100_000n, 1_000_000n, 7n, 3n]);
});

test('a deposit that would pass the tier cap is refused, one that fills it exactly is given', () => {
  assert.deepEqual(depositVerdict(q({ tier: 900_000n })), { give: 100_000n });
  assert.deepEqual(depositVerdict(q({ tier: 900_001n })), { no: 'cap' });
  assert.deepEqual(depositVerdict(q({ cap: 0n })), { no: 'cap' });
  assert.equal(depositAnswerText({ no: 'cap' }), 'no cap');
});

test('a host that already holds its deposit gets no second one', () => {
  assert.deepEqual(depositVerdict(q({ locked: 100_000n, tier: 100_000n })), { no: 'host' });
  assert.deepEqual(depositVerdict(q({ locked: 100_001n, tier: 100_001n })), { no: 'host' });
  assert.deepEqual(depositVerdict(q({ locked: 99_999n, tier: 99_999n })), { give: 100_000n }, 'under one deposit at risk: a top-up');
  assert.deepEqual(depositVerdict(q({ deposit: 0n })), { no: 'host' }, 'a deposit of nothing is never given');
  // Its own deposit counts first, even when the tier is also full.
  assert.deepEqual(depositVerdict(q({ locked: 100_000n, tier: 1_000_000n })), { no: 'host' });
});

test('numbers at the top of 64 bits: no too_big, never a wrapped sum', () => {
  assert.deepEqual(depositVerdict(q({ cap: TOP, tier: TOP, deposit: 1n })), { no: 'too_big' });
  assert.deepEqual(depositVerdict(q({ cap: TOP, tier: TOP - 1n, deposit: 1n })), { give: 1n });
  assert.deepEqual(depositVerdict(q({ cap: TOP, tier: 1n, deposit: TOP })), { no: 'too_big' });
  // A number no line can carry.
  assert.deepEqual(depositVerdict(q({ tier: TOP + 1n })), { no: 'too_big' });
  assert.deepEqual(depositVerdict(q({ locked: -1n })), { no: 'too_big' });
});

/** capitalAllocator's decision before it was a function, kept here word for word as a second opinion. */
function before(x: DepositQuestion): bigint | 'over_cap' {
  if (x.locked >= x.deposit) return 'over_cap';
  return x.tier + x.deposit <= x.cap ? x.deposit : 'over_cap';
}

test('100,000 random questions: the rule gives what capitalAllocator gave before it, and only inside the cap', () => {
  let s = 3;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  // The door's own caps are at most 18 digits (src/door/config.ts), so under 2^64.
  const capOf = (): bigint => [0n, 1n, 10n ** 18n - 1n][below(30)] ?? BigInt(below(200));
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n][below(40)] ?? BigInt(below(200));
  const counts = { give: 0, host: 0, cap: 0, too_big: 0 };
  for (let run = 0; run < 100_000; run++) {
    const x: DepositQuestion = { deposit: num(), cap: capOf(), tier: num(), locked: num() };
    const said = depositVerdict(x);
    counts['give' in said ? 'give' : said.no]++;
    assert.equal('give' in said ? said.give : 'over_cap', before(x), JSON.stringify(depositFields(x).map(String)));
    if ('give' in said) assert.ok(said.give === x.deposit && x.locked < x.deposit && x.tier + x.deposit <= x.cap);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

/** Questions whose numbers sit where the rule turns: beside each other, beside 0 and beside 2^64, and anywhere. */
function hard(n: number, seed: number): DepositQuestion[] {
  let s = seed;
  const rnd = (): number => {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    return s >>> 8;
  };
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const near = (v: bigint): bigint => (rnd() % 6 === 0 ? any() : clip(v + BigInt(rnd() % 7) - 3n));
  return Array.from({ length: n }, () => {
    const deposit = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 20) : any();
    const tier = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    return { deposit, tier, cap: near(tier + deposit), locked: rnd() % 3 ? near(deposit) : BigInt(rnd() % 10) };
  });
}

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 3 as depositVerdict does', { skip: coreRunsHere() }, () => {
  const qs = hard(200_000, 13);
  const got = ask(qs.map((x, i) => `3 ${i} ${depositFields(x).join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = depositAnswerText(depositVerdict(x));
    const k = want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `3 ${i} ${want}`, depositFields(x).join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['give', 'no host', 'no cap', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 3 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '3 7 100000 1000000 900000 0';
  assert.equal(ask(`${good}\n3 8 100000 1000000 900001 0\n3 9 100000 1000000 100000 100000\n`), '3 7 give 100000\n3 8 no cap\n3 9 no host\n');
  const bad = [good + ' ', good + ' 1', '3 7 100000 1000000 900000', good.replace(' 0', ' 00'), good.replace(' 900000', ' 18446744073709551616'), good.replace('3 7', '3 07')];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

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

const RUNS = 60;
const STEPS = 60;

/**
 * Random runs of the door's allocator: hosts register, pass and fail probes (three failures drop one), are funded, charged,
 * and withdrawn, with random deposits and caps. Before each deposit the door's own rule answers, and with `deposits` in
 * charge only its yes deposits. Checks the rule at every deposit, and gives what each run came to.
 * CHARTER_DEPOSIT_SEEDS=1-2000 (or one seed) runs those instead.
 */
async function depositRuns(deposits?: DepositCore, risks?: RiskCore): Promise<string[]> {
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_DEPOSIT_SEEDS ?? `1-${RUNS}`).split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    const below = seeded(seed);
    const dir = mkdtempSync(join(tmpdir(), 'deposit-runs-'));
    const reg = new HostRegistry(join(dir, 'hosts.json'));
    const book = new CapitalBook(join(dir, 'capital.json'));
    const charged = new Map<string, bigint>();
    const locked = capitalAtRisk(book, (h) => charged.get(h) ?? 0n);
    const ids: string[] = [];
    const large = new Set<string>();
    const caps = {
      probeDeposit: BigInt(1 + below(5)) * 10_000n, hostDeposit: BigInt(1 + below(9)) * 10_000n,
      probeCap: BigInt(below(12)) * 10_000n + BigInt(below(3)), hostCap: BigInt(below(30)) * 10_000n + BigInt(below(3)),
    };
    const alloc = capitalAllocator({ registry: reg, locked, ...caps, largeHosts: large });
    const log: string[] = [];
    for (let step = 0; step < STEPS; step++) {
      const act = below(10);
      if (ids.length === 0 || act === 0) {
        const id = (reg.register(`https://h${seed}-${ids.length}.example`, step) as { hostId: string }).hostId;
        ids.push(id);
        if (below(5) === 0) large.add(id);
        log.push(`add ${ids.length - 1}`);
        continue;
      }
      const i = below(ids.length);
      const id = ids[i]!;
      if (act === 1) {
        const passed = below(3) > 0;
        reg.probeResult(id, passed, step);
        log.push(`probe ${i} ${passed}`);
      } else if (act === 2) {
        const c = (charged.get(id) ?? 0n) + BigInt(below(3)) * 5000n;
        charged.set(id, c > book.locked(id) ? book.locked(id) : c);
        log.push(`charge ${i}`);
      } else if (act === 3) {
        book.withdrawn(id, book.locked(id));
        charged.delete(id);
        log.push(`withdraw ${i}`);
      } else {
        const ruled = alloc.ruling!(id);
        const d = alloc(id);
        if (ruled === undefined) {
          assert.equal(d, 'over_cap', `seed ${seed}: an unknown or dropped host gets nothing`);
          log.push(`deposit ${i}: no host`);
          continue;
        }
        const { question: q, answer } = ruled;
        assert.equal(d, 'give' in answer ? answer.give : 'over_cap', `seed ${seed}: depositFor and its ruling are one`);
        const yes = 'give' in answer && (risks ? await risks.decide(id, ruled.risk!) : true) && (deposits ? await deposits.decide(id, q, answer) : true);
        if ('give' in answer) {
          // The rule, checked against the door's own records rather than the question it was sent.
          const standing = reg.all().filter((h) => (h.probes.passed > 0) === (reg.get(id)!.probes.passed > 0));
          assert.equal(standing.reduce((sum, h) => sum + locked(h.hostId), 0n), q.tier, `seed ${seed}: the tier is the standing's sum`);
          assert.ok(locked(id) < answer.give && q.tier + answer.give <= q.cap, `seed ${seed}: ${log.join(' ')}`);
        }
        if (yes) book.deposited(id, (answer as { give: bigint }).give);
        log.push(`deposit ${i}: ${depositAnswerText(answer)}${yes || !('give' in answer) ? '' : ' held'}`);
      }
    }
    story.push(`seed ${seed}: ${log.join(', ')}`);
  }
  return story;
}

let alone: Promise<string[]> | undefined;
const doorAlone = (): Promise<string[]> => (alone ??= depositRuns());

test('deposit runs: every deposit the door makes is inside its standing\'s cap, to a host that holds less than one', async () => {
  const runs = await doorAlone();
  const all = runs.join(' ');
  for (const k of ['give', 'no host', 'no cap']) assert.ok(all.split(k).length > 20, `${k}: ${all.split(k).length - 1}`);
});

const inCharge = (o: { program: string; args?: string[]; capital?: 'on' }) => {
  const dir = mkdtempSync(join(tmpdir(), 'deposit-core-'));
  return new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), deposit: 'on', answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...o });
};

test('deposit runs with kind 3 in charge: the same deposits as the door alone, every give asked', async () => {
  const core = inCharge(nodeProgram(FAKE_CORE));
  try {
    assert.deepEqual(await depositRuns(core.deposits), await doorAlone());
    assert.ok(core.counts.asked > 100, String(core.counts.asked));
    // `lost` counts record lines the disk did not keep up with: the answers themselves are all here.
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('deposit runs, the real charter-core in charge: the same deposits as the door alone, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const core = inCharge({ program: CORE_PROGRAM });
  try {
    const without = await doorAlone();
    assert.deepEqual(await depositRuns(core.deposits), without);
    // `lost` counts record lines the disk did not keep up with: the answers themselves are all here.
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
    console.log(`${CORE_PROGRAM}, deposit on: ${without.length} runs, ${core.counts.asked} deposits asked, all as the door alone`);
  } finally {
    await core.stop();
  }
});

for (const [name, skip, how] of [['the fake', false, nodeProgram(FAKE_CORE)], ['the real charter-core', coreRunsHere(), { program: CORE_PROGRAM }]] as const) {
  test(`deposit runs with kinds 3 and 11 in charge, ${name}: the same deposits as the door alone, every answer the same`, { skip, timeout: 600_000 }, async () => {
    const core = inCharge({ ...how, capital: 'on' } as Parameters<typeof inCharge>[0]);
    try {
      const without = await doorAlone();
      assert.deepEqual(await depositRuns(core.deposits, core.risks), without);
      assert.ok(core.counts.asked > 300, String(core.counts.asked));
      assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
      console.log(`${name}, deposit and capital on: ${without.length} runs, ${core.counts.asked} questions, all as the door alone`);
    } finally {
      await core.stop();
    }
  });
}

// ---- Kind 4: deposits lost to timeouts stay inside the day's cap

test('a timeout loss inside the day\'s cap is ok, one past it is not', () => {
  assert.equal(timeoutOk(0n, 5000n, 100_000n), 'ok');
  assert.equal(timeoutOk(95_000n, 5000n, 100_000n), 'ok', 'filling the cap exactly');
  assert.equal(timeoutOk(95_001n, 5000n, 100_000n), 'no cap');
  assert.equal(timeoutOk(0n, 5000n, 0n), 'no cap');
  assert.equal(timeoutOk(0n, 0n, 0n), 'ok');
});

test('timeout numbers at the top of 64 bits: no too_big, never a wrapped sum', () => {
  assert.equal(timeoutOk(TOP, 1n, TOP), 'no too_big');
  assert.equal(timeoutOk(TOP - 1n, 1n, TOP), 'ok');
  assert.equal(timeoutOk(1n, TOP, TOP), 'no too_big');
  assert.equal(timeoutOk(TOP + 1n, 0n, TOP), 'no too_big', 'a number no line can carry');
  assert.equal(timeoutOk(-1n, 5n, 10n), 'no too_big');
});

test('100,000 random questions: timeoutOk says ok exactly where the door\'s comparison did', () => {
  let s = 5;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const capOf = (): bigint => [0n, 1n, 10n ** 18n - 1n][below(30)] ?? BigInt(below(200));
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n][below(40)] ?? BigInt(below(200));
  const counts = { ok: 0, 'no cap': 0, 'no too_big': 0 };
  for (let run = 0; run < 100_000; run++) {
    const [spent, lost, cap] = [num(), num(), capOf()];
    const said = timeoutOk(spent, lost, cap);
    counts[said]++;
    // server.ts before kind 4: `ledger.depositTimeoutSpendToday(now()) + lost <= depositTimeoutDailyCap`.
    assert.equal(said === 'ok', spent + lost <= cap, `${spent} ${lost} ${cap}`);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

test('charter-core answers 200,000 random questions of kind 4 as timeoutOk does', { skip: coreRunsHere() }, () => {
  let s = 17;
  const rnd = (): number => (s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8;
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const qs = Array.from({ length: 200_000 }, () => {
    const spent = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    const lost = rnd() % 8 === 0 ? TOP - BigInt(rnd() % 3) : rnd() % 2 ? BigInt(rnd() % 30) : any();
    return [spent, lost, rnd() % 6 === 0 ? any() : clip(spent + lost + BigInt(rnd() % 7) - 3n)] as const;
  });
  const got = ask(qs.map((x, i) => `4 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = timeoutOk(...x);
    kinds.set(want, (kinds.get(want) ?? 0) + 1);
    assert.equal(got[i], `4 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['ok', 'no cap', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 4 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '4 7 95000 5000 100000';
  assert.equal(ask(`${good}\n4 8 95001 5000 100000\n`), '4 7 ok\n4 8 no cap\n');
  const bad = [good + ' ', good + ' 1', '4 7 95000 5000', good.replace(' 5000', ' 05000'), good.replace(' 100000', ' 18446744073709551616'), '4 7 95000 -5000 100000'];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

const DAY = 86_400_000;

/**
 * Random days of deposit timeouts, booked as server.ts books them: a host's first of the UTC day is the door's own wait
 * while the day's such spend stays inside the cap (asked of `timeouts` in charge), else the host's; some deposits lapse
 * unlanded and are credited back. Checks after each booking that the day's spend is inside the cap.
 * CHARTER_TIMEOUT_SEEDS=1-2000 (or one seed) runs those instead.
 */
async function timeoutRuns(timeouts?: TimeoutCore): Promise<string[]> {
  const story: string[] = [];
  const [from, to] = (process.env.CHARTER_TIMEOUT_SEEDS ?? `1-${RUNS}`).split('-').map(Number) as [number, number?];
  for (let seed = from; seed <= (to ?? from); seed++) {
    const below = seeded(seed);
    const ledger = new DoorLedger(join(mkdtempSync(join(tmpdir(), 'timeout-runs-')), 'ledger.json'));
    const cap = BigInt(below(8)) * 5000n + BigInt(below(3)) * 1000n;
    const hosts = Array.from({ length: 2 + below(6) }, (_, i) => `${seed}`.padStart(8, '0') + `${i}`.repeat(56));
    let at = Date.UTC(2027, 0, 1) + below(DAY);
    const log: string[] = [];
    for (let step = 0; step < STEPS; step++) {
      at += below(5) === 0 ? DAY / 3 : below(600_000);
      const host = hosts[below(hosts.length)]!;
      if (below(4) === 0) {
        ledger.depositLapsed(host, at);
        log.push('lapse');
        continue;
      }
      const lease = `l${step}`;
      ledger.open({ leaseId: lease, offerId: 'o', createdAt: at, offer: { hostId: host } as OfferSnapshot });
      const lost = BigInt(1 + below(4)) * 2500n;
      let doorWait = ledger.countDepositTimeout(host, at) === 1;
      if (doorWait) {
        const spent = ledger.depositTimeoutSpendToday(at);
        const ours = timeoutOk(spent, lost, cap);
        doorWait = ours === 'ok' && (timeouts ? await timeouts.decide(host, spent, lost, cap, ours) : true);
        log.push(`${ours}${ours === 'ok' && !doorWait ? ' held' : ''}`);
      } else log.push('again');
      ledger.loss(lease, lost, doorWait ? 'deposit_timeout' : 'host_refused', at);
      assert.ok(ledger.depositTimeoutSpendToday(at) <= cap, `seed ${seed}: ${log.join(' ')}`);
    }
    story.push(`seed ${seed}: ${log.join(', ')}`);
  }
  return story;
}

let timeoutsAlone: Promise<string[]> | undefined;
const timeoutDoorAlone = (): Promise<string[]> => (timeoutsAlone ??= timeoutRuns());

test('timeout runs: the day\'s deposit timeout spend never passes its cap', async () => {
  const all = (await timeoutDoorAlone()).join(' ');
  for (const k of ['ok', 'no cap', 'again', 'lapse']) assert.ok(all.split(k).length > 20, `${k}: ${all.split(k).length - 1}`);
});

const timeoutInCharge = (o: { program: string; args?: string[] }) => {
  const dir = mkdtempSync(join(tmpdir(), 'timeout-core-'));
  return new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), timeout: 'on', answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...o });
};

test('timeout runs with kind 4 in charge: the same bookings as the door alone, every ok asked', async () => {
  const core = timeoutInCharge(nodeProgram(FAKE_CORE));
  try {
    assert.deepEqual(await timeoutRuns(core.timeouts), await timeoutDoorAlone());
    assert.ok(core.counts.asked > 100, String(core.counts.asked));
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
  } finally {
    await core.stop();
  }
});

test('timeout runs, the real charter-core in charge: the same bookings as the door alone, every answer the same', { skip: coreRunsHere(), timeout: 600_000 }, async () => {
  const core = timeoutInCharge({ program: CORE_PROGRAM });
  try {
    const without = await timeoutDoorAlone();
    assert.deepEqual(await timeoutRuns(core.timeouts), without);
    assert.deepEqual({ ...core.counts, asked: 0, same: 0, lost: 0 }, { asked: 0, same: 0, different: 0, otherVoucher: 0, unanswered: 0, lost: 0 });
    console.log(`${CORE_PROGRAM}, timeout on: ${without.length} runs, ${core.counts.asked} timeouts asked, all as the door alone`);
  } finally {
    await core.stop();
  }
});

test('kinds 3 and 4 in charge, a program that is silent or refuses: no yes, and the state file counts each', async () => {
  const silent = nodeProgram("process.stdin.on('data', () => {})");
  const refuses = nodeProgram(FAKE_CORE.replace("' ok') + '", "' no cap') + '").replace("(no ? ' no ' + no : ' give ' + deposit)", "' no cap'"));
  for (const [name, how] of Object.entries({ silent, refuses })) {
    const dir = mkdtempSync(join(tmpdir(), 'deposit-unfit-'));
    const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), deposit: 'on', timeout: 'on', answerMs: 100, waitMs: 200, log: () => undefined, ...how });
    try {
      const q = { deposit: 100_000n, cap: 1_000_000n, tier: 0n, locked: 0n };
      assert.equal(await core.deposits!.decide('h', q, depositVerdict(q)), false, name);
      assert.equal(await core.timeouts!.decide('h', 0n, 5000n, 100_000n, 'ok'), false, name);
      // A refusal of its own needs no yes, and is no yes either.
      assert.equal(await core.timeouts!.decide('h', 99_000n, 5000n, 100_000n, 'no cap'), false, name);
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { blocked: number; why: string };
      assert.equal(state.blocked, 3, name);
      assert.match(state.why, /deposit timeout of 5000 for host h/, name);
      assert.equal((state as { what?: string }).what, "a deposit timeout was not booked as the door's own wait", name);
    } finally {
      await core.stop();
    }
  }
});

test('kind 4 in shadow: an answer other than the door\'s is written to the differences file, which the ops check alerts on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timeout-shadow-'));
  const said: string[] = [];
  const refuses = nodeProgram(FAKE_CORE.replace("' ok') + '", "' no cap') + '"));
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), differsFile: join(dir, 'core-differs.json'), timeout: 'shadow', answerMs: 10_000, log: (m) => said.push(m), ...refuses });
  try {
    core.timeouts!.ask('h', 0n, 5000n, 100_000n, 'ok');
    await core.settled();
    const differ = JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { count: number; why: string };
    assert.deepEqual([differ.count, differ.why], [1, 'host h: kind 4 (timeout) says no cap where the door says ok']);
    // The same answer is no difference.
    core.timeouts!.ask('h', 99_000n, 5000n, 100_000n, 'no cap');
    await core.settled();
    assert.equal((JSON.parse(readFileSync(join(dir, 'core-differs.json'), 'utf8')) as { count: number }).count, 1);
  } finally {
    await core.stop();
  }
  // The hourly summary names each setting's mode, not "shadow" for all.
  assert.ok(said.some((m) => /charter-core \(CHARTER_CORE_TIMEOUT shadow\) since start/.test(m)), said.join('; '));
});

test('the hourly summary names each setting that is not off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  const said: string[] = [];
  const core = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), tick: 'off', deposit: 'on', timeout: 'shadow', log: (m) => said.push(m), ...nodeProgram(FAKE_CORE) });
  await core.stop();
  assert.ok(said.some((m) => /charter-core \(CHARTER_CORE_DEPOSIT on, CHARTER_CORE_TIMEOUT shadow\) since start: .*payments not signed/.test(m)), said.join('; '));
});
