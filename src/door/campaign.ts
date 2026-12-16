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
  return (e: RequestEntry) => {
    next(e);
    const d = e.t.slice(0, 10);
    if (d !== day) {
      day = d;
      seen = new Set();
    }
    // Only a visit that actually landed counts: a failed answer never sent the reader on,
    // and marking the visitor seen would attribute a later rent to a link that never worked.
    if (e.p === CAMPAIGN_PATH && e.m === 'GET' && e.s >= 200 && e.s < 400) {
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
