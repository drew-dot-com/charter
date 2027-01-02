// The offers the door lists: each listed host's own `GET /v1/offer`, kept fresh.
import { HOME_IMAGES } from '../images.js';
import { FIRST_TICK_GRACE_MS } from '../lease.js';
import { MAX_INTERVAL_SECONDS, offerFromJson } from '../offer.js';
import type { Offer } from '../types.js';
import { hostIdOf, normalizeHostUrl, type HostRegistry } from './hosts.js';

/** A listed host's offer is fetched again once it is this old. */
export const OFFER_REFRESH_MS = 60_000;
/** A host whose offer cannot be fetched keeps its last one this long after it was fetched, then is not listed. */
export const OFFER_KEEP_MS = 10 * 60_000;
/** A listed host's tick is one hour: the door prices a tick as an hour everywhere (README). */
export const LISTED_INTERVAL_SECONDS = 3600;
/** A listed host enforces FIRST_TICK_GRACE_MS (90 s), so advertising a longer grace misleads the renter. */
export const LISTED_MAX_FIRST_TICK_GRACE_SECONDS = FIRST_TICK_GRACE_MS / 1000;

/** The longest `id` of an offer, and the longest name in its `images`, in bytes of UTF-8: a name with a registry and a digest fits. */
export const MAX_OFFER_NAME_BYTES = 128;
/** The most `images` an offer may name. */
export const MAX_OFFER_IMAGES = 16;
/** An offer's tick costs less than this (micro-USDC): 18 digits. What a host may charge is far lower and is judged elsewhere. */
const TICK_PRICE_END = 10n ** 18n;

/** Why the door refuses a host's offer. */
export type OfferRefusal = `status_${number}` | 'pay_to' | 'unparseable' | 'url_mismatch' | 'open_price' | 'status_price' | 'interval' | 'first_tick_grace' | 'id' | 'images' | 'tick_price' | 'home_image';

const isShort = (name: string): boolean => Buffer.byteLength(name) <= MAX_OFFER_NAME_BYTES;

/**
 * A host's offer from `GET {url}/v1/offer`, where `url` is the host's normalized URL, or why it is refused: a
 * non-200 answer, a payTo that is not an address, one that does not parse, one that names another host (its
 * `url` or `hostId`), one that prices an open or a status read (the door pays ticks only), one whose tick
 * is not one hour (the door prices a tick as an hour everywhere, so a shorter tick is not a cheaper hour), or
 * one whose `id`, `images` or tick price is longer than the door keeps, or one whose home promise and home
 * image disagree: a `home` block with no home image to run it on, or a home image listed with no `home`
 * block (no slots, disk or retention) behind it.
 * Throws when the fetch does.
 */
export async function checkHostOffer(url: string, f: typeof fetch): Promise<Offer | { refused: OfferRefusal }> {
  const res = await f(`${url}/v1/offer`, { headers: { accept: 'application/json' } });
  const text = await res.text();
  if (res.status !== 200) return { refused: `status_${res.status}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { refused: 'unparseable' };
  }
  const payTo = (raw as { payTo?: unknown } | null)?.payTo;
  if (typeof payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(payTo)) return { refused: 'pay_to' };
  // Named before the parse so the refusal says why: an interval past a day would stretch the door's
  // claim idle window (twice the longest lease interval) without bound.
  const interval = (raw as { intervalSeconds?: unknown } | null)?.intervalSeconds;
  if (typeof interval === 'number' && interval > MAX_INTERVAL_SECONDS) return { refused: 'interval' };
  const o = offerFromJson(text);
  if (!o) return { refused: 'unparseable' };
  if (normalizeHostUrl(o.url) !== url || o.hostId !== hostIdOf(url)) return { refused: 'url_mismatch' };
  if (o.openPrice !== 0n) return { refused: 'open_price' };
  if (o.statusPrice !== 0n) return { refused: 'status_price' };
  if (o.intervalSeconds !== LISTED_INTERVAL_SECONDS) return { refused: 'interval' };
  if (o.firstTickGraceSeconds > LISTED_MAX_FIRST_TICK_GRACE_SECONDS) return { refused: 'first_tick_grace' };
  if (!isShort(o.id)) return { refused: 'id' };
  if (o.images.length > MAX_OFFER_IMAGES || !o.images.every(isShort)) return { refused: 'images' };
  if (o.tickPrice >= TICK_PRICE_END) return { refused: 'tick_price' };
  // A home block and a home image are one promise: the block advertises slots, disk and retention, the image
  // is what a home lease runs. Either alone advertises a home no lease can open (a host's own config refuses
  // a home image with CHARTER_MAX_HOMES 0, and sets the block whenever homes are allowed), so refuse both.
  // A block with slots <= 0 never reaches here: offerFromJson takes only a positive slot count, so such an
  // offer is already refused 'unparseable' above.
  if (!!o.home !== o.images.some((i) => HOME_IMAGES.includes(i))) return { refused: 'home_image' };
  return o;
}

/** checkHostOffer, with every refusal as 'bad_offer'. */
export async function fetchHostOffer(url: string, f: typeof fetch): Promise<Offer | 'bad_offer'> {
  const o = await checkHostOffer(url, f);
  return 'refused' in o ? 'bad_offer' : o;
}

/**
 * The door's `offers()`: the offer of every listed host, fetched again once it is OFFER_REFRESH_MS old. A host
 * that fails to answer (or answers a bad offer) is not tried again for OFFER_REFRESH_MS, so a dark host does not
 * slow every call; it keeps its last offer until that is OFFER_KEEP_MS old, and is left out after that until it
 * answers again.
 */
export function listedOffers(d: {
  registry: HostRegistry;
  fetchOffer: (url: string) => Promise<Offer | 'bad_offer'>;
  now: () => number;
}): () => Promise<Offer[]> {
  /** When each host's last fetch failed (epoch ms). */
  const failedAt = new Map<string, number>();
  return async () => {
    const offers = await Promise.all(
      d.registry.listed().map(async (r): Promise<Offer | undefined> => {
        const age = r.offer && r.offerFetchedAt !== undefined ? d.now() - r.offerFetchedAt : Infinity;
        const kept = age < OFFER_KEEP_MS ? r.offer : undefined;
        if (age < OFFER_REFRESH_MS) return r.offer;
        const failed = failedAt.get(r.hostId);
        if (failed !== undefined && d.now() - failed < OFFER_REFRESH_MS) return kept;
        let o: Offer | 'bad_offer';
        try {
          o = await d.fetchOffer(r.url);
        } catch {
          o = 'bad_offer';
        }
        if (o !== 'bad_offer') {
          failedAt.delete(r.hostId);
          d.registry.setOffer(r.hostId, o, d.now());
          return o;
        }
        failedAt.set(r.hostId, d.now());
        return kept;
      }),
    );
    return offers.filter((o): o is Offer => o !== undefined);
  };
}
