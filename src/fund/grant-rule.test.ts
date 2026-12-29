import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CORE_PROGRAM } from '../core/client.js';
import { coreRunsHere } from '../door/test-core.js';
import { commitmentHours, commitmentVerdict, dayCapVerdict } from './grant-rule.js';
import { commitmentOk, dayCapOk, GRANT_HOURS } from './paymaster.js';

const TOP = (1n << 64n) - 1n;

// ---- Kind 5: a grant's spend today stays inside its day cap

test('kind 5: a grant\'s day inside 24 x tick x 1.5 is ok, one past it is not', () => {
  // One live grant at 7000: 24 x 7000 x 1.5 = 252000 a day.
  assert.equal(dayCapVerdict(245_000n, 1n, 7000n, 7000n), 'ok');
  assert.equal(dayCapVerdict(245_001n, 1n, 7000n, 7000n), 'no cap');
  assert.equal(dayCapVerdict(0n, 2n, 7000n, 504_000n), 'ok');
  assert.equal(dayCapVerdict(0n, 2n, 7000n, 504_001n), 'no cap');
});

test('kind 5: no live grant or no price is no input', () => {
  assert.equal(dayCapVerdict(0n, 0n, 7000n, 7000n), 'no input');
  assert.equal(dayCapVerdict(0n, 1n, 0n, 0n), 'no input');
  assert.equal(dayCapVerdict(0n, 1n, 7000n, -1n), 'no input', 'a cost below 0, as dayCapOk refused it');
  assert.equal(dayCapOk(0n, 1.5, 7000n, 7000n), false, 'live is a JS number: not a safe positive integer is no input, asked of nobody');
  assert.equal(dayCapOk(0n, Number.MAX_SAFE_INTEGER + 1, 7000n, 7000n), false);
});

test('kind 5 numbers at the top of 64 bits: no too_big, never a wrapped product', () => {
  // live x 24 leaves 64 bits.
  assert.equal(dayCapVerdict(0n, TOP / 24n + 1n, 1n, 0n), 'no too_big');
  // live x 24 fits, x tick does not.
  assert.equal(dayCapVerdict(0n, 1n, TOP / 24n + 1n, 0n), 'no too_big');
  // live x 24 x tick fits, x 3 does not.
  assert.equal(dayCapVerdict(0n, 1n, TOP / 72n + 1n, 0n), 'no too_big');
  assert.equal(dayCapVerdict(0n, 1n, TOP / 72n, 0n), 'ok', 'the largest day that fits');
  // spent + cost, and twice it.
  assert.equal(dayCapVerdict(TOP, 1n, 1n, 1n), 'no too_big');
  assert.equal(dayCapVerdict(TOP / 2n + 1n, 1n, TOP / 72n, 0n), 'no too_big');
  assert.equal(dayCapVerdict(TOP / 2n, 1n, TOP / 72n, 0n), 'no cap');
  // A number no line can carry.
  assert.equal(dayCapVerdict(TOP + 1n, 1n, 7000n, 7000n), 'no too_big');
  assert.equal(dayCapVerdict(-1n, 1n, 7000n, 7000n), 'no too_big');
});

/** dayCapOk before kind 5, kept here word for word as a second opinion. */
function dayCapBefore(spentToday: bigint, live: number, tick: bigint, cost: bigint): boolean {
  if (!Number.isSafeInteger(live) || live <= 0 || tick <= 0n || cost < 0n) return false;
  return (spentToday + cost) * 2n <= BigInt(live) * 24n * tick * 3n;
}

test('100,000 random questions: dayCapOk says what it said before kind 5 wherever no step leaves 64 bits', () => {
  let s = 7;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const num = (): bigint => [0n, 1n, TOP, TOP - 1n, TOP / 2n, TOP / 72n][below(40)] ?? BigInt(below(400_000));
  const counts = { ok: 0, 'no cap': 0, 'no input': 0, 'no too_big': 0 };
  for (let run = 0; run < 100_000; run++) {
    const live = [0, 1, 2, 3][below(5)] ?? below(1000);
    const [spent, tick, cost] = [num(), num(), num()];
    const said = dayCapVerdict(spent, BigInt(live), tick, cost);
    counts[said]++;
    if (said === 'no too_big') {
      // Only where a step does leave 64 bits.
      assert.ok(BigInt(live) * 24n * tick * 3n > TOP || (spent + cost) * 2n > TOP, `${spent} ${live} ${tick} ${cost}`);
      continue;
    }
    assert.equal(said === 'ok', dayCapBefore(spent, live, tick, cost), `${spent} ${live} ${tick} ${cost}`);
    assert.equal(dayCapOk(spent, live, tick, cost), said === 'ok');
    if (said === 'ok') assert.ok((spent + cost) * 2n <= BigInt(live) * 24n * tick * 3n);
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

test('the day caps the fund asks: every one the paymaster can ask answers as before', () => {
  // The paymaster asks with live 1 and cost the tick, a tick from 1 to MAX_TICK_MICRO, and spent its own sum of ticks.
  for (const tick of [1n, 2n, 7000n, 19_999n, 20_000n]) {
    for (let spent = 0n; spent <= 40n * tick; spent += tick) {
      for (const d of [-1n, 0n, 1n]) {
        const x = spent + d < 0n ? 0n : spent + d;
        assert.equal(dayCapVerdict(x, 1n, tick, tick) === 'ok', dayCapBefore(x, 1, tick, tick), `${x} ${tick}`);
      }
    }
  }
});

// ---- Kind 6: the fund opens a grant only if its balance covers every grant's remaining hours

test('kind 6: the hours are clamped in TypeScript: 720 for the new grant, each live one at most 720, a broken count 720', () => {
  assert.equal(commitmentHours([]), BigInt(GRANT_HOURS));
  assert.equal(commitmentHours([{ hoursLeft: 100 }, { hoursLeft: 20 }]), 840n);
  assert.equal(commitmentHours([{ hoursLeft: 0.2 }]), 721n, 'part of an hour is an hour');
  assert.equal(commitmentHours([{ hoursLeft: -5 }]), 720n);
  assert.equal(commitmentHours([{ hoursLeft: 9999 }]), 1440n);
  assert.equal(commitmentHours([{ hoursLeft: Number.NaN }, { hoursLeft: Infinity }]), 2160n);
});

test('kind 6: the balance covers the hours x tick x 1.1, exactly at the boundary', () => {
  const tick = 7000n;
  const need = (840n * tick * 11n) / 10n;
  assert.equal(commitmentVerdict(need, 840n, tick), 'ok');
  assert.equal(commitmentVerdict(need - 1n, 840n, tick), 'no cap');
  assert.equal(commitmentVerdict(10n ** 12n, 720n, 0n), 'no input', 'no price, no grant');
  assert.equal(commitmentVerdict(0n, 0n, 7000n), 'ok', 'nothing to cover');
});

test('kind 6 numbers at the top of 64 bits: no too_big, never a wrapped product', () => {
  assert.equal(commitmentVerdict(TOP / 10n + 1n, 720n, 7000n), 'no too_big', 'balance x 10');
  assert.equal(commitmentVerdict(TOP / 10n, 720n, 7000n), 'ok');
  assert.equal(commitmentVerdict(1n, TOP / 7000n + 1n, 7000n), 'no too_big', 'hours x tick');
  assert.equal(commitmentVerdict(1n, TOP / 77_000n + 1n, 7000n), 'no too_big', 'hours x tick x 11');
  assert.equal(commitmentVerdict(TOP / 10n, TOP / 77_000n, 7000n), 'ok');
  assert.equal(commitmentVerdict(TOP + 1n, 720n, 7000n), 'no too_big', 'a number no line can carry');
  assert.equal(commitmentVerdict(-1n, 720n, 7000n), 'no too_big');
});

/** commitmentOk before kind 6, kept here word for word as a second opinion. */
function commitmentBefore(balance: bigint, live: { hoursLeft: number }[], tick: bigint): boolean {
  if (tick <= 0n) return false;
  let hours = BigInt(GRANT_HOURS);
  for (const g of live) {
    const h = Number.isFinite(g.hoursLeft) ? Math.min(GRANT_HOURS, Math.max(0, Math.ceil(g.hoursLeft))) : GRANT_HOURS;
    hours += BigInt(h);
  }
  return balance * 10n >= hours * tick * 11n;
}

test('100,000 random questions: commitmentOk says what it said before kind 6 wherever no step leaves 64 bits', () => {
  let s = 11;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  const counts = { ok: 0, 'no cap': 0, 'no input': 0, 'no too_big': 0 };
  for (let run = 0; run < 100_000; run++) {
    const live = Array.from({ length: below(6) }, () => ({ hoursLeft: [Number.NaN, Infinity, -3, 0.5, 900][below(30)] ?? below(800) - 40 }));
    const tick = [0n, 1n, TOP / 800n, TOP][below(40)] ?? BigInt(below(20_001));
    const hours = commitmentHours(live);
    const exact = (hours * tick * 11n) / 10n;
    const balance = [0n, TOP, TOP / 10n + 1n][below(40)] ?? (below(2) ? exact + BigInt(below(5)) - 2n : BigInt(below(1 << 30)) * 1000n);
    const said = commitmentVerdict(balance < 0n ? 0n : balance, hours, tick);
    counts[said]++;
    const b = balance < 0n ? 0n : balance;
    if (said === 'no too_big') {
      assert.ok(b * 10n > TOP || hours * tick * 11n > TOP, `${b} ${hours} ${tick}`);
      continue;
    }
    assert.equal(said === 'ok', commitmentBefore(b, live, tick), `${b} ${hours} ${tick}`);
    assert.equal(commitmentOk(b, live, tick), said === 'ok');
  }
  for (const [k, v] of Object.entries(counts)) assert.ok(v > 100, `${k}: ${v}`);
});

// ---- The real program

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

/** Numbers where the rules turn: small, near each other, near 2^64 over a factor, and anywhere. */
function rng(seed: number) {
  let s = seed;
  const rnd = (): number => (s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8;
  const clip = (v: bigint): bigint => (v < 0n ? 0n : v > TOP ? TOP : v);
  const any = (): bigint => clip(((BigInt(rnd()) << 48n) | (BigInt(rnd()) << 24n) | BigInt(rnd())) >> BigInt(rnd() % 72));
  const edge = (): bigint => clip(TOP / BigInt([1, 2, 3, 10, 11, 24, 72, 7000, 77_000][rnd() % 9]!) + BigInt(rnd() % 5) - 2n);
  const some = (): bigint => [0n, 1n][rnd() % 30] ?? (rnd() % 6 === 0 ? edge() : rnd() % 2 ? BigInt(rnd() % 30_000) : any());
  return { rnd, clip, any, edge, some };
}

test('charter-core answers 200,000 random questions of kind 5 as dayCapVerdict does', { skip: coreRunsHere() }, () => {
  const { rnd, clip, some } = rng(19);
  const qs = Array.from({ length: 200_000 }, () => {
    const live = rnd() % 4 === 0 ? some() : BigInt(rnd() % 4);
    const tick = some();
    const day = live * 24n * tick * 3n;
    // Spent and cost near the cap half the time.
    const spent = rnd() % 2 ? clip(day / 2n - BigInt(rnd() % 40_000) + 20_000n) : some();
    return [spent, live, tick, rnd() % 3 ? clip(tick + BigInt(rnd() % 3) - 1n) : some()] as const;
  });
  const got = ask(qs.map((x, i) => `5 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = dayCapVerdict(...x);
    kinds.set(want, (kinds.get(want) ?? 0) + 1);
    assert.equal(got[i], `5 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['ok', 'no cap', 'no input', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core answers 200,000 random questions of kind 6 as commitmentVerdict does', { skip: coreRunsHere() }, () => {
  const { rnd, clip, some } = rng(23);
  const qs = Array.from({ length: 200_000 }, () => {
    const hours = rnd() % 3 ? BigInt(720 + rnd() % 4000) : some();
    const tick = rnd() % 3 ? BigInt(rnd() % 20_001) : some();
    const exact = (hours * tick * 11n) / 10n;
    const balance = rnd() % 2 ? clip(exact + BigInt(rnd() % 5) - 2n) : some();
    return [balance, hours, tick] as const;
  });
  const got = ask(qs.map((x, i) => `6 ${i} ${x.join(' ')}\n`).join('')).split('\n');
  const kinds = new Map<string, number>();
  qs.forEach((x, i) => {
    const want = commitmentVerdict(...x);
    kinds.set(want, (kinds.get(want) ?? 0) + 1);
    assert.equal(got[i], `6 ${i} ${want}`, x.join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  for (const k of ['ok', 'no cap', 'no input', 'no too_big']) assert.ok((kinds.get(k) ?? 0) > 500, `${k}: ${kinds.get(k)}`);
});

test('charter-core never answers a kind 5 or 6 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  assert.equal(ask('5 7 245000 1 7000 7000\n5 8 245001 1 7000 7000\n6 9 6468000 840 7000\n6 10 6467999 840 7000\n'), '5 7 ok\n5 8 no cap\n6 9 ok\n6 10 no cap\n');
  const bad = ['5 7 245000 1 7000', '5 7 245000 1 7000 7000 1', '5 7 245000 01 7000 7000', '5 7 18446744073709551616 1 7000 7000', '6 9 6468000 840', '6 9 6468000 840 7000 ', '6 9 -1 840 7000'];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});
