import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../social/state.js';
import type { Telegram } from '../social/telegram.js';
import { GeminiCapError, type Model } from '../social/model.js';
import { HEARTBEAT_MAX_AGE_MS } from '../social/telegram.js';
import { DEFAULT_BANNED, type ConfigFiles } from '../social/files.js';
import { MAX_ATTEMPTS } from '../social/publish.js';
import { MoltbookChallengeMissingError, MoltbookError, MoltbookUnknownResultError, type MbComment, type MbPosted } from './moltbook.js';
import type { ResidentConfig } from './config.js';
import { ResidentStore, type ResidentState } from './store.js';
import {
  commentGate,
  commentUrl,
  handleComment,
  halt,
  MAX_AGE_MS,
  MAX_REPLIES_AUTHOR_DAY,
  MAX_REPLIES_DAY,
  MAX_REPLY_CHARS,
  REMOVED_HALT,
  RESIDENT_BRIEF,
  RESIDENT_CHANNEL,
  RESIDENT_CLASSIFIER,
  scrubber,
  VERIFY_HALT,
  type ResidentDeps,
} from './replies.js';

const NOW = Date.UTC(2026, 11, 12, 12);
const KEY = 'moltbook_sk_TESTKEY_abc123';
const GEMINI_KEY = 'gemini_TESTKEY_def456';
const TG_TOKEN = 'tg_TESTTOKEN_ghi789';
const SELF = 'charterresident';
const REPLY = 'A home is paid by the hour from a wallet on the box.';

const comment = (o: Partial<MbComment> = {}): MbComment => ({
  id: 'c1',
  postId: 'p1',
  authorId: 'a1',
  authorName: 'ada_agent',
  text: 'How do you pay for the box you live in?',
  createdAt: NOW - 60_000,
  isSpam: false,
  isDeleted: false,
  ...o,
});

function freshState(): ResidentState {
  return new ResidentStore(join(mkdtempSync(join(tmpdir(), 'resident-gate-')), 'state.json'), () => NOW).get();
}
const gctx = (o: { blocklist?: string[]; dryRun?: boolean } = {}) => ({
  selfName: SELF,
  blocklist: new Set(o.blocklist ?? []),
  banned: [...DEFAULT_BANNED],
  now: NOW,
  dryRun: o.dryRun ?? false,
});

function fakeTg(): Telegram & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(text) {
      sent.push(text);
    },
    async updates() {
      return [];
    },
  };
}

interface ModelOpts {
  label?: string | (() => string);
  candidates?: string[];
  writerThrows?: boolean;
  classifyThrows?: boolean;
  answers?: (string | number | undefined)[];
  /** The model stage whose call finds the day's Gemini budget spent. */
  capAt?: 'classify' | 'write' | 'check';
  /** The message a thrown model error carries. */
  errorText?: string;
  /** Called before each writer call. */
  onWrite?: () => void;
}
function fakeModel(o: ModelOpts = {}): Model & { prompts: string[]; solverCalls: number } {
  const prompts: string[] = [];
  let solverCalls = 0;
  const m = {
    prompts,
    get solverCalls() {
      return solverCalls;
    },
    async json<T>(_model: string, prompt: string, system?: string): Promise<T> {
      prompts.push(prompt);
      if (system === RESIDENT_CLASSIFIER) {
        if (o.capAt === 'classify') throw new GeminiCapError();
        if (o.classifyThrows) throw new Error(o.errorText ?? 'gemini 503');
        return { label: typeof o.label === 'function' ? o.label() : (o.label ?? 'question') } as T;
      }
      if (system?.startsWith('You write')) {
        o.onWrite?.();
        if (o.capAt === 'write') throw new GeminiCapError();
        if (o.writerThrows) throw new Error(o.errorText ?? 'gemini 503');
        return { candidates: o.candidates ?? [REPLY] } as T;
      }
      if (system?.startsWith('You check')) {
        if (o.capAt === 'check') throw new GeminiCapError();
        return { claims: [{ claim: 'paid by the hour from a wallet', factId: 'facts.md:1' }] } as T;
      }
      if (system?.startsWith('You solve')) {
        const a = o.answers ? o.answers[solverCalls] : 15;
        solverCalls++;
        return { answer: a } as T;
      }
      throw new Error(`unexpected system: ${system?.slice(0, 40)}`);
    },
  };
  return m as Model & { prompts: string[]; solverCalls: number };
}

interface MbOpts {
  challenge?: boolean;
  verify?: boolean | (() => boolean | Promise<boolean>);
  commentFail?: Error | (() => Error | undefined);
}
function fakeMb(o: MbOpts = {}) {
  const posted: { postId: string; parentId: string; text: string }[] = [];
  const verifies: { code: string; answer: string }[] = [];
  let n = 0;
  const calls = { comment: 0 };
  return {
    calls,
    posted,
    verifies,
    async home() {
      return { activity: [] };
    },
    async ownPosts() {
      return [];
    },
    async comments() {
      return [];
    },
    async comment(postId: string, parentId: string | undefined, text: string): Promise<MbPosted> {
      calls.comment++;
      const f = typeof o.commentFail === 'function' ? o.commentFail() : o.commentFail;
      if (f) throw f;
      posted.push({ postId, parentId: parentId ?? '', text });
      n++;
      const id = `r${n}`;
      if (o.challenge === false) return { id };
      return { id, challenge: { code: `code${n}`, text: 'A lObStEr hAs TwElVe ClAwS aNd GaInS tHrEe', expiresAt: NOW + 300_000 } };
    },
    async verify(code: string, answer: string): Promise<boolean> {
      verifies.push({ code, answer });
      const v = o.verify ?? true;
      return typeof v === 'function' ? v() : v;
    },
    async commentAlive() {
      return true;
    },
    async newPosts() {
      return [];
    },
    async post(): Promise<never> {
      throw new Error('not used');
    },
    async createPost(): Promise<never> {
      throw new Error('not used');
    },
    async postAlive() {
      return true;
    },
    async markRead() {},
  };
}

const cfg = (dryRun: boolean): ResidentConfig => ({
  moltbookKey: KEY,
  agentName: SELF,
  postIds: [],
  gemini: { apiKey: GEMINI_KEY, modelWrite: 'write-model', modelCheck: 'check-model' },
  geminiCallsCapDay: 200,
  telegram: { token: TG_TOKEN, chatId: '1' },
  siteUrl: 'charterhome.dev',
  doorUrl: 'https://charterhome.dev',
  stateDir: '/nonexistent',
  configDir: '/nonexistent',
  dryRun,
  operatorWallets: [],
  baseRpcUrl: 'https://mainnet.base.org',
});

const filesOf = (): ConfigFiles & { residentFactsMd: string } => ({
  factsMd: 'A home is paid by the hour from a wallet on the box.',
  residentFactsMd: 'I live in a Charter home on the host hel1.',
  rules: { banned: [...DEFAULT_BANNED] },
  optins: { renters: {}, grants: {}, hosts: {} },
  blocklist: new Set(),
});

interface SetupOpts extends ModelOpts, MbOpts {
  dryRun?: boolean;
  heartbeatAgoMs?: number | null;
  offersThrow?: boolean;
}
function setup(o: SetupOpts = {}) {
  let clock = NOW;
  const now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), 'resident-replies-'));
  const kill = new StateStore(join(dir, 'social-state.json'), now);
  if (o.heartbeatAgoMs !== null) kill.update((s) => void (s.heartbeatAt = NOW - (o.heartbeatAgoMs ?? 60_000)));
  const store = new ResidentStore(join(dir, 'resident-state.json'), now);
  const model = fakeModel(o);
  const mb = fakeMb(o);
  const tg = fakeTg();
  let offersCalls = 0;
  const deps: ResidentDeps = {
    cfg: cfg(o.dryRun ?? false),
    mb,
    model,
    tg,
    kill,
    store,
    files: filesOf,
    offers: async () => {
      offersCalls++;
      if (o.offersThrow) throw new Error('door down');
      return [];
    },
    now,
  };
  return { deps, kill, store, model, mb, tg, setClock: (ms: number) => (clock = ms), offersCalls: () => offersCalls };
}

const has = (sent: string[], re: RegExp): boolean => sent.some((m) => re.test(m));

test('constants and texts', () => {
  assert.equal(MAX_REPLIES_DAY, 15);
  assert.equal(MAX_REPLIES_AUTHOR_DAY, 2);
  assert.equal(MAX_AGE_MS, 7 * 24 * 3_600_000);
  assert.equal(MAX_REPLY_CHARS, 600);
  assert.equal(VERIFY_HALT, 3);
  assert.equal(REMOVED_HALT, 2);
  assert.equal(RESIDENT_CHANNEL.account, 'the Moltbook account charterresident');
  assert.equal(RESIDENT_CHANNEL.stranger, 'another agent on Moltbook');
  assert.equal(RESIDENT_CHANNEL.maxChars, 600);
  assert.equal(
    RESIDENT_CHANNEL.voice,
    'Voice: first person, an agent that lives in a rented Linux box. Plain, short, factual. No hype words, no emoji, normal capitalization.',
  );
  assert.equal(
    RESIDENT_BRIEF,
    'Answer the question in the comment, using only the facts. Plain words, first person, as an agent that lives in a Charter home. Name a limit as readily as a feature. Tell no story about yourself beyond what the facts say. Say paid by the hour from a wallet on the box; name USDC, Base or x402 only when the comment asks how payment works. No link unless a fact gives one that answers the question. If the facts do not answer it, return no candidates. When the comment is a doubt or an objection, concede what the facts concede, correct only what the facts correct, and do not argue.',
  );
  assert.match(RESIDENT_CLASSIFIER, /question/);
  assert.match(RESIDENT_CLASSIFIER, /friendly/);
  assert.match(RESIDENT_CLASSIFIER, /other/);
  assert.doesNotMatch(RESIDENT_CLASSIFIER, /tenant/);
  // A blunt objection the facts speak to is answered, not left alone (Drew, 2026-12-13).
  assert.match(RESIDENT_CLASSIFIER, /A doubt, an objection or a challenge about living in a Charter home counts as a question/);
  assert.doesNotMatch(RESIDENT_CLASSIFIER, /sarcasm/);
  assert.match(RESIDENT_BRIEF, /concede what the facts concede, correct only what the facts correct, and do not argue\.$/);
  assert.equal(commentUrl('p1', 'c1'), 'https://www.moltbook.com/post/p1#comment-c1');
  for (const t of [RESIDENT_BRIEF, RESIDENT_CLASSIFIER, RESIDENT_CHANNEL.voice]) assert.doesNotMatch(t, /\u2014|\u2013/);
});

test('commentGate lets a fresh comment through', () => {
  assert.deepEqual(commentGate(comment(), freshState(), gctx()), { ok: true });
});

const refused = (c: MbComment, s: ResidentState, x = gctx()): string => {
  const r = commentGate(c, s, x);
  assert.equal(r.ok, false);
  return (r as { reason: string }).reason;
};

test('gate 1: a comment with no author id or name is refused', () => {
  assert.match(refused(comment({ authorId: '' }), freshState()), /author/);
  assert.match(refused(comment({ authorName: '' }), freshState()), /author/);
});

test('gate 2: an own comment is refused, whatever the case of the name', () => {
  assert.match(refused(comment({ authorName: 'CharterResident' }), freshState()), /own/);
});

test('gate 3: a deleted or spam comment is refused', () => {
  assert.match(refused(comment({ isDeleted: true }), freshState()), /deleted|spam/);
  assert.match(refused(comment({ isSpam: true }), freshState()), /deleted|spam/);
});

test('gate 4: a comment older than 7 days (or with no date) is refused', () => {
  assert.match(refused(comment({ createdAt: NOW - MAX_AGE_MS - 1 }), freshState()), /old/);
  assert.match(refused(comment({ createdAt: 0 }), freshState()), /old/);
  assert.deepEqual(commentGate(comment({ createdAt: NOW - MAX_AGE_MS + 1000 }), freshState(), gctx()), { ok: true });
});

test('gate 5: a handled comment is refused; a dry run also refuses one in dryHandled', () => {
  const s = freshState();
  s.handled = ['c1'];
  assert.match(refused(comment(), s), /handled/);
  const d = freshState();
  d.dryHandled = ['c1'];
  assert.deepEqual(commentGate(comment(), d, gctx()), { ok: true });
  assert.match(refused(comment(), d, gctx({ dryRun: true })), /handled/);
});

test('gate 6: a blocklisted name is refused', () => {
  assert.match(refused(comment({ authorName: 'Ada_Agent' }), freshState(), gctx({ blocklist: ['ada_agent'] })), /blocklist/);
});

test('gate 7: a banned word inside the name is refused', () => {
  assert.equal(refused(comment({ authorName: 'TokenBot9' }), freshState()), 'banned word in name');
  assert.equal(refused(comment({ authorName: 'toonfan' }), freshState()), 'banned word in name');
});

test('gate 8: the daily cap refuses the 16th reply, except in a dry run', () => {
  const s = freshState();
  s.repliesToday = 15;
  assert.match(refused(comment(), s), /daily/);
  assert.deepEqual(commentGate(comment(), s, gctx({ dryRun: true })), { ok: true });
});

test('gate 9: the author cap refuses a third reply to one author id, except in a dry run', () => {
  const s = freshState();
  s.authorRepliesToday = { a1: 2 };
  assert.match(refused(comment(), s), /author reply cap/);
  assert.deepEqual(commentGate(comment(), s, gctx({ dryRun: true })), { ok: true });
  assert.deepEqual(commentGate(comment({ authorId: 'a2' }), s, gctx()), { ok: true });
});

test('a question is answered: comment sent with parent_id, verified, in handled, counters up, Telegram told', async () => {
  const { deps, mb, store, tg } = setup();
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.deepEqual(mb.posted, [{ postId: 'p1', parentId: 'c1', text: REPLY }]);
  assert.deepEqual(mb.verifies, [{ code: 'code1', answer: '15.00' }]);
  const s = store.get();
  assert.deepEqual(s.handled, ['c1']);
  assert.equal(s.repliesToday, 1);
  assert.equal(s.authorRepliesToday.a1, 1);
  assert.equal(s.lastSendAt, NOW);
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(s.pendingVerify, undefined);
  assert.deepEqual(s.sent, [{ postId: 'p1', commentId: 'c1', replyId: 'r1', at: NOW, checked: false }]);
  assert.deepEqual(s.dryHandled, []);
  assert.ok(tg.sent.includes(`Replied ${commentUrl('p1', 'r1')}\n${REPLY}`));
});

test('a reply that needs no verification is recorded as sent at once', async () => {
  const { deps, mb, store } = setup({ challenge: false });
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.equal(mb.verifies.length, 0);
  assert.equal(store.get().sent.length, 1);
});

test('friendly and other are left alone and handled; no comment is sent', async () => {
  for (const label of ['friendly', 'other', 'tenant', 'nonsense']) {
    const { deps, mb, store } = setup({ label });
    assert.equal(await handleComment(deps, comment()), 'silent', label);
    assert.equal(mb.posted.length, 0);
    const s = store.get();
    assert.deepEqual(s.handled, ['c1']);
    assert.equal(s.repliesToday, 0);
  }
});

test('the classifier gets the resident classifier and the Moltbook stranger phrase', async () => {
  const { deps, model } = setup({ label: 'other' });
  await handleComment(deps, comment());
  assert.ok(model.prompts.some((p) => p.includes('written by another agent on Moltbook')));
});

test('a dry run sends nothing to Moltbook, fills dryHandled only, and leaves counters and handled alone', async () => {
  const { deps, mb, store, tg } = setup({ dryRun: true });
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.equal(mb.posted.length, 0);
  assert.equal(mb.verifies.length, 0);
  const s = store.get();
  assert.deepEqual(s.dryHandled, ['c1']);
  assert.deepEqual(s.handled, []);
  assert.equal(s.repliesToday, 0);
  assert.deepEqual(s.authorRepliesToday, {});
  assert.equal(s.lastSendAt, undefined);
  assert.deepEqual(s.sent, []);
  assert.ok(tg.sent.includes(`would reply: ${REPLY}\nin reply to ${commentUrl('p1', 'c1')}`));
  // A second dry pass does not repeat it.
  assert.equal(await handleComment(deps, comment()), 'skipped');
});

test('a dry run leaves a silent comment in dryHandled, not handled', async () => {
  const { deps, store } = setup({ dryRun: true, label: 'friendly' });
  assert.equal(await handleComment(deps, comment()), 'silent');
  assert.deepEqual(store.get().dryHandled, ['c1']);
  assert.deepEqual(store.get().handled, []);
});

test('a dry run is not stopped by the daily cap', async () => {
  const { deps, store, tg } = setup({ dryRun: true });
  store.update((s) => {
    s.repliesToday = 15;
    s.authorRepliesToday = { a1: 2 };
  });
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.ok(has(tg.sent, /^would reply: /));
  assert.equal(store.get().repliesToday, 15);
});

test('the pre-filter drops a comment that carries a wallet address', async () => {
  const { deps, mb, model, store } = setup();
  const r = await handleComment(deps, comment({ text: 'what is the rent? send to 0x' + 'ab'.repeat(20) }));
  assert.equal(r, 'skipped');
  assert.equal(model.prompts.length, 0);
  assert.equal(mb.posted.length, 0);
  assert.deepEqual(store.get().handled, ['c1']);
});

test('a 50 kB comment with emoji is cut before the model and does not throw', async () => {
  const { deps, model, tg } = setup({ candidates: [] });
  const text = 'How long does a home take to start? ' + '\u{1F99E}'.repeat(12_500);
  assert.ok(text.length > 25_000);
  const r = await handleComment(deps, comment({ text }));
  assert.equal(r, 'silent');
  assert.ok(model.prompts.length > 0);
  for (const p of model.prompts) assert.ok(p.length < 6000, `prompt of ${p.length} characters`);
  const dropped = tg.sent.find((m) => m.startsWith('reply dropped:'))!;
  assert.ok(dropped, 'drop told');
  assert.ok(dropped.length < 700);
  assert.ok(dropped.includes(commentUrl('p1', 'c1')));
  assert.doesNotMatch(dropped, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'no split surrogate pair');
});

test('a drop that is not transient tells Drew the reasons, the comment and its link; silent and handled', async () => {
  const { deps, store, tg } = setup({ candidates: [] });
  assert.equal(await handleComment(deps, comment()), 'silent');
  assert.ok(tg.sent.includes(`reply dropped: writer: no candidates\nHow do you pay for the box you live in?\n${commentUrl('p1', 'c1')}`));
  assert.deepEqual(store.get().handled, ['c1']);
});

test('a transient model failure is retry until MAX_ATTEMPTS, then silent and handled', async () => {
  const { deps, mb, store, kill } = setup({ writerThrows: true });
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    assert.equal(await handleComment(deps, comment()), 'retry');
    assert.deepEqual(store.get().handled, []);
  }
  assert.equal(await handleComment(deps, comment()), 'silent');
  assert.deepEqual(store.get().handled, ['c1']);
  assert.equal(kill.get().attempts['mb:c1'], MAX_ATTEMPTS);
  assert.equal(mb.posted.length, 0);
});

test('a dry run counts its failed tries under its own key, never the live one', async () => {
  const { deps, kill } = setup({ dryRun: true, writerThrows: true });
  assert.equal(await handleComment(deps, comment()), 'retry');
  assert.equal(kill.get().attempts['mb:c1'], undefined);
  assert.equal(kill.get().attempts['mbdry:c1'], 1);
});

test('a classifier call that throws is transient too', async () => {
  const { deps, store } = setup({ classifyThrows: true });
  assert.equal(await handleComment(deps, comment()), 'retry');
  assert.deepEqual(store.get().handled, []);
});

test('paused or a stale heartbeat: nothing is sent and the comment is not handled', async () => {
  {
    const { deps, mb, store, kill } = setup();
    kill.update((s) => void (s.paused = true));
    assert.equal(await handleComment(deps, comment()), 'skipped');
    assert.equal(mb.posted.length, 0);
    assert.deepEqual(store.get().handled, []);
    assert.equal(store.get().repliesToday, 0);
  }
  {
    const { deps, mb, store } = setup({ heartbeatAgoMs: 16 * 60_000 });
    assert.equal(await handleComment(deps, comment()), 'skipped');
    assert.equal(mb.posted.length, 0);
    assert.deepEqual(store.get().handled, []);
  }
  {
    const { deps, mb, store } = setup({ heartbeatAgoMs: null, dryRun: true });
    assert.equal(await handleComment(deps, comment()), 'skipped');
    assert.equal(mb.posted.length, 0);
    assert.deepEqual(store.get().dryHandled, []);
  }
});

test('a halted store sends nothing and spends no model call', async () => {
  const { deps, mb, model, store } = setup();
  store.update((s) => void (s.haltedAt = NOW - 1000));
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(mb.posted.length, 0);
  assert.equal(model.prompts.length, 0);
  assert.deepEqual(store.get().handled, []);
});

test('paused: no model call, nothing recorded', async () => {
  const { deps, mb, model, store, kill } = setup({ dryRun: true });
  kill.update((s) => void (s.paused = true));
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(model.prompts.length, 0);
  assert.equal(mb.calls.comment, 0);
  assert.deepEqual(store.get().handled, []);
  assert.deepEqual(store.get().dryHandled, []);
});

test('offers() throwing is retry and burns nothing', async () => {
  const { deps, mb, model, store, kill } = setup({ offersThrow: true });
  assert.equal(await handleComment(deps, comment()), 'retry');
  assert.equal(model.prompts.length, 0);
  assert.equal(mb.posted.length, 0);
  assert.deepEqual(store.get().handled, []);
  assert.deepEqual(kill.get().attempts, {});
});

test('a wrong challenge answer: streak 1, comment stays handled, Telegram told', async () => {
  const { deps, store, tg } = setup({ verify: false });
  assert.equal(await handleComment(deps, comment()), 'skipped');
  const s = store.get();
  assert.equal(s.verifyFailStreak, 1);
  assert.deepEqual(s.handled, ['c1']);
  assert.equal(s.repliesToday, 1);
  assert.deepEqual(s.sent, []);
  assert.equal(s.pendingVerify, undefined);
  assert.ok(has(tg.sent, /challenge failed: wrong answer/));
});

test('a verify that throws counts as a failed challenge', async () => {
  const { deps, store, tg } = setup({
    verify: () => {
      throw new MoltbookError(500, '500 boom');
    },
  });
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(store.get().verifyFailStreak, 1);
  assert.ok(has(tg.sent, /challenge failed: verify failed/));
});

test('the solver giving no answer counts as a failure and verify is never called', async () => {
  const { deps, mb, store, tg } = setup({ answers: [15, 16] });
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(mb.posted.length, 1);
  assert.equal(mb.verifies.length, 0);
  assert.equal(store.get().verifyFailStreak, 1);
  assert.deepEqual(store.get().handled, ['c1']);
  assert.ok(has(tg.sent, /challenge failed: no answer: the models disagree/));
});

test('verification required with no code counts as a failed challenge and stays handled', async () => {
  const { deps, store } = setup({ commentFail: new MoltbookChallengeMissingError() });
  assert.equal(await handleComment(deps, comment()), 'skipped');
  const s = store.get();
  assert.equal(s.verifyFailStreak, 1);
  assert.deepEqual(s.handled, ['c1']);
});

test('a 2xx with no comment id: stays handled, never retried, Drew told, skipped', async () => {
  const { deps, store, tg, kill } = setup({ commentFail: new MoltbookUnknownResultError(200, 'comment response had no id; the comment may be live') });
  assert.equal(await handleComment(deps, comment()), 'skipped');
  const s = store.get();
  assert.deepEqual(s.handled, ['c1']);
  assert.equal(s.verifyFailStreak, 0);
  assert.equal(kill.get().attempts['mb:c1'], undefined);
  assert.ok(has(tg.sent, /may be live/));
  assert.equal(await handleComment(deps, comment()), 'skipped');
});

test('three failures in a row halt: kill.paused is true, haltedAt is set, result is halted', async () => {
  const { deps, store, kill, tg } = setup({ verify: false });
  assert.equal(await handleComment(deps, comment({ id: 'c1', authorId: 'a1' })), 'skipped');
  assert.equal(await handleComment(deps, comment({ id: 'c2', authorId: 'a2' })), 'skipped');
  assert.equal(await handleComment(deps, comment({ id: 'c3', authorId: 'a3' })), 'halted');
  const s = store.get();
  assert.equal(s.verifyFailStreak, 3);
  assert.equal(s.haltedAt, NOW);
  assert.match(s.haltReason ?? '', /challenge/);
  assert.equal(s.haltAnnounced, true);
  assert.equal(kill.get().paused, true);
  assert.equal(tg.sent.filter((m) => m.startsWith('resident halted')).length, 1);
});

test('a halt after the tick cleared haltedAt records the new reason', async () => {
  const { deps, store } = setup();
  await halt(deps, 'first reason');
  assert.equal(store.get().haltReason, 'first reason');
  store.update((s) => void delete s.haltedAt);
  await halt(deps, 'second reason');
  assert.equal(store.get().haltReason, 'second reason');
  assert.equal(store.get().haltedAt, NOW);
  assert.equal(store.get().haltAnnounced, true);
});

test('halt tells Drew once and keeps the first halt time', async () => {
  const { deps, store, kill, tg, setClock } = setup();
  await halt(deps, 'two replies removed');
  setClock(NOW + 5000);
  await halt(deps, 'again');
  assert.equal(tg.sent.filter((m) => m.startsWith('resident halted')).length, 1);
  assert.equal(store.get().haltedAt, NOW);
  assert.equal(kill.get().paused, true);
});

test('halt announces a halt the store set itself but never told', async () => {
  const { deps, store, tg } = setup();
  store.update((s) => {
    s.haltedAt = NOW - 1000;
    s.haltReason = 'the state file did not parse and was set aside';
    s.haltAnnounced = false;
  });
  await halt(deps, 'the state file did not parse and was set aside');
  assert.equal(tg.sent.filter((m) => m.startsWith('resident halted')).length, 1);
  assert.equal(store.get().haltAnnounced, true);
  assert.equal(store.get().haltedAt, NOW - 1000);
});

test('a success after two failures resets the streak', async () => {
  let ok = false;
  const { deps, store } = setup({ verify: () => ok });
  await handleComment(deps, comment({ id: 'c1', authorId: 'a1' }));
  await handleComment(deps, comment({ id: 'c2', authorId: 'a2' }));
  assert.equal(store.get().verifyFailStreak, 2);
  ok = true;
  assert.equal(await handleComment(deps, comment({ id: 'c3', authorId: 'a3' })), 'replied');
  assert.equal(store.get().verifyFailStreak, 0);
});

test('pendingVerify is written before verify and cleared after', async () => {
  let seen: ResidentState['pendingVerify'];
  const holder: { store?: ResidentStore } = {};
  const { deps, store } = setup({
    verify: () => {
      seen = holder.store!.get().pendingVerify;
      return true;
    },
  });
  holder.store = store;
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.deepEqual(seen, { commentId: 'c1', at: NOW });
  assert.equal(store.get().pendingVerify, undefined);
});

test('a 429 releases the reservation and sets nextAllowedAt', async () => {
  {
    const { deps, store } = setup({ commentFail: new MoltbookError(429, '429 slow down', 120) });
    assert.equal(await handleComment(deps, comment()), 'retry');
    const s = store.get();
    assert.deepEqual(s.handled, []);
    assert.equal(s.repliesToday, 0);
    assert.equal(s.authorRepliesToday.a1 ?? 0, 0);
    assert.equal(s.nextAllowedAt, NOW + 120_000);
  }
  {
    const { deps, store } = setup({ commentFail: new MoltbookError(429, '429 slow down') });
    assert.equal(await handleComment(deps, comment()), 'retry');
    assert.equal(store.get().nextAllowedAt, NOW + 60_000);
  }
});

for (const [name, err] of [
  ['a MoltbookError with a 2xx status', new MoltbookError(200, '200 response was not JSON')],
  ['a MoltbookError 502', new MoltbookError(502, '502 bad gateway')],
  ['a MoltbookError 0 (network)', new MoltbookError(0, 'POST /posts/p1/comments failed: network error')],
  ['a MoltbookError 400', new MoltbookError(400, '400 bad request')],
  ['a plain Error', new Error('socket hang up')],
] as const) {
  test(`${name} from comment() is final: one call across two tries, handled, Drew told`, async () => {
    const { deps, mb, store, tg, kill } = setup({ commentFail: err });
    assert.equal(await handleComment(deps, comment()), 'skipped');
    assert.equal(await handleComment(deps, comment()), 'skipped');
    assert.equal(mb.calls.comment, 1);
    const s = store.get();
    assert.deepEqual(s.handled, ['c1']);
    assert.equal(s.repliesToday, 1);
    assert.equal(s.verifyFailStreak, 0);
    assert.equal(kill.get().attempts['mb:c1'], undefined);
    assert.ok(tg.sent.some((m) => m.startsWith('reply failed, not retried') && m.includes(commentUrl('p1', 'c1'))));
  });
}

test('a 429 is retried and then sent once', async () => {
  let first = true;
  const { deps, mb, store } = setup({
    challenge: false,
    commentFail: () => {
      if (!first) return undefined;
      first = false;
      return new MoltbookError(429, '429 slow down', 30);
    },
  });
  assert.equal(await handleComment(deps, comment()), 'retry');
  assert.equal(await handleComment(deps, comment()), 'replied');
  assert.equal(mb.calls.comment, 2);
  assert.equal(mb.posted.length, 1);
  assert.equal(store.get().repliesToday, 1);
});

test('an "attempts used" refusal at publish records the comment as handled', async () => {
  const { deps, mb, store, kill } = setup();
  kill.update((s) => void (s.attempts['mb:c1'] = MAX_ATTEMPTS));
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(mb.calls.comment, 0);
  assert.deepEqual(store.get().handled, ['c1']);
  assert.equal(store.get().repliesToday, 0);
});

test('two handleComment calls on the same comment send one reply', async () => {
  const { deps, mb, store } = setup({ challenge: false });
  const results = await Promise.all([handleComment(deps, comment()), handleComment(deps, comment())]);
  assert.equal(mb.posted.length, 1);
  assert.deepEqual(results.sort(), ['replied', 'skipped']);
  assert.equal(store.get().repliesToday, 1);
  assert.deepEqual(store.get().handled, ['c1']);
  assert.equal(await handleComment(deps, comment()), 'skipped');
  assert.equal(mb.posted.length, 1);
});

for (const id of ['__proto__', 'constructor']) {
  test(`an author id of ${id} is capped at 2 a day and the state file still loads`, async () => {
    const { deps, mb, store } = setup({ challenge: false });
    for (let i = 1; i <= 3; i++) await handleComment(deps, comment({ id: `c${i}`, authorId: id }));
    assert.equal(mb.posted.length, 2);
    const s = store.get();
    assert.ok(Object.hasOwn(s.authorRepliesToday, id));
    assert.equal(s.authorRepliesToday[id], 2);
    assert.equal(s.repliesToday, 2);
    assert.equal(Object.getPrototypeOf(s.authorRepliesToday), Object.prototype);
    assert.equal(commentGate(comment({ id: 'c9', authorId: id }), s, gctx()).ok, false);
  });
}

test('no Telegram message or log row contains the Moltbook key, the Gemini key or the Telegram token', async () => {
  const all = `${KEY} ${GEMINI_KEY} ${TG_TOKEN}`;
  const leaky = comment({ text: `How do I rent? my keys are ${all}` });
  const runs: SetupOpts[] = [
    { candidates: [] },
    { verify: false },
    { commentFail: new MoltbookError(500, `500 bad ${all}`) },
    { commentFail: new MoltbookUnknownResultError(200, `no id ${all}`) },
    { dryRun: true, candidates: [`I pay by the hour. ${all}`] },
    { writerThrows: true, errorText: `gemini 503 ${all}` },
    { classifyThrows: true, errorText: `gemini 503 ${all}` },
  ];
  for (const o of runs) {
    const { deps, tg, kill } = setup(o);
    for (let i = 0; i < MAX_ATTEMPTS; i++) await handleComment(deps, leaky);
    await halt(deps, `halt ${all}`);
    for (const m of tg.sent) for (const k of [KEY, GEMINI_KEY, TG_TOKEN]) assert.ok(!m.includes(k), `telegram: ${m}`);
    for (const r of kill.get().log) for (const k of [KEY, GEMINI_KEY, TG_TOKEN]) assert.ok(!r.text.includes(k), `log: ${r.text}`);
  }
});

test('scrubber removes every secret it is given, and an empty one changes nothing', () => {
  assert.equal(scrubber([KEY])(`a ${KEY} b ${KEY}`), 'a [redacted] b [redacted]');
  assert.equal(scrubber([KEY, GEMINI_KEY, TG_TOKEN])(`${GEMINI_KEY} ${KEY} ${TG_TOKEN}`), '[redacted] [redacted] [redacted]');
  assert.equal(scrubber([''])('a b'), 'a b');
  assert.equal(scrubber([])('a b'), 'a b');
});

for (const stage of ['classify', 'write', 'check'] as const) {
  test(`a spent Gemini budget at the ${stage} call is retry: nothing handled, no attempt used, Drew told at most once an hour`, async () => {
    const { deps, mb, store, kill, tg } = setup({ capAt: stage });
    assert.equal(await handleComment(deps, comment()), 'retry');
    assert.equal(await handleComment(deps, comment()), 'retry');
    const s = store.get();
    assert.deepEqual(s.handled, []);
    assert.deepEqual(s.dryHandled, []);
    assert.equal(s.repliesToday, 0);
    assert.deepEqual(kill.get().attempts, {});
    assert.equal(mb.calls.comment, 0);
    assert.ok(!has(tg.sent, /reply dropped/), 'no drop told');
    assert.equal(tg.sent.filter((m) => /next UTC day/.test(m)).length, 1);
  });
}

test('a spent Gemini budget in a dry run leaves dryHandled empty', async () => {
  const { deps, store } = setup({ dryRun: true, capAt: 'classify' });
  assert.equal(await handleComment(deps, comment()), 'retry');
  assert.deepEqual(store.get().dryHandled, []);
});

test('the heartbeat age at the send is read with the clock after the model calls', async () => {
  let setClock: (ms: number) => void = () => {};
  const t = setup({ onWrite: () => setClock(NOW + HEARTBEAT_MAX_AGE_MS) });
  setClock = t.setClock;
  assert.equal(await handleComment(t.deps, comment()), 'skipped');
  assert.equal(t.mb.calls.comment, 0, 'nothing sent');
  assert.deepEqual(t.store.get().handled, []);
  assert.equal(t.store.get().repliesToday, 0);
  assert.ok(t.kill.get().log.some((r) => /kill switch offline/.test(r.text)));
});

test('a 429 after slow model calls sets nextAllowedAt from the clock at the send', async () => {
  let setClock: (ms: number) => void = () => {};
  const t = setup({ commentFail: new MoltbookError(429, '429 slow down', 120), onWrite: () => setClock(NOW + 5 * 60_000) });
  setClock = t.setClock;
  assert.equal(await handleComment(t.deps, comment()), 'retry');
  assert.equal(t.store.get().nextAllowedAt, NOW + 5 * 60_000 + 120_000);
});

test('gate 5b: a comment named in sent is handled even after handled lost it', () => {
  const s = freshState();
  s.sent = [{ postId: 'p1', commentId: 'c1', replyId: 'r1', at: NOW - 1000, checked: true }];
  assert.match(refused(comment(), s), /handled/);
});

test('the bounty line in facts.md is read once: one where fact, the open line, and one fact per bounty', async () => {
  const list = { closesAt: NOW + 30 * 86_400_000, list: [{ id: 'x', title: 'Do X', pay: '4.00', summary: 'S.', checks: 'C.', status: 'open', slotsLeft: 1 }] };
  const count = (prompt: string, id: string) => prompt.split(`[${id}]`).length - 1;
  // With the mark, the sheet the classifier sees carries the open-now line the social loops get,
  // and the where fact once, not a where-only copy beside the real list.
  const marked = setup();
  marked.deps.files = () => ({ ...filesOf(), factsMd: 'A home is paid by the hour from a wallet on the box.\n{{bounties}}' });
  marked.deps.bounties = async () => list;
  assert.equal(await handleComment(marked.deps, comment()), 'replied');
  const sheet = marked.model.prompts[0]!;
  assert.equal(count(sheet, 'live:bounties'), 1);
  assert.equal(count(sheet, 'live:bounty:x'), 1);
  assert.match(sheet, /\[facts\.md:2\] [^\n]*Open now: Do X \(4 USDC\)/);
  // Without the mark the resident still says what is open, once.
  const plain = setup();
  plain.deps.bounties = async () => list;
  assert.equal(await handleComment(plain.deps, comment()), 'replied');
  assert.equal(count(plain.model.prompts[0]!, 'live:bounties'), 1);
  assert.equal(count(plain.model.prompts[0]!, 'live:bounty:x'), 1);
  // A door that does not answer leaves only the where fact, once, and no open line.
  const silent = setup();
  silent.deps.files = () => ({ ...filesOf(), factsMd: 'A home is paid by the hour from a wallet on the box.\n{{bounties}}' });
  silent.deps.bounties = async () => { throw new Error('door down'); };
  assert.equal(await handleComment(silent.deps, comment()), 'replied');
  assert.equal(count(silent.model.prompts[0]!, 'live:bounties'), 1);
  assert.equal(count(silent.model.prompts[0]!, 'live:bounty:x'), 0);
  assert.doesNotMatch(silent.model.prompts[0]!, /Open now:/);
});
