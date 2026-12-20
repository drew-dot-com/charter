import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignSink, type CampaignRow } from './campaign.js';
import type { RequestEntry } from './reqlog.js';

const e = (o: Partial<RequestEntry>): RequestEntry => ({ t: '2026-12-16T10:00:00.000Z', m: 'GET', p: '/', s: 200, ms: 1, v: 'v1', paid: false, ...o });
function rig() {
  const rows: CampaignRow[] = [];
  const passed: RequestEntry[] = [];
  return { rows, passed, sink: campaignSink((x) => void passed.push(x), (r) => void rows.push(r)) };
}

test('a visit, then a paid rent and a grant by the same visitor that day', () => {
  const { rows, passed, sink } = rig();
  sink(e({ p: '/moltbook', s: 302 }));
  sink(e({ p: '/moltbook', s: 302 }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 402 }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true }));
  sink(e({ m: 'POST', p: '/v1/grants', s: 201 }));
  assert.deepEqual(rows.map((r) => r.what), ['visit', 'rent', 'grant']);
  assert.deepEqual(Object.keys(rows[1]!).sort(), ['t', 'what']);
  assert.equal(passed.length, 5);
});

test('another visitor, and the same code on another day, are not matched', () => {
  const { rows, sink } = rig();
  sink(e({ p: '/moltbook' }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true, v: 'v2' }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true, t: '2026-12-17T10:00:00.000Z' }));
  assert.deepEqual(rows.map((r) => r.what), ['visit']);
});

test('a late entry from yesterday does not wipe today, lose its rent, or recount its visit', () => {
  const { rows, sink } = rig();
  sink(e({ p: '/moltbook', s: 302, t: '2026-12-16T23:59:00.000Z' }));
  sink(e({ p: '/moltbook', s: 302, t: '2026-12-17T00:01:00.000Z', v: 'v2' }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true, t: '2026-12-16T23:59:30.000Z' }));
  sink(e({ p: '/moltbook', s: 302, t: '2026-12-16T23:59:40.000Z' }));
  sink(e({ m: 'POST', p: '/v1/grants', s: 201, t: '2026-12-17T00:02:00.000Z', v: 'v2' }));
  assert.deepEqual(rows.map((r) => `${r.what}:${r.t.slice(0, 10)}`), ['visit:2026-12-16', 'visit:2026-12-17', 'rent:2026-12-16', 'grant:2026-12-17']);
});
