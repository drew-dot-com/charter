import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE_PROGRAM, CoreClient, requireRules } from './client.js';
import { askLine, modeOf, RULES, type CoreRule } from './rules.js';
import { coreRunsHere, FAKE_CORE, nodeProgram } from '../door/test-core.js';

const TICK = RULES[0]!;
const RANGES = RULES[1]!;
const DEPOSIT = RULES[2]!;
const TIMEOUT = RULES[3]!;
const REFERRAL = RULES[7]!;
const SWEEP = RULES[8]!;
const PAID = RULES[9]!;
/** A kind that no program answers yet. */
const LATER: CoreRule = { kind: 14, name: 'later', setting: 'CHARTER_CORE_LATER', check: { fields: [1n], answer: 'yes' } };
/** A program from before kind 2: it answers kind 1 alone. */
const KIND_1_ONLY = FAKE_CORE.replace("if (l.startsWith('2 '))", 'if (false)').replace("if (l.startsWith('3 '))", 'if (false)').replace("if (l.startsWith('4 '))", 'if (false)');
/** A program from before kind 3: it answers kinds 1 and 2. */
const KIND_2_ONLY = FAKE_CORE.replace("if (l.startsWith('3 '))", 'if (false)').replace("if (l.startsWith('4 '))", 'if (false)');
/** A program from before kind 4: it answers kinds 1 to 3. */
const KIND_3_ONLY = FAKE_CORE.replace("if (l.startsWith('4 '))", 'if (false)');
/** A program from before kind 8: it answers kinds 1 to 7. */
const KIND_7_ONLY = FAKE_CORE.replace("if (l.startsWith('8 '))", 'if (false)').replace("if (l.startsWith('9 '))", 'if (false)');
/** A program from before kind 9: it answers kinds 1 to 8. */
const KIND_8_ONLY = FAKE_CORE.replace("if (l.startsWith('9 '))", 'if (false)').replace("if (l.startsWith('10 '))", 'if (false)');
/** A program from before kind 10: it answers kinds 1 to 9. */
const KIND_9_ONLY = FAKE_CORE.replace("if (l.startsWith('10 '))", 'if (false)');

/** A program from before kind 13: it answers kinds 1 to 12. */
const KIND_12_ONLY = FAKE_CORE.replace("if (l.startsWith('13 '))", 'if (false)');

/** A program from before kinds 11 and 12: it answers kinds 1 to 10. */
const KIND_10_ONLY = FAKE_CORE.replace("if (l.startsWith('11 '))", 'if (false)').replace("if (l.startsWith('12 '))", 'if (false)');

const client = (o: Partial<ConstructorParameters<typeof CoreClient>[0]> = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'core-client-'));
  const said: string[] = [];
  const core = new CoreClient({ dataDir, log: (m) => said.push(m), answerMs: 20_000, waitMs: 20_000, ...nodeProgram(FAKE_CORE), ...o });
  return { core, said, dataDir };
};

test('askLine: the kind, the id and the fields, single spaces, no line feed', () => {
  assert.equal(askLine(2, 7n, [1n, 2n]), '2 7 1 2');
  assert.equal(askLine(1, 1n, TICK.check.fields), '1 1 5000 5000 50000 50000 0');
});

test('RULES: kind 1 is the tick rule under CHARTER_CORE, with the first example of core/README.md as its known answer', () => {
  assert.deepEqual(TICK, { kind: 1, name: 'tick', setting: 'CHARTER_CORE', check: { fields: [5000n, 5000n, 50_000n, 50_000n, 0n], answer: 'sign 55000' } });
  assert.deepEqual(RANGES, { kind: 2, name: 'ranges', setting: 'CHARTER_CORE_RANGES', check: { fields: [5000n, 0n, 50_000n, 55_000n, 0n, 0n], answer: 'take 5000' } });
  assert.deepEqual(DEPOSIT, { kind: 3, name: 'deposit', setting: 'CHARTER_CORE_DEPOSIT', check: { fields: [100_000n, 1_000_000n, 0n, 0n], answer: 'give 100000' } });
  assert.deepEqual(TIMEOUT, { kind: 4, name: 'timeout', setting: 'CHARTER_CORE_TIMEOUT', check: { fields: [0n, 5000n, 100_000n], answer: 'ok' } });
  assert.deepEqual(REFERRAL, { kind: 8, name: 'referral', setting: 'CHARTER_CORE_REFERRAL', check: { fields: [200_000n, 5_000_000n, 100_000n, 100_000_000n, 5_000_000n], answer: 'pay 200000' } });
  assert.deepEqual(SWEEP, { kind: 9, name: 'sweep', setting: 'CHARTER_CORE_SWEEP', check: { fields: [40_000_000n, 15_000_000n, 0n], answer: 'send 25000000' } });
  assert.deepEqual(PAID, { kind: 10, name: 'paid', setting: 'CHARTER_CORE_PAID', check: { fields: [1000n, 3_600_000n, 12n], answer: 'until 43201000' } });
  assert.deepEqual(RULES[10], { kind: 11, name: 'capital', setting: 'CHARTER_CORE_CAPITAL', check: { fields: [0n, 500_000n, 13_000n, 5000n, 9000n], answer: 'risk 487000' } });
  assert.deepEqual(RULES[11], { kind: 12, name: 'refund', setting: 'CHARTER_CORE_REFUND', check: { fields: [161_000n, 1n, 0n], answer: 'refund 161000' } });
  assert.deepEqual(RULES[12], { kind: 13, name: 'floor', setting: 'CHARTER_CORE_FLOOR', check: { fields: [1000n, 3_600_000n, 2n, 3_600_000n, 1000n, 0n, 0n, 0n, 43_201_000n, 1n, 1n], answer: 'show 126001000' } });
  assert.deepEqual(RULES.map((r) => r.kind), RULES.map((_, i) => i + 1), 'kinds count up from 1');
});

test('RULES: kinds 5 and 6 are the grant fund\'s day cap and commitment, both under CHARTER_CORE_GRANT', () => {
  assert.deepEqual(RULES[4], { kind: 5, name: 'day_cap', setting: 'CHARTER_CORE_GRANT', check: { fields: [0n, 1n, 5000n, 5000n], answer: 'ok' } });
  assert.deepEqual(RULES[5], { kind: 6, name: 'commitment', setting: 'CHARTER_CORE_GRANT', check: { fields: [3_960_000n, 720n, 5000n], answer: 'ok' } });
});

test('RULES: kind 7 is the allowance biller\'s pull, under CHARTER_CORE_PULL', () => {
  assert.deepEqual(RULES[6], { kind: 7, name: 'pull', setting: 'CHARTER_CORE_PULL', check: { fields: [0n, 5000n, 1_000_000n], answer: 'pull 120000' } });
});

test('modeOf: off when unset, and any other value than off, shadow or on is refused by name', () => {
  assert.equal(modeOf(LATER, {}), 'off');
  assert.equal(modeOf(RANGES, { CHARTER_CORE_RANGES: ' ' }), 'off');
  assert.equal(modeOf(RANGES, { CHARTER_CORE_RANGES: ' shadow ' }), 'shadow');
  assert.equal(modeOf(RANGES, { CHARTER_CORE_RANGES: 'on', CHARTER_CORE: 'off' }), 'on');
  assert.throws(() => modeOf(RANGES, { CHARTER_CORE_RANGES: 'yes' }), /CHARTER_CORE_RANGES must be off, shadow or on/);
  assert.throws(() => modeOf(TICK, { CHARTER_CORE: 'ON' }), /CHARTER_CORE must be off, shadow or on/);
});

test('decide: true only for the answer the service has', async () => {
  const { core } = client();
  try {
    assert.equal(await core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), true);
    assert.equal(await core.decide(TICK, 'h', TICK.check.fields, 'sign 55001'), false);
    assert.equal(await core.decide(TICK, 'h', [5000n, 5000n, 50_000n, 55_000n, 0n], 'no charged'), true);
  } finally {
    core.stop();
  }
});

test('decide resolves false when the answer differs, when it is late, and when the program is missing', async () => {
  const late = client({ ...nodeProgram("process.stdin.on('data', () => {})"), waitMs: 200, answerMs: 50 });
  const missing = client({ program: '/no/such/charter-core', args: [], waitMs: 200 });
  const differs = client();
  try {
    let t = Date.now();
    assert.equal(await late.core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), false, 'late');
    assert.ok(Date.now() - t < 5000);
    t = Date.now();
    assert.equal(await missing.core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), false, 'missing');
    assert.ok(Date.now() - t < 5000);
    assert.ok(missing.said.some((m) => /ENOENT/.test(m)), missing.said.join('; '));
    assert.equal(await differs.core.decide(TICK, 'h', TICK.check.fields, 'no charged'), false, 'differs');
    assert.ok(differs.said.some((m) => /DIFFERS/.test(m)));
    await differs.core.settled();
    const lines = readFileSync(join(differs.dataDir, 'core-shadow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => l.kind), ['start', 'answer', 'blocked']);
    assert.deepEqual(lines[1], { ...lines[1], rule: 'tick', who: 'h', fields: ['5000', '5000', '50000', '50000', '0'], ours: 'no charged', core: 'sign 55000', same: false });
  } finally {
    for (const c of [late, missing, differs]) c.core.stop();
  }
});

test('decide: a full queue is one unanswered question, not one counted and written down at every retry', async () => {
  const { core, dataDir } = client({ ...nodeProgram("process.stdin.on('data', () => {})"), waitMs: 300 });
  try {
    // Every place in the queue is taken by a question the program never answers.
    for (let i = 0; i < 256; i++) core.put(TICK.kind, TICK.check.fields, () => undefined, true);
    assert.equal(await core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), false);
    assert.deepEqual({ ...core.counts }, { asked: 1, same: 0, different: 0, unanswered: 1, lost: 0 });
    await core.drained(1000);
    const lines = readFileSync(join(dataDir, 'core-shadow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => l.kind), ['start', 'no_answer', 'blocked']);
    assert.equal(lines[1]!.why, 'busy');
  } finally {
    core.stop();
  }
});

test('decide: a place freeing in a full queue is taken, and the question that reaches the program is counted and written down', async () => {
  const slow = "require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const n = l.split(' '); setTimeout(() => console.log(n[0] + ' ' + n[1] + ' sign 55000'), 50) })";
  const { core, dataDir } = client({ ...nodeProgram(slow), waitMs: 5000 });
  try {
    for (let i = 0; i < 256; i++) core.put(TICK.kind, TICK.check.fields, () => undefined, true);
    assert.equal(await core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), true);
    assert.deepEqual({ ...core.counts }, { asked: 2, same: 1, different: 0, unanswered: 1, lost: 0 });
    await core.drained(1000);
    const lines = readFileSync(join(dataDir, 'core-shadow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => l.kind), ['start', 'no_answer', 'answer']);
  } finally {
    core.stop();
  }
});

test('ask: does not wait, and writes down both answers', async () => {
  const { core, dataDir } = client();
  try {
    assert.equal(core.ask(TICK, 'h', TICK.check.fields, 'sign 55000'), undefined);
    core.ask(TICK, 'h', TICK.check.fields, 'sign 1');
    await core.settled();
    assert.deepEqual(core.counts, { asked: 2, same: 1, different: 1, unanswered: 0, lost: 0 });
    const lines = readFileSync(join(dataDir, 'core-shadow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => [l.kind, l.same]), [['start', undefined], ['answer', true], ['answer', false]]);
  } finally {
    core.stop();
  }
});

test('supports: true when the known question gets its known answer', async () => {
  const { core } = client();
  try {
    assert.equal(await core.supports(TICK), true);
  } finally {
    core.stop();
  }
});

test('supports is false for a kind the program answers "1 0 no unreadable" to', async () => {
  const { core, said } = client();
  try {
    assert.equal(await core.supports(LATER), false);
    assert.equal(await core.supports(RANGES), true);
    // That answer is the program's answer to that line, in order: it is not stopped for it.
    assert.equal(await core.supports(TICK), true);
    assert.ok(!said.some((m) => /stopped/.test(m)), said.join('; '));
  } finally {
    core.stop();
  }
});

test('an answer of another kind is not taken for the answer', async () => {
  const other = "require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const n = l.split(' '); console.log('2 ' + n[1] + ' sign 55000') })";
  const { core, said } = client({ ...nodeProgram(other), waitMs: 300 });
  try {
    assert.equal(await core.decide(TICK, 'h', TICK.check.fields, 'sign 55000'), false);
    assert.ok(said.some((m) => /stopped \(unreadable\)/.test(m)), said.join('; '));
  } finally {
    core.stop();
  }
});

test('a 513-byte line is not sent and counts as lost', async () => {
  const kind9: CoreRule = { kind: 9, name: 'nine', setting: 'CHARTER_CORE_NINE', check: { fields: [], answer: 'yes' } };
  const twenty = 10n ** 19n;
  // `9 1` and `9 2`, then 24 fields of 20 digits and one more: 3 + 24 * 21 + 6 bytes.
  const fields = (last: bigint) => [...Array<bigint>(24).fill(twenty), last];
  assert.equal(askLine(9, 1n, fields(10_000n)).length, 513);
  const { core, said } = client();
  try {
    assert.equal(await core.decide(kind9, 'h', fields(1000n), 'yes'), false, '512 bytes is sent, and answered');
    assert.deepEqual({ ...core.counts }, { asked: 1, same: 0, different: 1, unanswered: 0, lost: 0 });
    assert.equal(await core.decide(kind9, 'h', fields(10_000n), 'yes'), false);
    assert.deepEqual({ ...core.counts }, { asked: 2, same: 0, different: 1, unanswered: 0, lost: 1 });
    assert.ok(said.some((m) => /513 bytes/.test(m)), said.join('; '));
  } finally {
    core.stop();
  }
});

test('a setting that is `on` ahead of the binary stops the process', async () => {
  const { core } = client(nodeProgram(KIND_1_ONLY));
  try {
    await requireRules(core, { CHARTER_CORE: 'on' });
    await requireRules(core, { CHARTER_CORE_RANGES: 'off' });
    await assert.rejects(requireRules(core, { CHARTER_CORE_RANGES: 'on' }), /^Error: CHARTER_CORE_RANGES needs a newer charter-core$/);
  } finally {
    core.stop();
  }
  const two = client(nodeProgram(KIND_2_ONLY));
  try {
    await requireRules(two.core, { CHARTER_CORE_RANGES: 'on', CHARTER_CORE_DEPOSIT: 'off' });
    await assert.rejects(requireRules(two.core, { CHARTER_CORE_RANGES: 'on', CHARTER_CORE_DEPOSIT: 'on' }), /^Error: CHARTER_CORE_DEPOSIT needs a newer charter-core$/);
  } finally {
    two.core.stop();
  }
  const three = client(nodeProgram(KIND_3_ONLY));
  try {
    await requireRules(three.core, { CHARTER_CORE_DEPOSIT: 'on', CHARTER_CORE_TIMEOUT: 'off' });
    await assert.rejects(requireRules(three.core, { CHARTER_CORE_TIMEOUT: 'on' }), /^Error: CHARTER_CORE_TIMEOUT needs a newer charter-core$/);
  } finally {
    three.core.stop();
  }
  const seven = client(nodeProgram(KIND_7_ONLY));
  try {
    await requireRules(seven.core, { CHARTER_CORE_TIMEOUT: 'on', CHARTER_CORE_PULL: 'on', CHARTER_CORE_REFERRAL: 'off' });
    await assert.rejects(requireRules(seven.core, { CHARTER_CORE_REFERRAL: 'on' }), /^Error: CHARTER_CORE_REFERRAL needs a newer charter-core$/);
  } finally {
    seven.core.stop();
  }
  const eight = client(nodeProgram(KIND_8_ONLY));
  try {
    await requireRules(eight.core, { CHARTER_CORE_REFERRAL: 'on', CHARTER_CORE_SWEEP: 'off' });
    await assert.rejects(requireRules(eight.core, { CHARTER_CORE_SWEEP: 'on' }), /^Error: CHARTER_CORE_SWEEP needs a newer charter-core$/);
  } finally {
    eight.core.stop();
  }
  const nine = client(nodeProgram(KIND_9_ONLY));
  try {
    await requireRules(nine.core, { CHARTER_CORE_SWEEP: 'on', CHARTER_CORE_PAID: 'off' });
    await assert.rejects(requireRules(nine.core, { CHARTER_CORE_PAID: 'on' }), /^Error: CHARTER_CORE_PAID needs a newer charter-core$/);
  } finally {
    nine.core.stop();
  }
  const ten = client(nodeProgram(KIND_10_ONLY));
  try {
    await requireRules(ten.core, { CHARTER_CORE_PAID: 'on' });
    await assert.rejects(requireRules(ten.core, { CHARTER_CORE_CAPITAL: 'on' }), /^Error: CHARTER_CORE_CAPITAL needs a newer charter-core$/);
    await assert.rejects(requireRules(ten.core, { CHARTER_CORE_REFUND: 'on' }), /^Error: CHARTER_CORE_REFUND needs a newer charter-core$/);
  } finally {
    ten.core.stop();
  }
  const twelve = client(nodeProgram(KIND_12_ONLY));
  try {
    await assert.rejects(requireRules(twelve.core, { CHARTER_CORE_FLOOR: 'on' }), /^Error: CHARTER_CORE_FLOOR needs a newer charter-core$/);
  } finally {
    twelve.core.stop();
  }
  const now = client();
  try {
    await requireRules(now.core, { CHARTER_CORE: 'on', CHARTER_CORE_RANGES: 'on', CHARTER_CORE_DEPOSIT: 'on', CHARTER_CORE_TIMEOUT: 'on', CHARTER_CORE_REFERRAL: 'on', CHARTER_CORE_SWEEP: 'on', CHARTER_CORE_PAID: 'on', CHARTER_CORE_CAPITAL: 'on', CHARTER_CORE_REFUND: 'on', CHARTER_CORE_FLOOR: 'on' });
  } finally {
    now.core.stop();
  }
});

test('a program that did not start stops a process whose setting is `on` too, and says so', async () => {
  const { core } = client({ program: '/no/such/charter-core', args: [], waitMs: 200 });
  try {
    await assert.rejects(requireRules(core, { CHARTER_CORE_RANGES: 'on' }), /^Error: CHARTER_CORE_RANGES: charter-core did not start$/);
  } finally {
    core.stop();
  }
});

/** A program whose first answer comes `ms` after it starts, as one read from a cold disk. */
const slowStart = (ms: number) => FAKE_CORE.replace('/*heard*/', `if (!globalThis.up) return void setTimeout(() => { globalThis.up = true; globalThis.again(l); }, ${ms});`).replace(".on('line', (l) =>", ".on('line', globalThis.again = (l) =>");

test('supports: in shadow a first answer slower than shadow waits is waited for, and a program that stopped is started again', async () => {
  // Shadow gives an answer 250 ms (CORE_ANSWER_MS) and starts a stopped program again only after 30 s.
  const { core } = client({ ...nodeProgram(slowStart(600)), answerMs: undefined, waitMs: 5000 });
  try {
    const at = Date.now();
    assert.equal(await core.supports(TICK), true);
    assert.ok(Date.now() - at >= 500);
  } finally {
    core.stop();
  }
  const killed = client({ ...nodeProgram(slowStart(400)), answerMs: undefined, waitMs: 5000 });
  try {
    killed.core.ask(TICK, 'h', TICK.check.fields, 'sign 55000');
    await killed.core.settled();
    assert.equal(killed.core.running, false, 'the late answer ended it');
    assert.equal(await killed.core.supports(TICK), true, 'started again though it is shadow and 30 s have not passed');
  } finally {
    killed.core.stop();
  }
});

test('requireRules: a rule in shadow never stops the process; it is reported as missing, and one that is on still stops it', async () => {
  const { core } = client(nodeProgram(KIND_2_ONLY));
  const missing: string[] = [];
  const asked = { supports: (r: CoreRule) => core.supports(r), get running() { return core.running; }, missing: (r: CoreRule, why: string) => void missing.push(`${r.kind}: ${why}`) };
  try {
    await requireRules(asked, { CHARTER_CORE_RANGES: 'shadow', CHARTER_CORE_DEPOSIT: 'shadow', CHARTER_CORE_TIMEOUT: 'shadow' });
    assert.deepEqual(missing, ['3: CHARTER_CORE_DEPOSIT needs a newer charter-core', '4: CHARTER_CORE_TIMEOUT needs a newer charter-core']);
    await assert.rejects(requireRules(asked, { CHARTER_CORE_DEPOSIT: 'shadow', CHARTER_CORE_TIMEOUT: 'on' }), /^Error: CHARTER_CORE_TIMEOUT needs a newer charter-core$/);
  } finally {
    core.stop();
  }
});

test('the real program answers kind 1 as before, and kind 2', { skip: coreRunsHere() }, async () => {
  const { core } = client({ program: CORE_PROGRAM, args: [] });
  try {
    assert.equal(await core.supports(TICK), true);
    assert.equal(await core.supports(RANGES), true);
    assert.equal(await core.supports(DEPOSIT), true);
    assert.equal(await core.supports(TIMEOUT), true);
    assert.equal(await core.supports(REFERRAL), true);
    assert.equal(await core.supports(SWEEP), true);
    assert.equal(await core.supports(PAID), true);
    assert.equal(await core.supports(LATER), false);
    assert.equal(await core.decide(TICK, 'h', [5000n, 5000n, 50_000n, 55_000n, 0n], 'no charged'), true);
  } finally {
    core.stop();
  }
});
