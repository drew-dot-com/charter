import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFER } from '../tenant/test-host.js';
import { DoorLedger, LEDGER_FILE, snapshotOffer } from './ledger.js';

/** Captures console.error for the duration of fn. */
function captureError(fn: () => void): string[] {
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.join(' '));
  };
  try {
    fn();
  } finally {
    console.error = origError;
  }
  return logged;
}

const row = (over: Record<string, unknown> = {}) => ({
  leaseId: 'l1',
  offerId: 'x:y',
  ticksPaidByRenter: 0,
  ticksPaidToHost: 0,
  losses: '0',
  stopped: false,
  createdAt: 1,
  nextIndex: 0,
  hostReads: 0,
  offer: snapshotOffer(OFFER),
  ...over,
});

test('a corrupt ledger file logs loudly and starts with an empty ledger instead of killing boot (#328)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, LEDGER_FILE);
  writeFileSync(file, '{"leaseId": "l1", "losses": "0"');
  const logged = captureError(() => {
    const l = new DoorLedger(file);
    assert.equal(l.all().length, 0);
    // The ledger stays usable after a corrupt load: a new lease saves valid JSON again.
    l.open({ leaseId: 'a'.repeat(32), offerId: 'x:y', createdAt: 1, offer: snapshotOffer(OFFER) });
  });
  assert.equal(logged.length, 1);
  assert.match(logged[0] as string, /door-ledger\.json/);
  assert.match(logged[0] as string, /empty ledger/);
  assert.equal(new DoorLedger(file).all().length, 1, 'a reload reads the rewritten file');
});

test('a corrupt ledger file is moved aside, not overwritten, so the operator can reconcile it (#328)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, LEDGER_FILE);
  writeFileSync(file, '{"leaseId": "l1", "losses": "0"');
  captureError(() => {
    assert.equal(new DoorLedger(file).all().length, 0);
  });
  const names = readdirSync(dir);
  assert.equal(names.filter((n) => n.startsWith(`${LEDGER_FILE}.corrupt-`)).length, 1, 'one quarantined copy');
  assert.equal(names.includes(LEDGER_FILE), false, 'the corrupt file itself is gone before the next write');
});

test('a wrong-shaped ledger file or a row with a bad losses value is treated as corrupt (#328)', () => {
  for (const [name, content] of [
    ['object, not an array', '{}'],
    ['bad losses value', JSON.stringify([row({ losses: 'lots' })])],
    ['missing losses', JSON.stringify([row({ losses: undefined })])],
    ['missing leaseId', JSON.stringify([row({ leaseId: undefined })])],
    ['negative ticksPaidToHost', JSON.stringify([row({ ticksPaidToHost: -1 })])],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const file = join(dir, LEDGER_FILE);
    writeFileSync(file, content);
    const logged = captureError(() => {
      assert.equal(new DoorLedger(file).all().length, 0, name);
    });
    assert.equal(logged.length, 1, name);
    assert.match(logged[0] as string, /empty ledger/, name);
  }
});

test('a half-loaded ledger is cleared, not kept (#328)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, LEDGER_FILE);
  writeFileSync(file, JSON.stringify([row(), row({ leaseId: 'l2', losses: 'lots' })]));
  const logged = captureError(() => {
    const l = new DoorLedger(file);
    assert.equal(l.get('l1'), undefined, 'the good row before the bad one is not kept');
  });
  assert.equal(logged.length, 1);
});

test('a corrupt sidecar logs loudly and starts that count empty, while the leases still load (#328)', () => {
  for (const [sidecar, content] of [
    ['door-ledger.json.unpaid', '{"day": "2026-12-08", "micro": '],
    ['door-ledger.json.hostloss', 'not json'],
    ['door-ledger.json.deposittimeouts', '{"day": '],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const file = join(dir, LEDGER_FILE);
    writeFileSync(file, JSON.stringify([row()]));
    writeFileSync(join(dir, sidecar), content);
    const logged = captureError(() => {
      const l = new DoorLedger(file);
      assert.equal(l.all().length, 1, `${sidecar}: the leases still load`);
      assert.equal(l.unpaidToday(1_765_000_000_000), 0n, `${sidecar}: no unpaid spend`);
    });
    assert.equal(logged.length, 1, sidecar);
    assert.match(logged[0] as string, new RegExp(sidecar.replace('.', '\\.')), sidecar);
  }
});

test('a valid ledger still loads, losses and payer blocks included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, LEDGER_FILE);
  const l = new DoorLedger(file);
  l.open({ leaseId: 'a'.repeat(32), offerId: 'x:y', createdAt: 1, offer: snapshotOffer(OFFER) });
  l.loss('a'.repeat(32), 5000n, 'settle_failed', 1_000, '0x' + 'ab'.repeat(20));
  const again = new DoorLedger(file);
  assert.equal(again.all().length, 1);
  assert.equal(again.get('a'.repeat(32))?.losses, 5000n);
  assert.equal(again.payerHasLoss('0x' + 'ab'.repeat(20), 2_000), true);
});
