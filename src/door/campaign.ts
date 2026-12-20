import { appendFileSync } from 'node:fs';
import type { RequestEntry, RequestSink } from './reqlog.js';

/** The address Moltbook text links to, and the page it sends a reader on to. */
export const CAMPAIGN_PATH = '/moltbook';
export const CAMPAIGN_TARGET = '/agents';

/** What a visitor who came through the link did later the same UTC day. Holds no visitor code, user agent or id. */
export interface CampaignRow { t: string; what: 'visit' | 'rent' | 'grant' }

/**
 * Wraps the request sink. The request log rolls over in days, so the few rows that say whether the link leads to
 * anything are kept in a file of their own. A visitor is told apart by the log's own daily code, held in memory only:
 * one who comes back another day, or from another address, is not matched.
 */
export function campaignSink(next: RequestSink, write: (r: CampaignRow) => void): RequestSink {
  // Seen codes per UTC day, for the newest day seen and the one before it: an entry can finish (or the
  // clock can step) across midnight, so a late entry from yesterday must not wipe today's codes, lose
  // its own rent, or count its visit twice. Older days are dropped, and an entry older than the window
  // is not attributed at all rather than counted again.
  const seenByDay = new Map<string, Set<string>>();
  let newestDay = '';
  return (e: RequestEntry) => {
    next(e);
    const d = e.t.slice(0, 10);
    const dayBefore = (day: string): string => {
      const ms = Date.parse(day);
      return Number.isFinite(ms) ? new Date(ms - 86_400_000).toISOString().slice(0, 10) : day;
    };
    if (d > newestDay) {
      newestDay = d;
      const keepFrom = dayBefore(d);
      for (const day of seenByDay.keys()) if (day < keepFrom) seenByDay.delete(day);
    } else if (newestDay && d < dayBefore(newestDay)) {
      return;
    }
    let seen = seenByDay.get(d);
    if (!seen) {
      seen = new Set();
      seenByDay.set(d, seen);
    }
    if (e.p === CAMPAIGN_PATH && e.m === 'GET') {
      if (e.v !== undefined) {
        if (seen.has(e.v)) return;
        seen.add(e.v);
      }
      return write({ t: e.t, what: 'visit' });
    }
    if (e.v === undefined || !seen.has(e.v) || e.m !== 'POST' || e.s < 200 || e.s >= 300) return;
    if (e.p === '/v1/rent' && e.paid) write({ t: e.t, what: 'rent' });
    else if (e.p === '/v1/grants') write({ t: e.t, what: 'grant' });
  };
}

export const campaignFile = (file: string) => (r: CampaignRow): void => appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o600 });
