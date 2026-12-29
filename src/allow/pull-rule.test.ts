import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CORE_PROGRAM } from '../core/client.js';
import { coreRunsHere } from '../door/test-core.js';
import { pullNeed, PULL_TICKS } from './biller.js';
import { pullAnswerText, pullFields, pullVerdict } from './pull-rule.js';

const TOP = (1n << 64n) - 1n;

test('kind 7: what to pull so the credit covers a tick, as pullNeed said', () => {
  assert.deepEqual(pullVerdict(0n, 7000n, 5_208_000n), { pull: 168_000n }, 'a day of ticks');
  assert.deepEqual(pullVerdict(7000n, 7000n, 5_208_000n), { pull: 0n }, 'the credit covers it');
  assert.deepEqual(pullVerdict(3000n, 7000n, 5_208_000n), { pull: 165_000n }, 'a day of ticks less the credit');
  assert.deepEqual(pullVerdict(0n, 7000n, 50_000n), { pull: 50_000n }, 'what the permission has left');
  assert.deepEqual(pullVerdict(0n, 7000n, 6999n), { pull: 0n }, 'less than the one tick needed');
  assert.deepEqual(pullVerdict(3000n, 7000n, 4000n), { pull: 4000n }, 'exactly what makes the tick');
  assert.deepEqual(pullVerdict(3000n, 7000n, 3999n), { pull: 0n });
  assert.equal(pullAnswerText({ pull: 168_000n }), 'pull 168000');
  assert.equal(pullAnswerText({ pull: 0n }), 'pull 0');
  assert.equal(pullAnswerText({ no: 'too_big' }), 'no too_big');
  assert.deepEqual(pullFields(1n, 2n, 3n), [1n, 2n, 3n]);
});

test('kind 7 numbers at the top of 64 bits: no too_big, never a wrapped day of ticks', () => {
  assert.deepEqual(pullVerdict(0n, TOP / 24n + 1n, TOP), { no: 'too_big' });
  assert.deepEqual(pullVerdict(TOP, TOP / 24n + 1n, 0n), { no: 'too_big' }, 'every step is checked, even with the credit enough');
  assert.deepEqual(pullVerdict(0n, TOP / 24n, TOP), { pull: (TOP / 24n) * 24n }, 'the largest day that fits');
  assert.deepEqual(pullVerdict(TOP + 1n, 7000n, 0n), { no: 'too_big' }, 'a number no line can carry');
  assert.deepEqual(pullVerdict(-1n, 7000n, 0n), { no: 'too_big' });
});

test('kind 7: a permission with more left than a line can carry is sent as 2^64 - 1, and pulls the same', () => {
  // A spend permission's allowance is up to 160 bits; the pull is at most a day of ticks, far under 2^64.
  assert.equal(pullNeed(0n, 7000n, 1n << 100n), 168_000n);
  assert.deepEqual(pullFields(0n, 7000n, 1n << 100n), [0n, 7000n, TOP]);
  assert.equal(pullNeed(0n, 7000n, TOP + 1n), 168_000n);
});

/** pullNeed before kind 7, kept here word for word as a second opinion. */
function pullBefore(creditMicro: bigint, tickMicro: bigint, remainingMicro: bigint): bigint {
  if (creditMicro >= tickMicro) return 0n;
  const want = PULL_TICKS * tickMicro - creditMicro;
  const need = want < remainingMicro ? want : remainingMicro;
  return need < tickMicro - creditMicro ? 0n : need;
}

test('100,000 random questions: pullNeed pulls what it pulled before kind 7, and inside the contract', () => {
  let s = 13;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const counts = { zero: 0, some: 0, too_big: 0 };
  for (let run = 0; run < 100_000; run++) {
    const tick = [0n, 1n, TOP / 24n, TOP / 24n + 1n, TOP][below(40)] ?? BigInt(below(20_001));
    const credit = [0n, TOP, tick, tick - 1n][below(10)] ?? BigInt(below(30_000));
    const remaining = [0n, TOP, 1n << 100n][below(20)] ?? BigInt(below(600_000));
    const c = credit < 0n ? 0n : credit;
    const said = pullVerdict(c, tick, remaining > TOP ? TOP : remaining);
    const need = pullNeed(c, tick, remaining);
    if ('no' in said) {
      counts.too_big++;
      assert.ok(tick * 24n > TOP || c > TOP, `${c} ${tick} ${remaining}`);
      assert.equal(need, 0n, 'too_big pulls nothing');
      continue;
    }
    counts[said.pull === 0n ? 'zero' : 'some']++;
    assert.equal(need, said.pull);
    assert.equal(need, pullBefore(c, tick, remaining), `${c} ${tick} ${remaining}`);
    // The contract: at most what is left, at most a day of ticks, and a pull makes the tick.
    assert.ok(need <= remaining && need <= 24n * tick && (need === 0n || c + need >= tick), `${c} ${tick} ${remaining}`);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 7 as pullVerdict does', { skip: coreRunsHere() }, () => {
  let s = 29;
  const rnd = (): number => (s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8;
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const qs = Array.from({ length: 200_000 }, () => {
    const tick = rnd() % 8 === 0 ? clip(TOP / 24n + BigInt(rnd() % 5) - 2n) : rnd() % 3 ? BigInt(rnd() % 20_001) : any();
    const credit = rnd() % 3 === 0 ? clip(tick + BigInt(rnd() % 5) - 2n) : rnd() % 2 ? BigInt(rnd() % 30_000) : any();
    const want = tick * 24n - credit;
    const remaining = rnd() % 2 ? clip((rnd() % 2 ? want : tick - credit) + BigInt(rnd() % 5) - 2n) : any();
    return [credit, tick, remaining] as const;
  });
  const got = ask(qs.map((x, i) => `7 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = pullAnswerText(pullVerdict(...x));
    const k = want === 'pull 0' ? want : want.replace(/ \d+$/, '');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    assert.equal(got[i], `7 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['pull 0', 'pull', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 7 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  assert.equal(ask('7 7 0 7000 5208000\n7 8 7000 7000 5208000\n7 9 0 7000 6999\n'), '7 7 pull 168000\n7 8 pull 0\n7 9 pull 0\n');
  const bad = ['7 7 0 7000', '7 7 0 7000 5208000 1', '7 7 0 07000 5208000', '7 7 0 7000 18446744073709551616', '7 7 0 7000 5208000 ', '7 7 -1 7000 5208000'];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});
