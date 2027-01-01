// The ticks that were under way when this program was killed.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorReason } from '../redact.js';
import { TickRanges, type TickId } from '../tick-ranges.js';

const AMOUNT = /^\d+$/;

/** The totals by channel that a file has. None if there is no such file. Throws when it does not read. */
function totalsIn(file: string, of: (v: Record<string, unknown>) => unknown): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  return Object.fromEntries(Object.entries(of(JSON.parse(text) as Record<string, unknown>) ?? {}).filter((it): it is [string, string] => typeof it[1] === 'string' && AMOUNT.test(it[1])));
}

const notKept = (host: string, e: unknown): void => console.error(`charter-keys: how a tick at host ${host} ended that was cut off is not kept, so its price may be missing from the door's books: ${errorReason(e)}`);

/** Tells of each tick of a host that is spent beyond what is booked. */
function keepCutOff(dir: string, keep: (tick: TickId, cost: bigint, booked: bigint) => void, host: string): void {
  const file = join(dir, 'booked.json');
  // Without it nothing was signed since the door books this way.
  if (!existsSync(file)) return;
  const [channels, sent] = [totalsIn(file, (v) => v.channels), totalsIn(file, (v) => v.sent)];
  const ofTicks = (JSON.parse(readFileSync(file, 'utf8')) as { ticks?: Record<string, { index: number; amount: string }> }).ticks ?? {};
  const unanswered = totalsIn(join(dir, 'unanswered.json'), (v) => v);
  const ranges = new TickRanges(join(dir, 'ticks.json'));
  const spent = new Map<string, TickId>();
  for (const channel of new Set([...Object.keys(sent), ...ranges.tops().keys()])) {
    const charged = totalsIn(join(dir, 'client', `${channel}.json`), (v) => ({ charged: v.chargedCumulativeAmount })).charged;
    const upTo = [sent[channel], unanswered[channel], charged].reduce((most, n) => (BigInt(n ?? 0) > most ? BigInt(n ?? 0) : most), 0n);
    const from = BigInt(channels[channel] ?? 0);
    const ticks = ranges.signedOn(channel).filter(([, parts]) => parts.some(([a, b]) => a < upTo && b > from));
    for (const [tick] of ticks) spent.set(`${tick.lease}:${tick.index}`, tick);
    if (BigInt(sent[channel] ?? 0) > from && ticks.length === 0) console.error(`charter-keys: no tick is known for a payment at host ${host} that was cut off, so its price is missing from the door's books`);
  }
  for (const tick of spent.values()) {
    const signed = [...ranges.partsOf(tick).values()].flat().reduce((sum, [a, b]) => sum + b - a, 0n);
    const had = Object.hasOwn(ofTicks, tick.lease) ? ofTicks[tick.lease]! : undefined;
    const booked = had?.index === tick.index ? BigInt(had.amount) : 0n;
    if (signed <= booked) continue;
    try {
      keep(tick, signed - booked, signed);
    } catch (e) {
      // The others are told all the same.
      notKept(host, e);
    }
  }
}

/**
 * A voucher is marked as sent in the `booked.json` of its host before it is signed, and the mark goes when the call ends. A mark that is there at
 * the start is of a call that was cut off: the host may have counted that voucher, and nobody was told. It is noted here in `unanswered.json`, as
 * the payment code does for one that got no answer (`noteUnanswered` in ../pay/payer.ts). Without that the next tick at this host, whatever its
 * lease, would be refused as `unexpected_payment` when the host says that its channel is charged for more than the records have.
 *
 * **Its tick was cut off, and `keep` is told so**: the tick, what it cost and what is booked for it then in all. The tick is the one that the
 * voucher was signed for (`ticks.json`). The same goes for a tick whose charge is in the record of its channel, or that had no answer, and that was not booked:
 * there this program was killed after the call and before it kept how the tick ended. Nobody can tell whether the host counted it, so the full price counts, as
 * for a call that got no answer. `keep` leaves out a tick of which it has an answer.
 *
 * If no tick can be told from the files, that is said, and it is as before: the next tick at the host is paid as usual, nobody is blamed, and the price is in
 * no book of the door.
 *
 * To be called before anything reads the booked totals, which takes the marks away. The marks stay in the file until then, so a stop in here loses nothing, and
 * the next start finds the same.
 */
export function noteCutOff(channelDir: string, keep: (host: string, tick: TickId, cost: bigint, booked: bigint) => void = () => {}): void {
  let hosts: string[];
  try {
    hosts = readdirSync(channelDir).filter((name) => /^[0-9a-f]{64}$/.test(name));
  } catch {
    return;
  }
  for (const host of hosts) {
    const file = join(channelDir, host, 'unanswered.json');
    try {
      keepCutOff(join(channelDir, host), (tick, cost, booked) => keep(host, tick, cost, booked), host);
    } catch (e) {
      notKept(host, e);
    }
    try {
      const sent = Object.entries(totalsIn(join(channelDir, host, 'booked.json'), (v) => v.sent));
      if (sent.length === 0) continue;
      const all = totalsIn(file, (v) => v);
      for (const [channel, max] of sent) if (BigInt(max) > BigInt(all[channel] ?? 0)) all[channel] = max;
      writeFileSync(`${file}.tmp`, JSON.stringify(all), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      console.error(`charter-keys: a payment that was cut off is not noted, so the next tick at host ${host} may be refused once: ${errorReason(e)}`);
    }
  }
}
