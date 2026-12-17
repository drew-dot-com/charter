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

test('a visit whose row fails to write is not marked seen, so the next visit still writes it', () => {
  const rows: CampaignRow[] = [];
  let fail = true;
  const sink = campaignSink(
    () => undefined,
    (r) => {
      if (fail) {
        fail = false;
        throw new Error('ENOSPC');
      }
      rows.push(r);
    },
  );
  assert.throws(() => sink(e({ p: '/moltbook', s: 302 })), /ENOSPC/);
  sink(e({ p: '/moltbook', s: 302 }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true }));
  assert.deepEqual(rows.map((r) => r.what), ['visit', 'rent']);
});

test('another visitor, and the same code on another day, are not matched', () => {
  const { rows, sink } = rig();
  sink(e({ p: '/moltbook' }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true, v: 'v2' }));
  sink(e({ m: 'POST', p: '/v1/rent', s: 201, paid: true, t: '2026-12-17T10:00:00.000Z' }));
  assert.deepEqual(rows.map((r) => r.what), ['visit']);
});
