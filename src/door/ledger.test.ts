import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DoorLedger, LEDGER_FILE } from './ledger.js';

const AT = Date.UTC(2026, 11, 15, 12);
const DAY = '2026-12-15';

function ledgerWith(suffix: string, contents: string): DoorLedger {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-budget-'));
  const file = join(dir, LEDGER_FILE);
  writeFileSync(`${file}.${suffix}`, contents);
  return new DoorLedger(file);
}

test('the daily budget files load as their writers write them', () => {
  assert.equal(ledgerWith('unpaid', JSON.stringify({ day: DAY, micro: '5000' })).unpaidToday(AT), 5000n);
  assert.equal(ledgerWith('hostloss', JSON.stringify({ day: DAY, hosts: { h1: '7000' } })).hostLossToday('h1', AT), 7000n);
  const timeouts = ledgerWith('deposittimeouts', JSON.stringify({ day: DAY, hosts: { h1: 2 }, micro: '9000' }));
  assert.equal(timeouts.depositTimeoutsToday('h1', AT), 2);
  assert.equal(timeouts.depositTimeoutSpendToday(AT), 9000n);
});

test('a daily budget file that is not the shape its writer writes throws, instead of resetting the day to zero', () => {
  const bad: Array<[string, string]> = [
    // micro as a number, not the decimal string writeUnpaid writes: read as no spend at all before.
    ['unpaid', JSON.stringify({ day: DAY, micro: 5000 })],
    ['unpaid', JSON.stringify({ day: '2026-02-30', micro: '5000' })],
    ['unpaid', JSON.stringify({ day: DAY })],
    ['unpaid', '[]'],
    ['unpaid', 'not json'],
    // One host's loss as a number was dropped, the rest kept: that host's budget restarted at zero.
    ['hostloss', JSON.stringify({ day: DAY, hosts: { h1: 7000, h2: '1' } })],
    ['hostloss', JSON.stringify({ day: DAY, hosts: [] })],
    // A fractional or zero count was dropped, and a bad micro read as zero spend.
    ['deposittimeouts', JSON.stringify({ day: DAY, hosts: { h1: 1.5 }, micro: '9000' })],
    ['deposittimeouts', JSON.stringify({ day: DAY, hosts: { h1: 0 }, micro: '9000' })],
    ['deposittimeouts', JSON.stringify({ day: DAY, hosts: { h1: 1 }, micro: '-9000' })],
  ];
  for (const [suffix, contents] of bad) {
    assert.throws(() => ledgerWith(suffix, contents), /refusing to start with that day's spend reset to zero/, `${suffix}: ${contents}`);
  }
});
