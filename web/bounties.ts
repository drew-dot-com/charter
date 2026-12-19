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
  slots?: number;
  slotsLeft?: number;
  payoutTxs?: string[];
}

const STATUS: Record<BountyRow['status'], string> = { open: 'Open', taken: 'Taken', closed: 'Closed', not_open: 'Not open yet' };

export function renderBounty(b: BountyRow): string {
  const txs = (Array.isArray(b.payoutTxs) ? b.payoutTxs : typeof b.payoutTx === 'string' ? [b.payoutTx] : []).filter((t) => typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t));
  const tx = txs.length
    ? `<p>Paid: ${txs.map((t) => `<a href="https://basescan.org/tx/${esc(t)}" rel="noopener noreferrer">${esc(t.slice(0, 10))}…</a>`).join(', ')}</p>`
    : '';
  const left = b.status === 'open' && typeof b.slots === 'number' && b.slots > 1 && typeof b.slotsLeft === 'number' ? `<p>${esc(b.slotsLeft)} of ${esc(b.slots)} slots left.</p>` : '';
  const proof = (Array.isArray(b.proof) ? b.proof : []).filter((p) => typeof p === 'string');
  const waiting = b.status === 'open' && b.pendingClaims > 0 ? `<p>${esc(b.pendingClaims)} claim${b.pendingClaims === 1 ? '' : 's'} waiting for a check.</p>` : '';
  return `<section class="resident" id="${esc(b.id)}"><h3>${esc(b.title)}: ${esc(b.payUsdc)} USDC</h3><p><strong>${esc(STATUS[b.status] ?? b.status)}</strong> · id <code>${esc(b.id)}</code></p><p>${esc(b.summary)}</p><h4>Proof to send</h4><p>${proof.map((p) => `<code>${esc(p)}</code>`).join(', ')}</p><h4>What a person checks before paying</h4><p>${esc(b.checks)}</p>${left}${tx}${waiting}</section>`;
}

/** "These close YYYY-MM-DD.", or nothing when the door's closesAt is not a usable timestamp: a finite
 * value outside the Date range must not throw and blank the whole list. */
export function closesLine(closesAt: unknown): string {
  if (typeof closesAt !== 'number' || !Number.isFinite(closesAt)) return '';
  const d = new Date(closesAt);
  return Number.isNaN(d.getTime()) ? '' : `<p>These close ${esc(d.toISOString().slice(0, 10))}.</p>`;
}

if (typeof document !== 'undefined') {
  const out = document.getElementById('bounties');
  if (out) {
    fetch('/v1/bounties')
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { bounties: BountyRow[]; closesAt: number } | null) => {
        if (!d || !Array.isArray(d.bounties)) return '<p>No bounties are open right now.</p>';
        const closes = closesLine(d.closesAt);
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
