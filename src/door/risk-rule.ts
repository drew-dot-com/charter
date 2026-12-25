/**
 * What the door has at risk in its hosts' channels, as charter-core answers it (kind 11: core/src/rules/risk.rt,
 * core/specs/Risk.antt). Every number is in micro-USDC. The two totals that kind 3 weighs against the deposit caps
 * (`locked` and `tier` in src/door/deposit-rule.ts) are asked of it before a deposit.
 */

/** One host, as the door's records have it. */
export interface HostRisk {
  /** What the door deposited in its channels and has not withdrawn (the capital book). */
  deposited: bigint;
  /** What it has charged. */
  charged: bigint;
}

/** Kind 11's question for one deposit: the hosts, and the two totals that kind 3 is sent. */
export interface RiskQuestion {
  host: HostRisk;
  /** Every host of its standing, itself included. */
  standing: readonly HostRisk[];
  locked: bigint;
  tier: bigint;
}

/** At risk with one host: what was deposited less what it has charged, and never less than nothing. */
export const atRisk = (h: HostRisk): bigint => (h.deposited > h.charged ? h.deposited - h.charged : 0n);

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

const fits = (...ns: bigint[]): boolean => ns.every((n) => n >= 0n && n <= TOP);

export type RiskAnswer = { risk: bigint } | { no: 'too_big' };

/** Kind 11: `before` (the hosts counted already) and what is at risk with each of `hosts`. */
export function riskVerdict(before: bigint, hosts: readonly HostRisk[]): RiskAnswer {
  // Every number on the line must fit it, not only the total: a host deposited and charged
  // 2^64 alike nets to nothing here, but no line can carry either number to charter-core.
  if (!fits(before, ...hosts.flatMap((h) => [h.deposited, h.charged]))) return { no: 'too_big' };
  const total = hosts.reduce((sum, h) => sum + atRisk(h), before);
  return total > TOP ? { no: 'too_big' } : { risk: total };
}

/** The answer as charter-core writes it, after its kind and id: `risk 487000`, `no too_big`. */
export const riskAnswerText = (a: RiskAnswer): string => ('risk' in a ? `risk ${a.risk}` : `no ${a.no}`);

/** A question's fields, in the order of its line: `<before> <deposited1> <charged1> ...`. */
export const riskFields = (before: bigint, hosts: readonly HostRisk[]): bigint[] => [before, ...hosts.flatMap((h) => [h.deposited, h.charged])];

/** The hosts in one line at most: with every number at its 20 digits a line of 11 is 506 bytes, under the 512 it may have. */
export const HOSTS_PER_LINE = 11;

/**
 * The lines to ask for one deposit, each with the answer it must get: the host alone, then its standing in pieces, each on
 * top of the total before it. The host's answer and the last piece's must be the very totals that kind 3 is sent.
 */
export function riskAsks(q: RiskQuestion): Array<{ fields: bigint[]; ours: string }> {
  const asks = [{ fields: riskFields(0n, [q.host]), ours: riskAnswerText({ risk: q.locked }) }];
  let before = 0n;
  for (let i = 0; i === 0 || i < q.standing.length; i += HOSTS_PER_LINE) {
    const piece = q.standing.slice(i, i + HOSTS_PER_LINE);
    const total = piece.reduce((sum, h) => sum + atRisk(h), before);
    const last = i + HOSTS_PER_LINE >= q.standing.length;
    asks.push({ fields: riskFields(before, piece), ours: riskAnswerText({ risk: last ? q.tier : total }) });
    before = total;
  }
  return asks;
}
