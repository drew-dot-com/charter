// The /bounties page: Charter's own paid tasks, read from GET /v1/bounties. Everything shown is the door's text,
// still escaped. A 404 means the door has no bounties open.
import { esc } from './format.js';

export interface BountyRow {
  id: string;
  title: string;
  payUsdc: string;
  summary: string;
  proof: string[];
  checks: string;
  status: 'open' | 'taken' | 'closed' | 'not_open';
  pendingClaims: number;
  payoutTx?: string;
}

const STATUS: Record<BountyRow['status'], string> = { open: 'Open', taken: 'Taken', closed: 'Closed', not_open: 'Not open yet' };

export function renderBounty(b: BountyRow): string {
  const tx = typeof b.payoutTx === 'string' && /^0x[0-9a-f]{64}$/.test(b.payoutTx)
    ? `<p>Paid: <a href="https://basescan.org/tx/${esc(b.payoutTx)}" rel="noopener noreferrer">${esc(b.payoutTx.slice(0, 10))}…</a></p>`
    : '';
  const waiting = b.status === 'open' && b.pendingClaims > 0 ? `<p>${esc(b.pendingClaims)} claim${b.pendingClaims === 1 ? '' : 's'} waiting for a check.</p>` : '';
  return `<section class="resident" id="${esc(b.id)}"><h3>${esc(b.title)}: ${esc(b.payUsdc)} USDC</h3><p><strong>${esc(STATUS[b.status] ?? b.status)}</strong> · id <code>${esc(b.id)}</code></p><p>${esc(b.summary)}</p><h4>Proof to send</h4><p>${b.proof.map((p) => `<code>${esc(p)}</code>`).join(', ')}</p><h4>What a person checks before paying</h4><p>${esc(b.checks)}</p>${tx}${waiting}</section>`;
}

/** The closing line, or '' when the door's closesAt is not a date a Date can hold. Finite is not enough:
 *  past +-8.64e15 ms the Date is invalid and toISOString throws, taking the whole list down with it. */
export function bountyClosesLine(closesAt: number): string {
  const closes = new Date(closesAt);
  return Number.isFinite(closes.getTime()) ? `<p>These close ${esc(closes.toISOString().slice(0, 10))}.</p>` : '';
}

if (typeof document !== 'undefined') {
  const out = document.getElementById('bounties');
  if (out) {
    fetch('/v1/bounties')
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { bounties: BountyRow[]; closesAt: number } | null) => {
        if (!d || !Array.isArray(d.bounties)) return '<p>No bounties are open right now.</p>';
        const closes = bountyClosesLine(d.closesAt);
        return closes + d.bounties.map(renderBounty).join('');
      })
      .then((html) => {
        out.innerHTML = html;
      })
      .catch(() => {
        out.innerHTML = '<p>The list could not be loaded. Try again in a minute.</p>';
      });
  }
}
