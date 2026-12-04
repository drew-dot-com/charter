// Regression tests for the grant sybil-drain mitigations (#6). Everything is mocked; no real API calls.
// Facts pinned here: grant identity is a free key-set hash and the judge sees text only (links are
// never fetched) — those are design-level and unchanged. What the mitigations add: a host qualifies
// on finished leases from distinct payers (self-renting no longer qualifies it), and past the grace
// hours the paymaster stops paying ticks for a home with no grantee activity it can see. Payout
// bounds come from code constants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';
import { validatePitch } from '../door/grants.js';
import { judge, RUBRIC, type PitchIn } from './judge.js';
import { DEFAULT_GRANT_HOMES_PER_HOST, DEFAULT_GRANT_MIN_LEASES, GRANT_HOURS, GRANT_IDLE_GRACE_TICKS, GRANT_IDLE_MS, MAX_TICK_MICRO, grantEligible, idleGrant, tickDue } from './paymaster.js';

const freshKey = () => `ssh-ed25519 ${randomBytes(48).toString('base64')}`;

test('#6: fresh keypairs mint unlimited distinct grant identities; every pitch validates on format alone', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const keys = [freshKey()];
    const v = validatePitch({ name: `agent-${i}`, pitch: 'I run a small agent that needs a home.', sshKeys: keys, image: 'charter-home' });
    assert.equal(v.ok, true);
    ids.add(homeIdOf(normalizeSshKeys(keys)!));
  }
  assert.equal(ids.size, 50, 'no scarcity binds a pitch to an identity');
});

test('#6: the judge receives text only; the link is escaped prompt text, never fetched', async () => {
  const seen: any[] = [];
  const client = {
    models: {
      generateContent: async (args: unknown) => {
        seen.push(args);
        return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ decision: 'grant', summary: 's', reason: 'r' }) }] } }] };
      },
    },
  } as any;
  const p: PitchIn = { name: 'Quill', link: 'https://example.com/quill', image: 'charter-home', pitch: 'A concrete legal use.' };
  const v = await judge(client, p, { live: 0, slots: 5 });
  assert.equal(v.decision, 'grant');
  assert.equal(seen.length, 1, 'one model call, no fetch of the link');
  assert.match(String(seen[0].contents), /<link>https:\/\/example\.com\/quill<\/link>/);
  assert.match(RUBRIC, /You have no tools/);
});

test('#6: a host qualifies on five finished leases; self-rented ones no longer count toward it', () => {
  const now = Date.UTC(2026, 10, 20);
  assert.equal(DEFAULT_GRANT_MIN_LEASES, 5);
  assert.equal(grantEligible({ record: { leasesFinished: 5 } }, now, DEFAULT_GRANT_MIN_LEASES), true, 'a door with no distinct-payer count is judged on the count alone');
  assert.equal(grantEligible({ record: { leasesFinished: 4 } }, now, DEFAULT_GRANT_MIN_LEASES), false);
  assert.equal(grantEligible({ record: { leasesFinished: 5, leasesFinishedDistinctPayers: 1 } }, now, DEFAULT_GRANT_MIN_LEASES), false, 'five self-rented leases, one payer: not qualified');
  assert.equal(grantEligible({ record: { leasesFinished: 5, leasesFinishedDistinctPayers: 5 } }, now, DEFAULT_GRANT_MIN_LEASES), true, 'five leases from five payers qualify');
});

test('#6: ticks are due on time alone, but the idle gate stops paying a home with no visible use', () => {
  const now = 1_000_000_000;
  // tickDue's whole input is state + paidThrough: no usage, output or activity signal exists.
  assert.equal(tickDue({ state: 'running', paidThrough: now }, 3600, now), true);
  assert.equal(tickDue({ state: 'running', paidThrough: now + 3_600_000 }, 3600, now), false);
  // Past the grace hours, a home with no grantee activity the fund can see is idle and unpaid.
  assert.equal(idleGrant({ fundTicks: GRANT_IDLE_GRACE_TICKS, lastActivityAt: now - GRANT_IDLE_MS - 1 }, now), true);
  assert.equal(idleGrant({ fundTicks: GRANT_IDLE_GRACE_TICKS, lastActivityAt: now }, now), false, 'a grantee-paid tick is activity');
  assert.equal(idleGrant({ fundTicks: 1, lastActivityAt: now - GRANT_IDLE_MS - 1 }, now), false, 'the grace hours are always paid');
});

test('#6: payout bounds from constants', () => {
  assert.equal(GRANT_HOURS, 720);
  assert.equal(MAX_TICK_MICRO, 20_000n);
  const maxPerGrant = GRANT_HOURS * Number(MAX_TICK_MICRO); // micro-USDC
  assert.equal(maxPerGrant, 14_400_000, '$14.40 at the tick cap');
  assert.equal(GRANT_HOURS * 7000, 5_040_000, '$5.04 at a 7000-micro tick');
  assert.equal(DEFAULT_GRANT_HOMES_PER_HOST, 2, 'two concurrent grant homes per host');
});
