import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HANDLED_MAX, ResidentStore } from './store.js';

const dir = (): string => mkdtempSync(join(tmpdir(), 'resident-store-'));
const D1 = Date.UTC(2026, 11, 12, 12);

test('a missing file is a fresh state', () => {
  const s = new ResidentStore(join(dir(), 'state.json'), () => D1).get();
  assert.equal(s.day, '2026-12-12');
  assert.equal(s.repliesToday, 0);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.deepEqual(s.handled, []);
  assert.deepEqual(s.dryHandled, []);
  assert.deepEqual(s.sent, []);
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(s.removedStreak, 0);
  assert.equal(s.haltedAt, undefined);
  assert.equal(s.haltReason, undefined);
  assert.equal(s.haltAnnounced, false);
  assert.equal(s.pendingVerify, undefined);
});

test('an update survives a new store on the same file, in mode 600', () => {
  const f = join(dir(), 'nested', 'state.json');
  new ResidentStore(f, () => D1).update((s) => {
    s.handled.push('c1');
    s.repliesToday = 3;
    s.haltedAt = 5;
    s.haltReason = 'why';
    s.pendingVerify = { commentId: 'c1', at: 9 };
    s.lastSendAt = 7;
  });
  const s = new ResidentStore(f, () => D1).get();
  assert.deepEqual(s.handled, ['c1']);
  assert.equal(s.repliesToday, 3);
  assert.equal(s.haltedAt, 5);
  assert.equal(s.haltReason, 'why');
  assert.deepEqual(s.pendingVerify, { commentId: 'c1', at: 9 });
  assert.equal(s.lastSendAt, 7);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test('every update re-reads the file, so two stores do not overwrite each other', () => {
  const f = join(dir(), 'state.json');
  const a = new ResidentStore(f, () => D1);
  const b = new ResidentStore(f, () => D1);
  a.update((s) => { s.handled.push('a'); });
  b.update((s) => { s.handled.push('b'); });
  assert.deepEqual(a.get().handled, ['a', 'b']);
});

test('a new UTC day restarts the daily counters and keeps handled, streaks and halt', () => {
  const f = join(dir(), 'state.json');
  let t = Date.UTC(2026, 11, 12, 23, 59, 59);
  const st = new ResidentStore(f, () => t);
  st.update((s) => {
    s.repliesToday = 9;
    s.authorRepliesToday = { bob: 2 };
    s.handled.push('c1');
    s.dryHandled.push('c2');
    s.sent.push({ postId: 'p', commentId: 'c1', replyId: 'r1', at: 1, checked: false });
    s.verifyFailStreak = 2;
    s.removedStreak = 1;
    s.haltedAt = 100;
    s.haltReason = 'x';
    s.lastFullReadDay = '2026-12-12';
    s.lowBalanceDay = '2026-12-12';
    s.nextAllowedAt = 55;
  });
  assert.equal(st.get().repliesToday, 9);
  t = Date.UTC(2026, 11, 13, 0, 0, 1);
  const s = st.get();
  assert.equal(s.day, '2026-12-13');
  assert.equal(s.repliesToday, 0);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.deepEqual(s.handled, ['c1']);
  assert.deepEqual(s.dryHandled, ['c2']);
  assert.equal(s.sent.length, 1);
  assert.equal(s.verifyFailStreak, 2);
  assert.equal(s.removedStreak, 1);
  assert.equal(s.haltedAt, 100);
  assert.equal(s.haltReason, 'x');
  assert.equal(s.lastFullReadDay, '2026-12-12');
  assert.equal(s.lowBalanceDay, '2026-12-12');
  assert.equal(s.nextAllowedAt, 55);
  // An update on the new day persists the rollover.
  st.update(() => {});
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).day, '2026-12-13');
});

test('handled and dryHandled keep the newest 2000, sent the newest 200', () => {
  const f = join(dir(), 'state.json');
  const st = new ResidentStore(f, () => D1);
  assert.equal(HANDLED_MAX, 2000);
  st.update((s) => {
    for (let i = 0; i < 2005; i++) { s.handled.push(`h${i}`); s.dryHandled.push(`d${i}`); }
    for (let i = 0; i < 205; i++) s.sent.push({ postId: 'p', commentId: `c${i}`, replyId: `r${i}`, at: i, checked: false });
  });
  const s = st.get();
  assert.equal(s.handled.length, 2000);
  assert.equal(s.handled[0], 'h5');
  assert.equal(s.handled[1999], 'h2004');
  assert.equal(s.dryHandled.length, 2000);
  assert.equal(s.dryHandled[0], 'd5');
  assert.equal(s.sent.length, 200);
  assert.equal(s.sent[0]?.commentId, 'c5');
  assert.equal(s.sent[199]?.commentId, 'c204');
});

test('a file that does not parse is set aside and a fresh state is used', () => {
  const d = dir();
  const f = join(d, 'state.json');
  writeFileSync(f, '{nope');
  const s = new ResidentStore(f, () => D1).get();
  assert.deepEqual(s.handled, []);
  assert.equal(s.repliesToday, 0);
  assert.ok(readdirSync(d).some((n) => n.startsWith('state.json.corrupt-')));
  writeFileSync(f, '[1,2]');
  new ResidentStore(f, () => D1).get();
  assert.equal(readdirSync(d).filter((n) => n.startsWith('state.json.corrupt-')).length, 1);
});

test('a set-aside file leaves a halted, unannounced state, and the halt is on disk', () => {
  for (const bad of ['{nope', '[1,2]']) {
    const d = dir();
    const f = join(d, 'state.json');
    writeFileSync(f, bad);
    const s = new ResidentStore(f, () => D1).get();
    assert.equal(s.haltedAt, D1);
    assert.equal(s.haltReason, 'the state file did not parse and was set aside');
    assert.equal(s.haltAnnounced, false);
    const disk = JSON.parse(readFileSync(f, 'utf8'));
    assert.equal(disk.haltedAt, D1);
    assert.equal(disk.haltAnnounced, false);
  }
});

test('a missing file is a plain fresh state with no halt', () => {
  const s = new ResidentStore(join(dir(), 'state.json'), () => D1).get();
  assert.equal(s.haltedAt, undefined);
  assert.equal(s.haltAnnounced, false);
});

test('haltAnnounced from an older file: false without a halt, true with one', () => {
  const f = join(dir(), 'state.json');
  writeFileSync(f, JSON.stringify({ day: '2026-12-12' }));
  assert.equal(new ResidentStore(f, () => D1).get().haltAnnounced, false);
  writeFileSync(f, JSON.stringify({ day: '2026-12-12', haltedAt: 5, haltReason: 'x' }));
  assert.equal(new ResidentStore(f, () => D1).get().haltAnnounced, true);
  writeFileSync(f, JSON.stringify({ day: '2026-12-12', haltedAt: 5, haltAnnounced: false }));
  assert.equal(new ResidentStore(f, () => D1).get().haltAnnounced, false);
});

test('an older file that lacks fields loads with their defaults; wrong types fall back', () => {
  const f = join(dir(), 'state.json');
  writeFileSync(f, JSON.stringify({
    day: '2026-12-12', repliesToday: 4, handled: ['a'],
    dryHandled: 'x', sent: [{ nope: 1 }], authorRepliesToday: { a: 'b' }, verifyFailStreak: 'many',
    haltedAt: 'soon', pendingVerify: { commentId: 1 }, lastFullReadDay: 5,
  }));
  const s = new ResidentStore(f, () => D1).get();
  assert.equal(s.repliesToday, 4);
  assert.deepEqual(s.handled, ['a']);
  assert.deepEqual(s.dryHandled, []);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(s.removedStreak, 0);
  assert.equal(s.haltedAt, undefined);
  assert.equal(s.pendingVerify, undefined);
  assert.equal(s.lastFullReadDay, undefined);
});

test('haltPauseSeen: false when fresh and from an older file, kept when written', () => {
  const f = join(dir(), 'state.json');
  assert.equal(new ResidentStore(f, () => D1).get().haltPauseSeen, false);
  writeFileSync(f, JSON.stringify({ day: '2026-12-12', haltedAt: 5, haltReason: 'x', haltAnnounced: true }));
  assert.equal(new ResidentStore(f, () => D1).get().haltPauseSeen, false);
  writeFileSync(f, JSON.stringify({ day: '2026-12-12', haltedAt: 5, haltAnnounced: true, haltPauseSeen: 'yes' }));
  assert.equal(new ResidentStore(f, () => D1).get().haltPauseSeen, false);
  new ResidentStore(f, () => D1).update((s) => void (s.haltPauseSeen = true));
  assert.equal(new ResidentStore(f, () => D1).get().haltPauseSeen, true);
});

test('a negative or fractional counter falls back instead of buying replies past the cap or delaying a halt', () => {
  const f = join(dir(), 'state.json');
  writeFileSync(f, JSON.stringify({
    day: '2026-12-12', repliesToday: -100, authorRepliesToday: { bob: -5 },
    verifyFailStreak: -10, removedStreak: 1.5,
  }));
  const s = new ResidentStore(f, () => D1).get();
  assert.equal(s.repliesToday, 0);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(s.removedStreak, 0);
  writeFileSync(f, JSON.stringify({
    day: '2026-12-12', repliesToday: 4, authorRepliesToday: { bob: 2 },
    verifyFailStreak: 2, removedStreak: 1,
  }));
  const kept = new ResidentStore(f, () => D1).get();
  assert.equal(kept.repliesToday, 4);
  assert.deepEqual(kept.authorRepliesToday, { bob: 2 });
  assert.equal(kept.verifyFailStreak, 2);
  assert.equal(kept.removedStreak, 1);
});
