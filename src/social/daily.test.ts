import { test } from 'node:test';
import assert from 'node:assert/strict';
import { yesterdayFacts } from './daily.js';
import { NO_FLOORS } from './facts.js';
import type { Sources } from './sources.js';

test('a duplicated ledger row is one lease opened yesterday, not two', () => {
  const now = Date.UTC(2026, 11, 18, 16);
  const lease = { leaseId: 'a'.repeat(32), payer: '0x' + '11'.repeat(20), ticksPaidByRenter: 1, createdAt: Date.UTC(2026, 11, 17, 12), image: 'charter-job-python' };
  const src = { leases: [lease, { ...lease }], grants: [], hosts: [], tickTxs: [], optinCodes: [] } as unknown as Sources;
  const facts = yesterdayFacts(src, new Set(), now, NO_FLOORS);
  assert.match(facts[0]!.text, /opened 1 lease\./);
  assert.match(facts[1]!.text, /1 Python job/);
});
