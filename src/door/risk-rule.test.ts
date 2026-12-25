import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM } from '../core/client.js';
import { askLine, LONGEST_LINE } from '../core/rules.js';
import { capitalAtRisk } from './capital.js';
import { CoreShadow } from './core-shadow.js';
import { atRisk, HOSTS_PER_LINE, riskAnswerText, riskAsks, riskFields, riskVerdict, type HostRisk, type RiskQuestion } from './risk-rule.js';
import { coreRunsHere, FAKE_CORE, nodeProgram, seeded } from './test-core.js';

const TOP = (1n << 64n) - 1n;
const h = (deposited: bigint, charged: bigint): HostRisk => ({ deposited, charged });
const question = (host: HostRisk, others: HostRisk[]): RiskQuestion => {
  const standing = [...others, host];
  return { host, standing, locked: atRisk(host), tier: standing.reduce((s, x) => s + atRisk(x), 0n) };
};

test('at risk: what was deposited less what was charged, and never less than nothing', () => {
  assert.equal(atRisk(h(500_000n, 13_000n)), 487_000n);
  assert.equal(atRisk(h(5000n, 5000n)), 0n);
  assert.equal(atRisk(h(5000n, 9000n)), 0n);
});

test('a host charged past its deposit takes nothing off the others', () => {
  assert.deepEqual(riskVerdict(0n, [h(5000n, 9000n), h(500_000n, 0n)]), { risk: 500_000n });
  assert.deepEqual(riskVerdict(487_000n, [h(100_000n, 0n)]), { risk: 587_000n }, 'on top of the hosts before');
  assert.deepEqual(riskVerdict(0n, []), { risk: 0n });
  assert.deepEqual(riskVerdict(TOP, [h(1n, 0n)]), { no: 'too_big' });
  // A number no line can carry is too_big even when it nets away: deposited and charged
  // 2^64 alike, or a negative before, cannot be asked of charter-core as fields.
  assert.deepEqual(riskVerdict(0n, [h(TOP + 1n, TOP + 1n)]), { no: 'too_big' });
  assert.deepEqual(riskVerdict(-1n, []), { no: 'too_big' });
  assert.deepEqual(riskVerdict(0n, [h(-5n, -10n)]), { no: 'too_big' });
  assert.equal(riskAnswerText({ risk: 7n }), 'risk 7');
  assert.equal(riskAnswerText({ no: 'too_big' }), 'no too_big');
  assert.deepEqual(riskFields(3n, [h(1n, 2n), h(4n, 5n)]), [3n, 1n, 2n, 4n, 5n]);
});

test('capitalAtRisk is what it was before the rule was a function, and gives the numbers behind it', () => {
  const below = seeded(5);
  for (let i = 0; i < 10_000; i++) {
    const [d, c] = [BigInt(below(50)), BigInt(below(50))];
    const at = capitalAtRisk({ locked: () => d }, () => c);
    assert.equal(at('x'), d - c > 0n ? d - c : 0n);
    assert.deepEqual(at.parts!('x'), h(d, c));
  }
});

test('the lines for one deposit: the host, then its standing in pieces that each fit a line, ending in the totals kind 3 is sent', () => {
  for (const n of [0, 1, HOSTS_PER_LINE - 1, HOSTS_PER_LINE, HOSTS_PER_LINE + 1, 40]) {
    const q = question(h(TOP, TOP - 9n), Array.from({ length: n }, () => h(TOP, TOP - 1n)));
    const asks = riskAsks(q);
    assert.equal(asks.length, 1 + Math.ceil((n + 1) / HOSTS_PER_LINE));
    assert.equal(asks[0]!.ours, `risk ${q.locked}`);
    assert.equal(asks.at(-1)!.ours, `risk ${q.tier}`);
    let before = 0n;
    let hosts = 0;
    for (const a of asks.slice(1)) {
      assert.equal(a.fields[0], before, 'each piece starts from the total before it');
      before = BigInt(a.ours.slice(5));
      hosts += (a.fields.length - 1) / 2;
      assert.ok(askLine(11, TOP, a.fields).length <= LONGEST_LINE);
    }
    assert.equal(hosts, n + 1, 'every host is asked about once');
  }
});

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 11 as riskVerdict does', { skip: coreRunsHere() }, () => {
  const below = seeded(29);
  const any = (): bigint => [0n, 1n, TOP, TOP - 1n, TOP / 2n][below(24)] ?? (below(3) ? BigInt(below(2_000_000)) : (BigInt(below(1 << 30)) << 34n) | BigInt(below(1 << 30)));
  const qs = Array.from({ length: 200_000 }, () => {
    const hosts = Array.from({ length: below(HOSTS_PER_LINE + 1) }, () => {
      const deposited = any();
      return h(deposited, below(3) ? any() : deposited > 3n && deposited < TOP - 3n ? deposited + BigInt(below(7) - 3) : deposited);
    });
    return { before: below(3) ? 0n : any(), hosts };
  });
  const got = ask(qs.map((q, i) => `11 ${i} ${riskFields(q.before, q.hosts).join(' ')}\n`).join('')).split('\n');
  const seen = { risk: 0, big: 0 };
  qs.forEach((q, i) => {
    const want = riskVerdict(q.before, q.hosts);
    seen['risk' in want ? 'risk' : 'big']++;
    assert.equal(got[i], `11 ${i} ${riskAnswerText(want)}`, riskFields(q.before, q.hosts).join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  assert.ok(seen.risk > 500 && seen.big > 500, JSON.stringify(seen));
});

test('charter-core never answers a kind 11 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  const good = '11 7 0 500000 13000';
  assert.equal(ask(`${good}\n11 8 5\n`), '11 7 risk 487000\n11 8 risk 5\n');
  const bad = ['11 7', good + ' ', good + ' 1', good.replace(' 13000', ' 013000'), good.replace(' 13000', ' 18446744073709551616'), good.replace(' 13000', ' -1'), '11 7 0' + ' 1000000000000000000'.repeat(26)];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});

const core = (o: Partial<ConstructorParameters<typeof CoreShadow>[0]>) => {
  const dir = mkdtempSync(join(tmpdir(), 'risk-core-'));
  const c = new CoreShadow({ file: join(dir, 'core.jsonl'), stateFile: join(dir, 'state.json'), differsFile: join(dir, 'differs.json'), answerMs: 10_000, waitMs: 10_000, log: () => undefined, ...nodeProgram(FAKE_CORE), ...o });
  return { c, read: (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown> };
};
const thirty = question(h(500_000n, 13_000n), Array.from({ length: 30 }, (_, i) => h(BigInt(i) * 10_000n, BigInt(i % 7) * 9000n)));

test('kind 11 in charge: yes to a standing of 31 hosts, and no to either total being off by one', async () => {
  const { c, read } = core({ capital: 'on' });
  try {
    assert.equal(await c.risks!.decide('h', thirty), true);
    assert.equal(c.counts.asked, 4, 'the host, and three pieces');
    assert.equal(await c.risks!.decide('h', { ...thirty, tier: thirty.tier - 1n }), false, 'a standing said to hold less than it does');
    assert.equal(await c.risks!.decide('h', { ...thirty, locked: thirty.locked - 1n }), false);
    assert.equal(read('state.json').blocked, 2, 'one hold for each deposit, however many lines');
    assert.match(String(read('state.json').why), /capital at risk/);
  } finally {
    await c.stop();
  }
});

test('kind 11 in charge: a program that is silent gives no yes', async () => {
  const { c } = core({ capital: 'on', answerMs: 100, waitMs: 200, ...nodeProgram("process.stdin.on('data', () => {})") });
  try {
    assert.equal(await c.risks!.decide('h', thirty), false);
  } finally {
    await c.stop();
  }
});

test('kind 11 in shadow: the same totals are no difference, and another one is written for the ops check', async () => {
  const { c, read } = core({ capital: 'shadow' });
  try {
    c.risks!.ask('h', thirty);
    await c.settled();
    assert.equal(c.counts.different, 0);
    c.risks!.ask('h', { ...thirty, tier: thirty.tier + 1n });
    await c.settled();
    assert.equal(c.counts.different, 1);
    assert.match(String(read('differs.json').why), new RegExp(`^host h: kind 11 \\(capital\\) says risk ${thirty.tier} where the door says risk ${thirty.tier + 1n}$`));
  } finally {
    await c.stop();
  }
});
