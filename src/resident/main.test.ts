import { test } from 'node:test';
import assert from 'node:assert/strict';
import { residentStatus } from './main.js';
import type { SocialState } from '../social/state.js';
import type { ResidentState } from './store.js';

const NOW = Date.UTC(2026, 11, 12, 12);

const kill = (over: Partial<SocialState> = {}): SocialState => ({ paused: false, log: [], heartbeatAt: NOW - 60_000, ...over }) as SocialState;
const res = (over: Partial<ResidentState> = {}): ResidentState => ({
  day: '2026-12-12',
  repliesToday: 0,
  authorRepliesToday: {},
  handled: [],
  dryHandled: [],
  sent: [],
  verifyFailStreak: 0,
  removedStreak: 0,
  haltAnnounced: false,
  haltPauseSeen: false,
  ownPostIds: [],
  posts: [],
  droppedTopics: [],
  dryDroppedTopics: [],
  outside: [],
  outsideSeen: [],
  dryOutsideSeen: [],
  ...over,
});

test('residentStatus names a halt and its reason', () => {
  const text = residentStatus(kill({ paused: true }), res({ haltedAt: NOW - 5000, haltReason: '3 failed challenges in a row' }), { dryRun: false, missing: [], now: NOW });
  assert.match(text, /PAUSED/);
  assert.match(text, /halted: 3 failed challenges in a row/);
  assert.match(text, /DRY_RUN off/);
  assert.doesNotMatch(residentStatus(kill(), res(), { dryRun: false, missing: [], now: NOW }), /PAUSED|halted/);
  // /resume was sent: the kill switch is live and the halt clears on the next tick.
  const resumed = residentStatus(kill(), res({ haltedAt: NOW - 5000, haltReason: 'x', haltAnnounced: true, haltPauseSeen: true }), { dryRun: false, missing: [], now: NOW });
  assert.match(resumed, /live \(halt clears on the next tick\)/);
  assert.doesNotMatch(resumed, /PAUSED/);
  assert.match(residentStatus(kill(), res(), { dryRun: false, missing: [], now: NOW }), /live/);
});

test('residentStatus shows dry run, replies today of 15 and both streaks', () => {
  const s = res({
    repliesToday: 4,
    verifyFailStreak: 2,
    removedStreak: 1,
    sent: [{ postId: 'p1', commentId: 'c1', replyId: 'r1', at: NOW - 120_000, checked: true }],
  });
  const text = residentStatus(kill(), s, { dryRun: true, missing: ['GEMINI_API_KEY'], now: NOW });
  assert.match(text, /DRY_RUN on/);
  assert.match(text, /replies today: 4 of 15/);
  assert.match(text, /failed challenges in a row: 2/);
  assert.match(text, /removed replies in a row: 1/);
  assert.match(text, /last reply: .*p1.*r1/);
  assert.match(text, /heartbeat: 60 s ago/);
  assert.match(text, /missing settings: GEMINI_API_KEY/);
  assert.match(residentStatus(kill({ heartbeatAt: undefined }), res(), { dryRun: true, missing: [], now: NOW }), /last reply: none[\s\S]*heartbeat: never[\s\S]*missing settings: none/);
});

test('residentStatus shows a halt that has not paused yet as pending, not live', () => {
  const o = { dryRun: false, missing: [], now: NOW };
  // A halt the store set itself, not yet announced.
  const unannounced = residentStatus(kill(), res({ haltedAt: NOW - 5000, haltReason: 'set aside' }), o);
  assert.match(unannounced, /halt pending \(pauses on the next tick\)/);
  assert.doesNotMatch(unannounced, /: live/);
  // Announced, but its pause was never seen set (the pause write was lost): the next tick pauses again.
  const lost = residentStatus(kill(), res({ haltedAt: NOW - 5000, haltReason: 'x', haltAnnounced: true }), o);
  assert.match(lost, /halt pending \(pauses on the next tick\)/);
});
