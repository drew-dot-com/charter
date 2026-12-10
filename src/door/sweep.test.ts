import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startSweep, sweepOnce } from './sweep.js';

const TO = '0x00000000000000000000000000000000000000aa' as const;
const HASH = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;

function deps(balance: bigint, transfer?: (to: `0x${string}`, amount: bigint) => Promise<`0x${string}`>) {
  const sent: Array<[string, bigint]> = [];
  const logs: string[] = [];
  const alerts: string[] = [];
  return {
    sent, logs, alerts,
    d: {
      balance: async () => balance,
      transfer: transfer ?? (async (to: `0x${string}`, amount: bigint) => { sent.push([to, amount]); return HASH; }),
      keep: 15_000_000n,
      to: TO,
      log: (s: string) => logs.push(s),
      alert: async (s: string) => { alerts.push(s); },
    },
  };
}

test('sends balance minus keep', async () => {
  const t = deps(40_000_000n);
  assert.equal(await sweepOnce(t.d), HASH);
  assert.deepEqual(t.sent, [[TO, 25_000_000n]]);
  assert.ok(t.logs.some((l) => l.includes(HASH) && l.includes('25000000')));
});

test('sends nothing at or under keep', async () => {
  for (const bal of [15_000_000n, 3n]) {
    const t = deps(bal);
    assert.equal(await sweepOnce(t.d), null);
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.alerts, []);
  }
});

test('a failed transfer alerts and returns null', async () => {
  const t = deps(40_000_000n, async () => { throw new Error('out of gas'); });
  assert.equal(await sweepOnce(t.d), null);
  assert.equal(t.alerts.length, 1);
  assert.match(t.alerts[0]!, /out of gas/);
});

test('a failed balance read alerts and returns null', async () => {
  const t = deps(0n);
  t.d.balance = async () => { throw new Error('rpc down'); };
  assert.equal(await sweepOnce(t.d), null);
  assert.equal(t.alerts.length, 1);
});

test('an alert never carries a URL from the error', async () => {
  const t = deps(40_000_000n, async () => {
    const e = new Error('HTTP request failed.\n\nURL: https://example.invalid/v2/SECRETKEY\nDetails: boom');
    (e as { shortMessage?: string }).shortMessage = 'HTTP request failed. URL: https://example.invalid/v2/SECRETKEY';
    throw e;
  });
  await sweepOnce(t.d);
  assert.equal(t.alerts.length, 1);
  assert.ok(!t.alerts[0]!.includes('SECRETKEY'));
  const t2 = deps(40_000_000n, async () => { throw new Error('bad\nURL: https://example.invalid/v2/SECRETKEY'); });
  await sweepOnce(t2.d);
  assert.ok(!t2.alerts[0]!.includes('SECRETKEY'));
});

test('reserve is added to keep', async () => {
  const t = deps(20_000_000n);
  t.d.keep = 15_000_000n;
  assert.equal(await sweepOnce({ ...t.d, reserve: () => 3_000_000n }), HASH);
  assert.deepEqual(t.sent, [[TO, 2_000_000n]]);
  const t2 = deps(20_000_000n);
  assert.equal(await sweepOnce({ ...t2.d, reserve: () => 6_000_000n }), null);
  assert.deepEqual(t2.sent, []);
  assert.deepEqual(t2.alerts, []);
});

test('before runs before the balance is read', async () => {
  const order: string[] = [];
  const t = deps(40_000_000n);
  const balance = t.d.balance;
  const d = {
    ...t.d,
    balance: async () => { order.push('balance'); return balance(); },
    before: async () => { order.push('before'); },
  };
  assert.equal(await sweepOnce(d), HASH);
  assert.deepEqual(order, ['before', 'balance']);
});

test('a throwing before alerts and the sweep still sends', async () => {
  const t = deps(40_000_000n);
  const d = { ...t.d, before: async () => { throw new Error('payout rpc down'); } };
  assert.equal(await sweepOnce(d), HASH);
  assert.deepEqual(t.sent, [[TO, 25_000_000n]]);
  assert.equal(t.alerts.length, 1);
  assert.match(t.alerts[0]!, /^referral /);
  assert.match(t.alerts[0]!, /payout rpc down/);
});

test('a sweep still in flight is not started again by the timer', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let balances = 0;
  const sent: Array<[string, bigint]> = [];
  const t = deps(40_000_000n, async (to, amount) => {
    sent.push([to, amount]);
    await gate;
    return HASH;
  });
  const balance = t.d.balance;
  t.d.balance = async () => {
    balances++;
    return balance();
  };
  const stop = startSweep(t.d, 5);
  try {
    // Many timer rounds pass while the first transfer has no answer: it is the only sweep.
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(balances, 1);
    assert.deepEqual(sent, [[TO, 25_000_000n]]);
    release();
    // Once it settles, the next round sweeps again.
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(balances > 1, 'a later round runs after the first settles');
  } finally {
    release();
    stop();
  }
});
