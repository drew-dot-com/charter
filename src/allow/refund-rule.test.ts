import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CORE_PROGRAM } from '../core/client.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { refundAnswerText, refundFields, refundVerdict } from './refund-rule.js';

const TOP = (1n << 64n) - 1n;

test('kind 12: the whole credit, once the permission is closed and nothing is unsettled', () => {
  assert.deepEqual(refundVerdict({ credit: 161_000n, closed: true, sent: false }), { refund: 161_000n });
  assert.deepEqual(refundVerdict({ credit: 161_000n, closed: false, sent: false }), { no: 'open' });
  assert.deepEqual(refundVerdict({ credit: 161_000n, closed: true, sent: true }), { no: 'sent' });
  assert.deepEqual(refundVerdict({ credit: 0n, closed: true, sent: false }), { no: 'nothing' });
  assert.equal(refundAnswerText({ refund: 161_000n }), 'refund 161000');
  assert.equal(refundAnswerText({ no: 'sent' }), 'no sent');
  assert.deepEqual(refundFields({ credit: 5n, closed: true, sent: false }), [5n, 1n, 0n]);
  assert.deepEqual(refundVerdict({ credit: -5n, closed: true, sent: false }), { no: 'too_big' });
  assert.deepEqual(refundVerdict({ credit: TOP + 1n, closed: true, sent: false }), { no: 'too_big' });
  assert.equal(refundAnswerText({ no: 'too_big' }), 'no too_big');
});

const ask = (input: string): string => {
  const r = spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.error ?? r.signal ?? r.stderr));
  return r.stdout;
};

test('charter-core answers 200,000 random questions of kind 12 as refundVerdict does', { skip: coreRunsHere() }, () => {
  const below = seeded(31);
  const qs = Array.from({ length: 200_000 }, () => ({
    credit: [0n, 1n, TOP, TOP - 1n][below(16)] ?? (below(2) ? BigInt(below(2_000_000)) : (BigInt(below(1 << 30)) << 34n) | BigInt(below(1 << 30))),
    closed: below(4) > 0, sent: below(4) === 0,
  }));
  const got = ask(qs.map((q, i) => `12 ${i} ${refundFields(q).join(' ')}\n`).join('')).split('\n');
  const seen = new Set<string>();
  qs.forEach((q, i) => {
    const want = refundAnswerText(refundVerdict(q));
    seen.add(want.replace(/ \d+$/, ''));
    assert.equal(got[i], `12 ${i} ${want}`, refundFields(q).join(' '));
  });
  assert.equal(got.length, qs.length + 1);
  assert.deepEqual([...seen].sort(), ['no nothing', 'no open', 'no sent', 'refund']);
});

test('charter-core refunds for closed 1 and sent 0 alone, and never answers a kind 12 line it cannot read but as unreadable', { skip: coreRunsHere() }, () => {
  assert.equal(ask('12 1 5 2 0\n12 2 5 1 2\n12 3 5 1 0\n'), '12 1 no open\n12 2 no sent\n12 3 refund 5\n');
  const good = '12 7 161000 1 0';
  const bad = [good + ' ', good + ' 1', '12 7 161000 1', good.replace('161000', '0161000'), good.replace('161000', '18446744073709551616'), good.replace('161000', '-1')];
  assert.equal(ask(bad.map((l) => l + '\n').join('')), '1 0 no unreadable\n'.repeat(bad.length));
});
