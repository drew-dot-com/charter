import type { OfferLite } from '../social/facts.js';
import { tell } from '../social/publish.js';
import type { Telegram } from '../social/telegram.js';
import type { ResidentConfig } from './config.js';
import type { ResidentStore } from './store.js';

/** Hourly. */
export const BALANCE_TICK_MS = 3_600_000;
/** Tell Drew when the wallet holds less than this many hours of rent. */
export const LOW_BALANCE_HOURS = 72n;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface BalanceDeps {
  cfg: ResidentConfig;
  store: ResidentStore;
  tg: Telegram;
  offers: () => Promise<OfferLite[]>;
  /** USDC in micro units held by the address. */
  readUsdc: (address: string) => Promise<bigint>;
  now: () => number;
}

/**
 * Tells Drew, once per UTC day, when the wallet holds under LOW_BALANCE_HOURS of the cheapest home's rent.
 * No wallet address, no home offer, or an offers or balance read that throws: nothing happens (the loop's next hour tries again).
 */
export async function balanceTick(deps: BalanceDeps): Promise<void> {
  const address = deps.cfg.walletAddress;
  if (!address) return;
  const today = utcDay(deps.now());
  if (deps.store.get().lowBalanceDay === today) return;

  let offers: OfferLite[];
  try {
    offers = await deps.offers();
  } catch {
    return;
  }
  // A tick is an hour only at a 3600 s interval (an offer's interval may be a minute or a day), so the
  // cheapest home is the cheapest per hour, not per tick: compare price * 3600 / interval exactly.
  const homes = offers
    .filter((o) => o.home && /^\d+$/.test(o.tickPrice) && BigInt(o.tickPrice) > 0n && Number.isSafeInteger(o.intervalSeconds) && o.intervalSeconds > 0)
    .map((o) => ({ price: BigInt(o.tickPrice), interval: BigInt(o.intervalSeconds) }));
  if (!homes.length) return;
  const cheapest = homes.reduce((a, b) => (a.price * b.interval <= b.price * a.interval ? a : b));

  let balance: bigint;
  try {
    balance = await deps.readUsdc(address);
  } catch {
    return;
  }
  // Under LOW_BALANCE_HOURS of rent: balance / price ticks, each interval seconds long.
  if (balance * cheapest.interval >= cheapest.price * 3600n * LOW_BALANCE_HOURS) return;
  const hours = (balance * cheapest.interval) / (cheapest.price * 3600n);

  deps.store.update((s) => void (s.lowBalanceDay = today));
  await tell(deps.tg, `charterresident wallet is low: about ${hours} hours of rent left at the cheapest home price. Fund ${address} with USDC on Base.`);
}
