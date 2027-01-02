import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFER } from '../tenant/test-host.js';
import { DoorLedger, LEDGER_FILE, snapshotOffer, TICK_TXS_FILE } from './ledger.js';

const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(64)) as [string, string, string];

function folder(t: TestContext): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'charter-lines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, LEDGER_FILE) };
}

test('a payment key added after a torn last line is kept', (t) => {
  const { file } = folder(t);
  writeFileSync(`${file}.payments`, `${A}\n${C.slice(0, 20)}`);
  const first = new DoorLedger(file);
  assert.equal(readFileSync(`${file}.payments`, 'utf8'), `${A}\n${C.slice(0, 20)}`, 'a start writes nothing');
  first.addPayment(B);
  const again = new DoorLedger(file);
  assert.deepEqual([A, B, C].map((k) => again.hasPayment(k)), [true, true, false]);
});

test('a whole last key without its line end is kept, and so is the next one', (t) => {
  const { file } = folder(t);
  writeFileSync(`${file}.payments`, `${A}\n${B}`);
  new DoorLedger(file).addPayment(C);
  const again = new DoorLedger(file);
  assert.deepEqual([A, B, C].map((k) => again.hasPayment(k)), [true, true, true]);
});

test('a line torn while the door runs does not take the next key with it', (t) => {
  const { file } = folder(t);
  const ledger = new DoorLedger(file);
  ledger.addPayment(A);
  appendFileSync(`${file}.payments`, C.slice(0, 20));
  ledger.addPayment(B);
  assert.equal(new DoorLedger(file).hasPayment(B), true);
});

test('whole lines are added to as before', (t) => {
  const { file } = folder(t);
  const ledger = new DoorLedger(file);
  ledger.addPayment(A);
  ledger.addPayment(B);
  assert.equal(readFileSync(`${file}.payments`, 'utf8'), `${A}\n${B}\n`);
});

test('an unblock after a torn last line counts', (t) => {
  const { file } = folder(t);
  const [who, other] = ['0x' + 'ab'.repeat(20), '0x' + 'cd'.repeat(20)];
  const ledger = new DoorLedger(file);
  ledger.open({ leaseId: 'L1', offerId: 'h:o', createdAt: 1, offer: snapshotOffer(OFFER) });
  ledger.loss('L1', 5n, 'settle_failed', 1000, who);
  writeFileSync(`${file}.unblocks`, `${other} 9`);
  new DoorLedger(file).unblock(who, 2000);
  assert.equal(ledger.payerHasLoss(who, 3000), false);
});

test('a receipt after a torn last line counts', (t) => {
  const { dir, file } = folder(t);
  const ledger = new DoorLedger(file);
  ledger.open({ leaseId: 'L1', offerId: 'h:o', createdAt: 1, offer: snapshotOffer(OFFER) });
  writeFileSync(join(dir, TICK_TXS_FILE), '{"leaseId":"L0","ti');
  ledger.tickTx('L1', '0x1', 5);
  assert.equal(ledger.ticksSettledIn('L1', 0, 10), 1);
});
