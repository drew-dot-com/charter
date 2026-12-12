import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DoorLedger } from './ledger.ts';

test('a torn last line in the payments file is ended on load so the next payment is not glued onto it', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'ledger.jsonl');
  writeFileSync(`${file}.payments`, 'abc123');
  const hash = 'a'.repeat(64);
  const ledger = new DoorLedger(file);
  ledger.addPayment(hash);
  assert.equal(ledger.hasPayment(hash), true);
  assert.equal(new DoorLedger(file).hasPayment(hash), true);
});
