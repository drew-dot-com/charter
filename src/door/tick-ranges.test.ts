import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TickRanges } from './tick-ranges.js';

const P = 5000n;
const fresh = () => join(mkdtempSync(join(tmpdir(), 'ranges-')), 'signed.json');
const at = (charged: bigint, unanswered = 0n, amount = P) => ({ price: P, charged, unanswered, voucher: charged + amount });

test('one tick is signed the same range again, and never a second one, whatever the record says and after a restart', () => {
  const file = fresh();
  const a = { lease: 'a', index: 0 };
  assert.equal(new TickRanges(file).take('ch', a, at(50_000n)), true);
  assert.equal(new TickRanges(file).take('ch', a, at(50_000n)), true, 'an honest retry');
  assert.equal(new TickRanges(file).take('ch', a, at(45_000n)), true, 'a lower number gives a host nothing');
  for (const claimed of [50_001n, 54_999n, 55_000n, 60_000n]) assert.equal(new TickRanges(file).take('ch', a, at(claimed)), false, `claimed ${claimed}`);
  assert.equal(new TickRanges(file).take('ch', { lease: 'a', index: 1 }, at(55_000n)), true, 'the next tick');
  assert.equal(new TickRanges(file).take('ch', a, at(50_000n)), false, 'a tick before the last one is over');
});

test('a range another tick was charged for is that tick\'s: an honest host\'s failed tick can still be paid', () => {
  const r = new TickRanges(fresh());
  const [a, b] = [{ lease: 'a', index: 0 }, { lease: 'b', index: 0 }];
  assert.ok(r.take('ch', a, at(50_000n)));
  assert.ok(r.take('ch', b, at(50_000n)), 'b is signed the same number and the host charges it');
  assert.ok(r.take('ch', a, at(55_000n)), 'a was never charged');
  assert.equal(r.take('ch', b, at(60_000n)), false, 'b was');
});

test('a range booked as spent stays with its tick, so the tick after a lost answer can be paid', () => {
  const r = new TickRanges(fresh());
  const [lost, next] = [{ lease: 'a', index: 0 }, { lease: 'b', index: 0 }];
  assert.ok(r.take('ch', lost, at(50_000n)));
  assert.ok(r.take('ch', next, at(50_000n, 55_000n)));
  assert.ok(r.take('ch', next, at(55_000n, 55_000n)), 'the host had charged the lost one');
  assert.equal(r.take('ch', next, at(60_000n, 55_000n)), false);
  assert.equal(r.take('ch', lost, at(60_000n, 55_000n)), false);
});

test('a tick has one price over all of a host\'s channels: a host that drains one and names another gets no second', () => {
  const file = fresh();
  const a = { lease: 'a', index: 0 };
  assert.ok(new TickRanges(file).take('one', a, at(45_000n)));
  assert.equal(new TickRanges(file).take('two', a, at(0n)), false);
  assert.ok(new TickRanges(file).take('two', { lease: 'a', index: 1 }, at(0n)), 'its next tick');
  assert.equal(new TickRanges(file).take('one', a, at(45_000n)), false, 'and the one before is over on every channel');
  assert.ok(new TickRanges(file).take('two', { lease: 'b', index: 0 }, at(5_000n)));
});

test('may() answers as take() would and changes nothing; a file that does not parse signs nothing', () => {
  const file = fresh();
  const r = new TickRanges(file);
  const a = { lease: 'a', index: 0 };
  assert.ok(r.may('ch', a, at(50_000n)));
  assert.ok(r.may('ch', a, at(55_000n)));
  writeFileSync(file, '{');
  assert.throws(() => r.take('ch', a, at(50_000n)));
});

test('any order of signing, claiming and restarting: no more is signed than one price for each tick', () => {
  let s = 1;
  const below = (n: number): number => ((s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0) >>> 8) % n;
  let refused = 0;
  for (let run = 0; run < 400; run++) {
    const file = fresh();
    const channels = [0, 1].map(() => ({ max: 50_000n, record: 50_000n, unanswered: 0n }));
    const ticks = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const tick = { lease: String(below(4)), index: Math.floor(i / 20) };
      const c = channels[below(2)]!;
      const amount = BigInt(1 + below(Number(P)));
      const q = at(c.record, c.unanswered, below(3) ? P : amount);
      if (new TickRanges(file).take(c === channels[0] ? 'one' : 'two', tick, q)) {
        ticks.add(`${tick.lease}:${tick.index}`);
        if (q.voucher > c.max) c.max = q.voucher;
        if (below(6) === 0 && q.voucher > c.unanswered) c.unanswered = q.voucher;
      } else refused++;
      // The host claims anything it was signed for, or shows the door an old number.
      c.record = below(3) ? c.record : BigInt(below(Number(c.max) + 1));
      if (below(4) === 0) c.record = c.max;
      const signed = channels.reduce((sum, x) => sum + x.max - 50_000n, 0n);
      assert.ok(signed <= P * BigInt(ticks.size), `run ${run}, step ${i}: ${signed} for ${ticks.size} ticks`);
    }
  }
  assert.ok(refused > 1000, String(refused));
});
