import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveFacts } from './proactive.js';

test('a fit run whose home never came up is not counted as sold', () => {
  const now = Date.UTC(2026, 11, 19);
  const job = (status: string) => ({ createdAt: now - 1000, payer: '0x00000000000000000000000000000000000000aa', status });
  const fit = JSON.stringify({ jobs: [job('no_home'), job('done'), job('running')] });
  const sales = liveFacts(undefined, fit, [], now).find((f) => f.id === 'live:sales');
  assert.match(sales?.text ?? '', /sold 2 fit runs/);
});
