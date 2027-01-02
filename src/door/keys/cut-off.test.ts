import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Answers } from './answers.js';
import { noteCutOff } from './cut-off.js';

// That the next tick at such a host is then paid is tested with a real host, in src/rattle-door/hours-turn.test.ts.
test('a voucher that is marked as sent at the start is noted as unanswered: no total goes down, and one bad file is no other host\'s', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-cut-off-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const [bad, marked, fresh, still] = ['0', '1', '2', '3'].map((n) => n.repeat(64)) as [string, string, string, string];
  const write = (host: string, name: string, v: unknown): void => {
    mkdirSync(join(dir, host), { recursive: true });
    writeFileSync(join(dir, host, name), typeof v === 'string' ? v : JSON.stringify(v));
  };
  const read = (host: string): unknown => (existsSync(join(dir, host, 'unanswered.json')) ? JSON.parse(readFileSync(join(dir, host, 'unanswered.json'), 'utf8')) : undefined);
  write(bad, 'booked.json', '{"channels"');
  write(marked, 'booked.json', { channels: {}, ticks: {}, sent: { '0xa': '200', '0xb': '90' } });
  write(marked, 'unanswered.json', { '0xa': '100', '0xb': '95', '0xc': '7' });
  write(fresh, 'booked.json', { channels: {}, ticks: {}, sent: { '0xa': '10000' } });
  write(still, 'booked.json', { channels: { '0xa': '10000' }, ticks: {}, sent: {} });
  for (let i = 0; i < 2; i++) {
    noteCutOff(dir);
    assert.deepEqual([bad, marked, fresh, still].map(read), [undefined, { '0xa': '200', '0xb': '95', '0xc': '7' }, { '0xa': '10000' }, undefined]);
  }
  noteCutOff(join(dir, 'none'));
});

test('the tick of such a voucher is told, and that of one that was charged and not booked: with what it cost, the same each time, and no other', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-cut-off-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const errors = t.mock.method(console, 'error', () => {});
  const hosts = ['1', '2', '3', '4', '5', '6'].map((n) => n.repeat(64)) as [string, string, string, string, string, string];
  const [sent, charged, had, refused, unknown, bad] = hosts;
  const write = (host: string, name: string, v: unknown): void => {
    mkdirSync(join(dir, host, 'client'), { recursive: true });
    writeFileSync(join(dir, host, name), typeof v === 'string' ? v : JSON.stringify(v));
  };
  // Lease a had 0 to 100, and lease b has 100 to 200.
  const ticks = { '0xa': { charged: '100', leases: { a: { index: 4, ranges: [['0', '100']] }, b: { index: 7, ranges: [['100', '200']] } } } };
  const booked = { channels: { '0xa': '100' }, ticks: { a: { index: 4, amount: '100' } } };
  for (const host of [sent, charged, had, refused, bad]) write(host, 'ticks.json', ticks);
  write(sent, 'booked.json', { ...booked, sent: { '0xa': '200' } });
  write(charged, 'booked.json', { ...booked, sent: {} });
  write(charged, 'client/0xa.json', { chargedCumulativeAmount: '200' });
  // The host was sent a voucher that it did not count, and the one before it was charged.
  write(refused, 'booked.json', { ...booked, sent: {} });
  write(refused, 'client/0xa.json', { chargedCumulativeAmount: '100' });
  write(had, 'booked.json', { channels: { '0xa': '200' }, ticks: { ...booked.ticks, b: { index: 7, amount: '200' } }, sent: {} });
  write(had, 'client/0xa.json', { chargedCumulativeAmount: '200' });
  write(unknown, 'booked.json', { channels: {}, ticks: {}, sent: { '0xb': '50' } });
  write(bad, 'booked.json', { ...booked, sent: { '0xa': '200' } });
  write(bad, 'ticks.json', '{');
  for (let i = 0; i < 2; i++) {
    const told: unknown[] = [];
    errors.mock.resetCalls();
    noteCutOff(dir, (host, tick, cost, all) => told.push([host, tick, cost, all]));
    assert.deepEqual(told, [sent, charged].map((host) => [host, { lease: 'b', index: 7 }, 100n, 100n]));
    assert.equal(errors.mock.callCount(), 2, 'of one the tick is not known, and of the other the file does not read');
    assert.ok(existsSync(join(dir, unknown, 'unanswered.json')) && existsSync(join(dir, bad, 'unanswered.json')));
  }
});

test('an answer that is kept is never replaced by that of a tick that was cut off, nor is there one for a tick that the ledger has', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-cut-off-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = '1'.repeat(64);
  const made = (): Answers => new Answers(dir, (lease) => (lease === 'past' ? { nextIndex: 3, stopped: false } : { nextIndex: 2, stopped: false }), Date.now);
  const one = made();
  one.keep(host, 'kept', 2, { cost: '5', refused: 'host_error', status: 500 } as never, () => {});
  for (const lease of ['kept', 'past', 'cut']) one.keepCutOff(host, { lease, index: 2 }, 100n, 100n);
  const again = made();
  for (const it of [one, again]) {
    assert.equal(it.get(host, 'kept', 2)!.cost, '5');
    assert.equal(it.get(host, 'past', 2), undefined);
    assert.deepEqual(it.get(host, 'cut', 2), { cost: '100', refused: 'cut_off' });
  }
  assert.deepEqual(again.booked().map(({ tick, all }) => [tick.lease, all]), [['kept', 0n], ['cut', 100n]]);
});

test('a tick that cannot be kept now keeps no other one of its host from being told', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-cut-off-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const errors = t.mock.method(console, 'error', () => {});
  const host = '1'.repeat(64);
  mkdirSync(join(dir, host));
  const of = (lease: string) => ({ charged: '0', leases: { [lease]: { index: 0, ranges: [['0', '100']] } } });
  writeFileSync(join(dir, host, 'ticks.json'), JSON.stringify({ '0xa': of('a'), '0xb': of('b') }));
  writeFileSync(join(dir, host, 'booked.json'), JSON.stringify({ channels: {}, ticks: {}, sent: { '0xa': '100', '0xb': '100' } }));
  const told: string[] = [];
  noteCutOff(dir, (_host, tick) => {
    told.push(tick.lease);
    throw new Error('no room');
  });
  assert.deepEqual(told.sort(), ['a', 'b']);
  assert.equal(errors.mock.callCount(), 2);
  assert.ok(existsSync(join(dir, host, 'unanswered.json')));
});
