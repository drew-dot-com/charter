import type { OfferLite } from '../social/facts.js';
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
 * No wallet address, no home offer, an offers or balance read that throws, or a Telegram send that fails: nothing is marked (the loop's next hour tries again).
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
  // A tick is an hour only at a 3600 s interval, so homes are priced per hour, not per
  // tick: a cheap short tick can cost more per hour than a dearer hourly one.
  const homes = offers.filter(
    (o) => o.home && /^\d+$/.test(o.tickPrice) && BigInt(o.tickPrice) > 0n && Number.isSafeInteger(o.intervalSeconds) && o.intervalSeconds > 0,
  );
  if (!homes.length) return;
  const cheapest = homes.reduce((a, b) =>
    BigInt(a.tickPrice) * BigInt(b.intervalSeconds) <= BigInt(b.tickPrice) * BigInt(a.intervalSeconds) ? a : b,
  );
  const price = BigInt(cheapest.tickPrice);
  const interval = BigInt(cheapest.intervalSeconds);

  let balance: bigint;
  try {
    balance = await deps.readUsdc(address);
  } catch {
    return;
  }
  if (balance * interval >= price * 3600n * LOW_BALANCE_HOURS) return;

  try {
    await deps.tg.send(`charterresident wallet is low: about ${(balance * interval) / (price * 3600n)} hours of rent left at the cheapest home price. Fund ${address} with USDC on Base.`);
  } catch {
    return; // Not marked told: the next hourly tick retries, so a Telegram outage cannot burn the day.
  }
  deps.store.update((s) => void (s.lowBalanceDay = today));
}
