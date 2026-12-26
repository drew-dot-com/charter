import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAKE_CORE, nodeProgram } from '../door/test-core.js';
import { RULES } from './rules.js';
import { ServiceCore } from './service.js';

const DAY_CAP = RULES[4]!;
const COMMITMENT = RULES[5]!;

const make = (env: NodeJS.ProcessEnv, o: Partial<Parameters<typeof ServiceCore.create>[0]> = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'service-core-'));
  const core = ServiceCore.create({ service: 'charter-test', dataDir, rules: [DAY_CAP, COMMITMENT], env, held: 'a test payment was not made', answerMs: 10_000, waitMs: 2000, log: () => undefined, ...nodeProgram(FAKE_CORE), ...o });
  return { core, dataDir, state: () => JSON.parse(readFileSync(join(dataDir, 'core-state.json'), 'utf8')) };
};

test('off: nothing runs, and the answer is the service\'s own', () => {
  assert.equal(make({}).core, undefined);
});

test('in charge: the state file says when it last answered its known questions rightly', async () => {
  const { core, state } = make({ CHARTER_CORE_GRANT: 'on' }, { checkMs: 50 });
  try {
    for (let i = 0; i < 100 && state().answeredAt === undefined; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(typeof state().answeredAt, 'number');
    assert.equal(state().blocked, 0);
    assert.equal(await core!.ruled(DAY_CAP, 'grant g', [0n, 1n, 5000n, 5000n], 'ok', true, 'why'), true);
  } finally {
    core!.stop();
  }
});

test('in charge: a program that answers a known question wrongly gives no yes, even to an answer it shares', async () => {
  // Kind 6 says no cap to everything: its known question is answered wrongly, and kind 5 is right.
  const wrong = nodeProgram(FAKE_CORE.replace("(no ? ' no ' + no : ' ok')", "(n[0] === 6n ? ' no cap' : no ? ' no ' + no : ' ok')"));
  const { core, state } = make({ CHARTER_CORE_GRANT: 'on' }, { checkMs: 50, ...wrong });
  try {
    for (let i = 0; i < 100 && core!.counts.asked === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await core!.ruled(DAY_CAP, 'grant g', [0n, 1n, 5000n, 5000n], 'ok', true, 'it is unfit'), false);
    assert.equal(state().answeredAt, undefined);
    assert.equal(state().why, 'it is unfit');
  } finally {
    core!.stop();
  }
});

test('in charge: a wrong known answer beside a silent one still gives no yes', async () => {
  // Asked first, kind 6 answers its known question wrongly; kind 5 does not answer its own at all.
  // The wrong answer alone says the program does not have these rules, so nothing it says is a yes.
  const wrongAndSilent = nodeProgram(FAKE_CORE.replace('/*heard*/', "if (l.startsWith('5 ') && l.split(' ').slice(2).join(' ') === '0 1 5000 5000') return; if (l.startsWith('6 ')) return process.stdout.write('6 ' + l.split(' ')[1] + ' no cap\\n');"));
  const { core, state } = make({ CHARTER_CORE_GRANT: 'on' }, { checkMs: 10_000, answerMs: 200, rules: [COMMITMENT, DAY_CAP], ...wrongAndSilent });
  try {
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await core!.ruled(DAY_CAP, 'grant g', [0n, 1n, 5000n, 4000n], 'ok', true, 'it is unfit'), false);
    assert.equal(state().answeredAt, undefined);
    assert.equal(state().why, 'it is unfit');
  } finally {
    core!.stop();
  }
});

test('shadow: a number no line can carry is not asked, and the answer is the service\'s own', async () => {
  const { core, dataDir } = make({ CHARTER_CORE_GRANT: 'shadow' });
  try {
    assert.equal(await core!.ruled(COMMITMENT, 'grant g', [1n << 64n, 720n, 5000n], 'no too_big', false, 'why'), false);
    assert.equal(await core!.ruled(COMMITMENT, 'grant g', [3_960_000n, 720n, 5000n], 'ok', true, 'why'), true);
    await core!.settled();
    assert.equal(core!.counts.asked, 1);
    assert.equal(core!.counts.same, 1);
    assert.equal(existsSync(join(dataDir, 'core-state.json')), false);
    assert.equal(existsSync(join(dataDir, 'core-differs.json')), false);
  } finally {
    core!.stop();
  }
});

/** Down until `flag` exists, then FAKE_CORE. */
const downUntil = (flag: string) => nodeProgram(`if (!require('fs').existsSync(${JSON.stringify(flag)})) process.exit(1);\n${FAKE_CORE}`);
const until = async (ok: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok());
};

test('shadow, a program that does not answer at start: the service goes on, the watched file says so, and it compares once the program answers', async () => {
  const flag = join(mkdtempSync(join(tmpdir(), 'service-core-')), 'up');
  const said: string[] = [];
  const env = { CHARTER_CORE_GRANT: 'shadow' };
  const { core, dataDir } = make(env, { ...downUntil(flag), waitMs: 300, recheckMs: 50, restartMs: 0, log: (m) => said.push(m) });
  const differs = () => JSON.parse(readFileSync(join(dataDir, 'core-differs.json'), 'utf8')) as { count: number; why: string; unanswered?: boolean };
  try {
    await core!.require(env);
    assert.equal(await core!.ruled(DAY_CAP, 'grant g', [0n, 1n, 5000n, 5000n], 'ok', true, 'why'), true, 'the service decides');
    assert.match(differs().why, /kind [56] \(\w+\) is not compared: CHARTER_CORE_GRANT/);
    assert.equal(differs().unanswered, true);
    assert.equal(differs().count, 0, 'not a difference');
    assert.ok(said.some((m) => /is not compared/.test(m)), said.join('; '));
    writeFileSync(flag, '');
    await until(() => said.filter((m) => /answers now/.test(m)).length === 2);
    const same = core!.counts.same;
    assert.equal(await core!.ruled(DAY_CAP, 'grant g', [0n, 1n, 5000n, 5000n], 'ok', true, 'why'), true);
    await core!.settled();
    assert.equal(core!.counts.same, same + 1);
  } finally {
    core!.stop();
  }
});

test('on, a program that does not answer at start stops the service', async () => {
  const env = { CHARTER_CORE_GRANT: 'on' };
  const { core } = make(env, { program: '/no/such/charter-core', args: [], waitMs: 200 });
  await assert.rejects(core!.require(env), /CHARTER_CORE_GRANT: charter-core did not start/);
});

test('shadow: an hourly line of totals, and an hour of questions with no answer at all is written to the watched file', async () => {
  const said: string[] = [];
  const dead = make({ CHARTER_CORE_GRANT: 'shadow' }, { program: '/no/such/charter-core', args: [], hourMs: 300, log: (m) => said.push(m) });
  const well = make({ CHARTER_CORE_GRANT: 'shadow' }, { hourMs: 300 });
  const file = (d: string) => join(d, 'core-differs.json');
  try {
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(existsSync(file(dead.dataDir)), false, 'nothing asked: nothing to say');
    for (const c of [dead, well]) await c.core!.ruled(COMMITMENT, 'grant g', [3_960_000n, 720n, 5000n], 'ok', true, 'why');
    await until(() => existsSync(file(dead.dataDir)));
    const d = JSON.parse(readFileSync(file(dead.dataDir), 'utf8'));
    assert.match(d.why, /kind 6 \(commitment\): 1 asked in the last hour and none answered/);
    assert.equal(d.unanswered, true);
    assert.ok(said.some((m) => m === 'charter-test: charter-core (CHARTER_CORE_GRANT shadow) since start: 1 asked, 0 the same, 0 different, 1 unanswered, 0 lines not written'), said.join('; '));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(existsSync(file(well.dataDir)), false, 'one that answers writes none');
    assert.ok(readFileSync(join(well.dataDir, 'core-shadow.jsonl'), 'utf8').includes('"kind":"summary"'));
  } finally {
    dead.core!.stop();
    well.core!.stop();
  }
});
