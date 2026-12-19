import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from './state.js';

test('a negative stored counter falls back to zero instead of widening the daily caps', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const day = new Date(now).toISOString().slice(0, 10);
  const file = join(mkdtempSync(join(tmpdir(), 'charter-state-')), 'state.json');
  writeFileSync(file, JSON.stringify({
    day,
    spendUsdToday: -5,
    geminiCallsToday: -100,
    postsToday: -3,
    repliesToday: -1,
    authorRepliesToday: { a: -2 },
    attempts: { x: -1 },
    leads: { cursors: {}, authors: [], sentToday: -4, readsToday: -6 },
  }));
  const s = new StateStore(file, () => now).get();
  assert.equal(s.spendUsdToday, 0);
  assert.equal(s.geminiCallsToday, 0);
  assert.equal(s.postsToday, 0);
  assert.equal(s.repliesToday, 0);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.deepEqual(s.attempts, {});
  assert.equal(s.leads.sentToday, 0);
  assert.equal(s.leads.readsToday, 0);
});
