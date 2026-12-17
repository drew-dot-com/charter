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
  let day = '';
  let seen = new Set<string>();
  // What each visitor already has a row for today: a visit is one row however often they come back,
  // and a rent or grant is one row however often they do it again that day.
  let acted = new Map<string, Set<CampaignRow['what']>>();
  return (e: RequestEntry) => {
    next(e);
    const d = e.t.slice(0, 10);
    if (d !== day) {
      day = d;
      seen = new Set();
      acted = new Map();
    }
    if (e.p === CAMPAIGN_PATH && e.m === 'GET') {
      if (e.v !== undefined) {
        if (seen.has(e.v)) return;
        seen.add(e.v);
      }
      return write({ t: e.t, what: 'visit' });
    }
    if (e.v === undefined || !seen.has(e.v) || e.m !== 'POST' || e.s < 200 || e.s >= 300) return;
    const what = e.p === '/v1/rent' && e.paid ? 'rent' : e.p === '/v1/grants' ? 'grant' : undefined;
    if (what === undefined || acted.get(e.v)?.has(what)) return;
    write({ t: e.t, what });
    const done = acted.get(e.v) ?? new Set<CampaignRow['what']>();
    done.add(what);
    acted.set(e.v, done);
  };
}

export const campaignFile = (file: string) => (r: CampaignRow): void => appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o600 });
