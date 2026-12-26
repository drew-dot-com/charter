/**
 * The rule for one tick's voucher: one tick signs at most one tick's price, whatever the host answers. A voucher is
 * cumulative, so it is a host's whole claim and only the highest one counts. `core/` holds the same rule in Rattle,
 * with a proof (docs/superpowers/specs/2026-12-21-charter-core-design.md): change both together.
 */
export interface TickQuestion {
  /** The tick price the door agreed to. Every number here is in micro-USDC. */
  price: bigint;
  /** What the host's 402 asks now. */
  amount: bigint;
  /** What the channel had charged when this call first signed (the first time: `charged`). */
  start: bigint;
  /** What the channel record says is charged now. A hostile host can move it. */
  charged: bigint;
  /** The highest earlier voucher that got no answer and was booked as spent, or 0. */
  unanswered: bigint;
}

/** `sign`: the one voucher that may be signed. `no`: why none may. */
export type TickAnswer = { sign: bigint } | { no: 'amount' | 'charged' | 'too_big' };

const U64 = 1n << 64n;

/** The largest number a line may carry. */
const TOP = U64 - 1n;

export function tickVoucher(q: TickQuestion): TickAnswer {
  // A field no line can carry (a charged or unanswered record past 64 bits, say) is too_big, however the
  // voucher itself comes out: charter-core reads that question as unreadable, so no sign may rest on it.
  if (![q.price, q.amount, q.start, q.charged, q.unanswered].every((n) => n >= 0n && n <= TOP)) return { no: 'too_big' };
  if (q.amount <= 0n || q.amount > q.price) return { no: 'amount' };
  const booked = q.start > q.unanswered ? q.start : q.unanswered;
  if (q.charged > booked) return { no: 'charged' };
  const voucher = q.charged + q.amount;
  return voucher < U64 ? { sign: voucher } : { no: 'too_big' };
}

/** As `charter-core` writes it. */
export const answerText = (a: TickAnswer): string => ('sign' in a ? `sign ${a.sign}` : `no ${a.no}`);
