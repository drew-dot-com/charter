import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFER } from '../tenant/test-host.js';
import { DoorLedger, LEDGER_FILE, snapshotOffer } from './ledger.js';

const DAY = 86_400_000;
/** Just after midnight UTC, and just before it. */
const TODAY = Date.UTC(2026, 11, 28, 0, 0, 5);
const BEFORE = TODAY - 10_000;
const HOST = OFFER.hostId;
const LEASE = 'a'.repeat(32);
const LATER = 'b'.repeat(32);

function books(t: TestContext): { file: string; ledger: DoorLedger } {
  const dir = mkdtempSync(join(tmpdir(), 'charter-days-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, LEDGER_FILE);
  const ledger = new DoorLedger(file);
  for (const leaseId of [LEASE, LATER]) ledger.open({ leaseId, offerId: `${HOST}:x`, createdAt: 1, offer: snapshotOffer(OFFER) });
  return { file, ledger };
}

test('unpaid spend of the day before is added to the sums of the day that has begun', (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { file, ledger } = books(t);
  ledger.addUnpaid(700n, TODAY);
  ledger.addUnpaid(50n, BEFORE);
  for (const l of [ledger, new DoorLedger(file)]) {
    assert.equal(l.unpaidToday(TODAY), 750n);
    assert.equal(l.unpaidToday(BEFORE), 750n, 'the same sums, asked with a time of the day before');
  }
  assert.deepEqual(JSON.parse(readFileSync(`${file}.unpaid`, 'utf8')), { day: '2026-12-28', micro: '750' });
});

test("a host's loss of the day before is added to the sums of the day that has begun", (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { file, ledger } = books(t);
  ledger.loss(LEASE, 700n, 'host_refused', TODAY);
  ledger.loss(LEASE, 50n, 'host_refused', BEFORE);
  for (const l of [ledger, new DoorLedger(file)]) {
    assert.equal(l.hostLossToday(HOST, TODAY), 750n);
    assert.equal(l.hostLossToday(HOST, BEFORE), 750n);
  }
});

test('a deposit timeout of the day before is added to the counts of the day that has begun', (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { file, ledger } = books(t);
  assert.equal(ledger.countDepositTimeout(HOST, TODAY), 1);
  ledger.loss(LEASE, 700n, 'deposit_timeout', TODAY);
  assert.equal(ledger.countDepositTimeout(HOST, BEFORE), 2);
  ledger.loss(LATER, 50n, 'deposit_timeout', BEFORE);
  for (const l of [ledger, new DoorLedger(file)]) {
    for (const at of [TODAY, BEFORE]) {
      assert.equal(l.depositTimeoutsToday(HOST, at), 2);
      assert.equal(l.depositTimeoutSpendToday(at), 750n);
    }
  }
});

test('a later day starts new sums', (t) => {
  const { ledger } = books(t);
  ledger.addUnpaid(700n, BEFORE);
  ledger.loss(LEASE, 700n, 'host_refused', BEFORE);
  ledger.countDepositTimeout(HOST, BEFORE);
  assert.equal(ledger.unpaidToday(TODAY), 0n);
  ledger.addUnpaid(1n, TODAY);
  ledger.loss(LEASE, 2n, 'host_refused', TODAY);
  assert.equal(ledger.unpaidToday(TODAY), 1n);
  assert.equal(ledger.hostLossToday(HOST, TODAY), 2n);
  assert.equal(ledger.countDepositTimeout(HOST, TODAY), 1);
});

test('a lapsed deposit is credited to the sums its loss was added to', (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { ledger } = books(t);
  ledger.addUnpaid(700n, TODAY);
  ledger.countDepositTimeout('0x' + '9'.repeat(40), TODAY);
  ledger.loss(LEASE, 50n, 'deposit_timeout', BEFORE);
  assert.equal(ledger.unpaidToday(TODAY), 750n);
  ledger.depositLapsed(HOST, TODAY);
  assert.equal(ledger.unpaidToday(TODAY), 700n);
  assert.equal(ledger.depositTimeoutSpendToday(TODAY), 0n);
  assert.equal(ledger.get(LEASE)!.lossReversedAt, TODAY);
});

test('a lapsed deposit takes nothing out of sums that began after its loss', (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const away of [DAY, 5 * DAY]) {
    const { ledger } = books(t);
    ledger.loss(LEASE, 50n, 'deposit_timeout', TODAY);
    ledger.addUnpaid(700n, TODAY + away);
    ledger.countDepositTimeout(HOST, TODAY + away);
    // With five days the clock was wrong, and is set back.
    const at = away === DAY ? TODAY + DAY : TODAY;
    ledger.addUnpaid(80n, at);
    const before = ledger.unpaidToday(at);
    ledger.depositLapsed(HOST, at);
    assert.equal(ledger.unpaidToday(at), before);
  }
});

test('sums of a day further ahead than tomorrow begin anew with the next amount, and the log says so', (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const { ledger } = books(t);
  const ahead = TODAY + 5 * DAY;
  ledger.addUnpaid(700n, ahead);
  ledger.loss(LEASE, 700n, 'host_refused', ahead);
  ledger.countDepositTimeout(HOST, ahead);
  assert.equal(log.mock.callCount(), 0);
  ledger.addUnpaid(1n, TODAY);
  ledger.loss(LEASE, 2n, 'host_refused', TODAY);
  assert.equal(ledger.countDepositTimeout(HOST, TODAY), 1);
  assert.equal(ledger.unpaidToday(TODAY), 1n);
  assert.equal(ledger.hostLossToday(HOST, TODAY), 2n);
  const said = log.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(said.length, 3);
  for (const [i, name] of ['unpaid', 'hostloss', 'deposittimeouts'].entries()) assert.match(said[i]!, new RegExp(`${name}.*2027-01-02`));
});

test('an amount claimed today counts, also when the sums on record are of a day ahead', (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const [away, sum] of [[DAY, 750n], [5 * DAY, 50n]] as const) {
    const { ledger } = books(t);
    ledger.loss(LEASE, 700n, 'host_refused', TODAY + away);
    ledger.hostClaimed(HOST, 50n, TODAY, 1, TODAY);
    assert.equal(ledger.hostLossToday(HOST, TODAY), sum);
  }
});

test('an amount claimed on a day that is over is noted and not counted', (t) => {
  const { file, ledger } = books(t);
  ledger.hostClaimed(HOST, 50n, BEFORE, 1, TODAY);
  assert.equal(ledger.hostLossToday(HOST, TODAY), 0n);
  ledger.loss(LEASE, 700n, 'host_refused', TODAY);
  ledger.hostClaimed(HOST, 50n, BEFORE, 2, TODAY);
  const again = new DoorLedger(file);
  again.hostClaimed(HOST, 50n, TODAY, 2, TODAY);
  assert.equal(again.hostLossToday(HOST, TODAY), 700n, 'event 2 was taken');
});

test('sums of the day after today are used with one line in the log for that day', (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const { file, ledger } = books(t);
  ledger.addUnpaid(700n, TODAY);
  ledger.loss(LEASE, 700n, 'host_refused', TODAY);
  ledger.unpaidToday(TODAY);
  assert.equal(log.mock.callCount(), 0);
  ledger.addUnpaid(1n, BEFORE);
  ledger.addUnpaid(1n, BEFORE);
  ledger.unpaidToday(BEFORE);
  ledger.hostLossToday(HOST, BEFORE);
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]!.arguments[0]), /2026-12-28.*ahead of this clock/);
  assert.equal(new DoorLedger(file).unpaidToday(BEFORE), 702n);
  assert.equal(log.mock.callCount(), 2, 'a door that starts again says it again');
  ledger.addUnpaid(1n, TODAY + DAY);
  ledger.unpaidToday(TODAY);
  assert.equal(log.mock.callCount(), 3, 'another day');
});
