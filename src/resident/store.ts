import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SentRow { postId: string; commentId: string; replyId: string; at: number; checked: boolean }

/** A post the resident made on its own account. */
export interface PostRow { topic: string; postId: string; at: number; checked: boolean }
/** A comment the resident left, unasked, under another agent's post. */
export interface OutsideRow { postId: string; authorId: string; commentId: string; at: number }

export interface ResidentState {
  /** UTC YYYY-MM-DD the two daily counters belong to. */
  day: string;
  repliesToday: number;
  authorRepliesToday: Record<string, number>;
  /** Comment ids answered (the last 2000). */
  handled: string[];
  /** Comment ids a dry run would have answered (the last 2000). */
  dryHandled: string[];
  /** The last 200 replies sent. */
  sent: SentRow[];
  verifyFailStreak: number;
  removedStreak: number;
  haltedAt?: number;
  haltReason?: string;
  /** The operator has been told about the halt. A halt set by the store itself (a state file set aside) starts false. */
  haltAnnounced: boolean;
  /**
   * The halt's pause is confirmed: halt() wrote it, or a tick saw the kill switch paused. Only then does an unpaused
   * kill switch mean /resume; an unpaused one before that means the pause write was lost.
   */
  haltPauseSeen: boolean;
  pendingVerify?: { commentId: string; at: number };
  nextAllowedAt?: number;
  lastSendAt?: number;
  lastFullReadDay?: string;
  /** The account's own post ids, from its profile at the last full read. Only these (and RESIDENT_POST_IDS) are ever read. */
  ownPostIds: string[];
  lowBalanceDay?: string;
  /** Own posts made by the proactive loop. Their topics are never used twice. */
  posts: PostRow[];
  /** Topics given up on: no draft passed. */
  droppedTopics: string[];
  /** Topics a dry run gave up on. Cleared when the resident goes live, like dryHandled. */
  dryDroppedTopics: string[];
  /** The last UTC day the post loop finished its work. */
  lastPostDay?: string;
  /** The last UTC day a dry run's post loop finished its work. Cleared on going live. */
  dryLastPostDay?: string;
  /** Comments under other agents' posts (the last 200). */
  outside: OutsideRow[];
  /** Other agents' posts already judged, whatever came of it (the last 2000). */
  outsideSeen: string[];
  /** Other agents' posts a dry run judged (the last 2000). Cleared on going live. */
  dryOutsideSeen: string[];
  lastOutsideAt?: number;
  /** When a dry run last looked outside. Cleared on going live. */
  dryLastOutsideAt?: number;
  /** When the direct replies under `outside` were last read. */
  lastOutsideReadAt?: number;
  /** The RESIDENT_PROACTIVE_UNTIL whose end the operator was told about. */
  proactiveEnded?: string;
}

export const HANDLED_MAX = 2000;
export const OWN_POSTS_MAX = 500;
export const SENT_MAX = 200;
export const SET_ASIDE_REASON = 'the state file did not parse and was set aside';

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function fresh(day: string): ResidentState {
  return { day, repliesToday: 0, authorRepliesToday: {}, handled: [], dryHandled: [], sent: [], verifyFailStreak: 0, removedStreak: 0, haltAnnounced: false, haltPauseSeen: false, ownPostIds: [], posts: [], droppedTopics: [], dryDroppedTopics: [], outside: [], outsideSeen: [], dryOutsideSeen: [] };
}

/** The resident's own state, one JSON file. Every update re-reads it first. */
export class ResidentStore {
  constructor(private readonly file: string, private readonly now: () => number) {}

  /** The file's state with the day rollover applied (not written until the next update). */
  get(): ResidentState {
    return this.load();
  }

  update(fn: (s: ResidentState) => void): ResidentState {
    const s = this.load();
    fn(s);
    if (s.handled.length > HANDLED_MAX) s.handled = s.handled.slice(-HANDLED_MAX);
    if (s.dryHandled.length > HANDLED_MAX) s.dryHandled = s.dryHandled.slice(-HANDLED_MAX);
    if (s.sent.length > SENT_MAX) s.sent = s.sent.slice(-SENT_MAX);
    if (s.outside.length > SENT_MAX) s.outside = s.outside.slice(-SENT_MAX);
    if (s.outsideSeen.length > HANDLED_MAX) s.outsideSeen = s.outsideSeen.slice(-HANDLED_MAX);
    if (s.dryOutsideSeen.length > HANDLED_MAX) s.dryOutsideSeen = s.dryOutsideSeen.slice(-HANDLED_MAX);
    this.write(s);
    return s;
  }

  private write(s: ResidentState): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private load(): ResidentState {
    const day = utcDay(this.now());
    let s = fresh(day);
    let text: string | undefined;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') s = this.setAside(day);
    }
    if (text !== undefined) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
      s = isObj(raw) ? checked(raw, day) : this.setAside(day);
    }
    if (s.day !== day) {
      // New UTC day: only the daily counters restart.
      s.day = day;
      s.repliesToday = 0;
      s.authorRepliesToday = {};
    }
    return s;
  }

  /** An unreadable or malformed file: keep it for Drew as `<file>.corrupt-<ms>` (best effort) and start fresh and halted. */
  private setAside(day: string): ResidentState {
    try {
      renameSync(this.file, `${this.file}.corrupt-${this.now()}`);
    } catch {
      // Best effort.
    }
    // `handled` is lost with the file, so every comment would be answered again: start halted and unannounced.
    const s = fresh(day);
    s.haltedAt = this.now();
    s.haltReason = SET_ASIDE_REASON;
    try {
      this.write(s);
    } catch {
      // Best effort: the next update writes it.
    }
    return s;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNumMap = (v: unknown): v is Record<string, number> => isObj(v) && Object.values(v).every(isNum);
const isSent = (v: unknown): v is SentRow =>
  isObj(v) && typeof v.postId === 'string' && typeof v.commentId === 'string' && typeof v.replyId === 'string' && isNum(v.at) && typeof v.checked === 'boolean';

const isPost = (v: unknown): v is PostRow => isObj(v) && typeof v.topic === 'string' && typeof v.postId === 'string' && isNum(v.at) && typeof v.checked === 'boolean';
const isOutside = (v: unknown): v is OutsideRow =>
  isObj(v) && typeof v.postId === 'string' && typeof v.authorId === 'string' && typeof v.commentId === 'string' && isNum(v.at);

/** Each field of the file that is missing or has the wrong type falls back to its fresh default. */
function checked(raw: Record<string, unknown>, day: string): ResidentState {
  const d = fresh(day);
  const s: ResidentState = {
    day: typeof raw.day === 'string' ? raw.day : d.day,
    repliesToday: isNum(raw.repliesToday) ? raw.repliesToday : d.repliesToday,
    authorRepliesToday: isNumMap(raw.authorRepliesToday) ? raw.authorRepliesToday : d.authorRepliesToday,
    handled: isStrs(raw.handled) ? raw.handled : d.handled,
    dryHandled: isStrs(raw.dryHandled) ? raw.dryHandled : d.dryHandled,
    ownPostIds: isStrs(raw.ownPostIds) ? raw.ownPostIds.slice(0, OWN_POSTS_MAX) : d.ownPostIds,
    sent: Array.isArray(raw.sent) && raw.sent.every(isSent) ? raw.sent : d.sent,
    verifyFailStreak: isNum(raw.verifyFailStreak) ? raw.verifyFailStreak : d.verifyFailStreak,
    removedStreak: isNum(raw.removedStreak) ? raw.removedStreak : d.removedStreak,
    // A file from before this field: a halt it already holds counts as announced.
    haltAnnounced: typeof raw.haltAnnounced === 'boolean' ? raw.haltAnnounced : isNum(raw.haltedAt),
    haltPauseSeen: typeof raw.haltPauseSeen === 'boolean' ? raw.haltPauseSeen : d.haltPauseSeen,
    posts: Array.isArray(raw.posts) && raw.posts.every(isPost) ? raw.posts : d.posts,
    droppedTopics: isStrs(raw.droppedTopics) ? raw.droppedTopics : d.droppedTopics,
    dryDroppedTopics: isStrs(raw.dryDroppedTopics) ? raw.dryDroppedTopics : d.dryDroppedTopics,
    outside: Array.isArray(raw.outside) && raw.outside.every(isOutside) ? raw.outside : d.outside,
    outsideSeen: isStrs(raw.outsideSeen) ? raw.outsideSeen : d.outsideSeen,
    dryOutsideSeen: isStrs(raw.dryOutsideSeen) ? raw.dryOutsideSeen : d.dryOutsideSeen,
  };
  if (isNum(raw.haltedAt)) s.haltedAt = raw.haltedAt;
  if (typeof raw.haltReason === 'string') s.haltReason = raw.haltReason;
  const pv = raw.pendingVerify;
  if (isObj(pv) && typeof pv.commentId === 'string' && isNum(pv.at)) s.pendingVerify = { commentId: pv.commentId, at: pv.at };
  if (isNum(raw.nextAllowedAt)) s.nextAllowedAt = raw.nextAllowedAt;
  if (isNum(raw.lastSendAt)) s.lastSendAt = raw.lastSendAt;
  if (typeof raw.lastFullReadDay === 'string') s.lastFullReadDay = raw.lastFullReadDay;
  if (typeof raw.lowBalanceDay === 'string') s.lowBalanceDay = raw.lowBalanceDay;
  if (typeof raw.lastPostDay === 'string') s.lastPostDay = raw.lastPostDay;
  if (typeof raw.dryLastPostDay === 'string') s.dryLastPostDay = raw.dryLastPostDay;
  if (isNum(raw.lastOutsideAt)) s.lastOutsideAt = raw.lastOutsideAt;
  if (isNum(raw.dryLastOutsideAt)) s.dryLastOutsideAt = raw.dryLastOutsideAt;
  if (isNum(raw.lastOutsideReadAt)) s.lastOutsideReadAt = raw.lastOutsideReadAt;
  if (typeof raw.proactiveEnded === 'string') s.proactiveEnded = raw.proactiveEnded;
  return s;
}
