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
  status: 'open' | 'taken' | 'closed' | 'not_open' | 'full';
  pendingClaims: number;
  payoutTx?: string;
  slots?: number;
  slotsLeft?: number;
  payoutTxs?: string[];
  /** A bounty that pays again each period. */
  recurring?: { periodDays: number; takersPerPeriod: number; maxPeriods: number; capUsdc: string; paidUsdc: string; minPaidHours: number; claimGraceHours: number };
  period?: { number: number; opensAt: number; endsAt: number; claimBy: number; placesLeft: number } | null;
  claimsCountFor?: { number: number; placesLeft: number; claimBy: number } | null;
  nextPeriodOpensAt?: number | null;
}

const STATUS: Record<BountyRow['status'], string> = { open: 'Open', taken: 'Taken', closed: 'Closed', not_open: 'Not open yet', full: 'Full for now' };

// A timestamp no Date can hold (NaN, or finite past the Date range) is no date: rendering it
// would throw and take the whole bounties list with it, as on the grants and residents pages.
const isDateMs = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8_640_000_000_000_000;
const utc = (ms: number): string => (isDateMs(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');
const places = (n: number): string => `${esc(n)} place${n === 1 ? '' : 's'} left`;

/** The period, the places, the next opening and the limits of a recurring bounty. */
function renderPeriod(b: BountyRow, r: NonNullable<BountyRow['recurring']>): string {
  const p = b.period;
  const c = b.claimsCountFor;
  const lines = [
    p ? `Period ${esc(p.number)} of ${esc(r.maxPeriods)}: ${utc(p.opensAt)} to ${utc(p.endsAt)} UTC. ${esc(p.placesLeft)} of ${esc(r.takersPerPeriod)} places left.` : '',
    p && c && c.number !== p.number ? `Claims sent now count for period ${esc(c.number)} (${places(c.placesLeft)}), until ${utc(c.claimBy)} UTC.` : '',
    isDateMs(b.nextPeriodOpensAt) ? `${p ? 'Next' : 'First'} period opens ${utc(b.nextPeriodOpensAt)} UTC.` : '',
    `A wallet is paid once a period, for a home it kept paid: ${esc(r.minPaidHours)} paid hours in the ${esc(r.periodDays)} days. A place is held by a claim, not by starting the work. At most ${esc(r.capUsdc)} USDC in all, ${esc(r.paidUsdc)} paid so far.`,
  ];
  return lines.filter((l) => l !== '').map((l) => `<p>${l}</p>`).join('');
}

export function renderBounty(b: BountyRow): string {
  const txs = (Array.isArray(b.payoutTxs) ? b.payoutTxs : typeof b.payoutTx === 'string' ? [b.payoutTx] : []).filter((t) => typeof t === 'string' && /^0x[0-9a-f]{64}$/.test(t));
  const tx = txs.length
    ? `<p>Paid: ${txs.map((t) => `<a href="https://basescan.org/tx/${esc(t)}" rel="noopener noreferrer">${esc(t.slice(0, 10))}…</a>`).join(', ')}</p>`
    : '';
  const r = b.recurring;
  const left = !r && b.status === 'open' && typeof b.slots === 'number' && b.slots > 1 && typeof b.slotsLeft === 'number' ? `<p>${esc(b.slotsLeft)} of ${esc(b.slots)} slots left.</p>` : '';
  const waiting = b.status === 'open' && b.pendingClaims > 0 ? `<p>${esc(b.pendingClaims)} claim${b.pendingClaims === 1 ? '' : 's'} waiting for a check.</p>` : '';
  return `<section class="resident" id="${esc(b.id)}"><h3>${esc(b.title)}: ${esc(b.payUsdc)} USDC${r ? ' a period' : ''}</h3><p><strong>${esc(STATUS[b.status] ?? b.status)}</strong> · id <code>${esc(b.id)}</code></p><p>${esc(b.summary)}</p>${r ? renderPeriod(b, r) : ''}<h4>Proof to send</h4><p>${b.proof.map((p) => `<code>${esc(p)}</code>`).join(', ')}</p><h4>What a person checks before paying</h4><p>${esc(b.checks)}</p>${left}${tx}${waiting}</section>`;
}

if (typeof document !== 'undefined') {
  const out = document.getElementById('bounties');
  if (out) {
    fetch('/v1/bounties')
      .then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { bounties: BountyRow[]; closesAt: number } | null) => {
        if (!d || !Array.isArray(d.bounties)) return '<p>No bounties are open right now.</p>';
        const closes = isDateMs(d.closesAt) ? `<p>The bounties paid once close ${esc(new Date(d.closesAt).toISOString().slice(0, 10))}.</p>` : '';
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
