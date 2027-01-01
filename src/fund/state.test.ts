import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { emptyState, loadState, saveState } from './state.js';

test('saveState writes the whole state at 0600, leaves no tmp file, and a later save replaces it', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fund-state-')), 'state.json');
  const id = 'a'.repeat(32);
  const s = emptyState();
  // The marker the paymaster saves before it pays for an open: it must read back exactly.
  s.grants[id] = { grantId: id, fundTicks: 0, reopened: false, opening: { offerId: 'o1', at: 1 } };
  saveState(file, s);
  assert.deepEqual(loadState(file), s);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(`${file}.tmp`), false);
  delete s.grants[id]!.opening;
  s.grants[id]!.fundTicks = 1;
  saveState(file, s);
  assert.deepEqual(loadState(file), s);
});
