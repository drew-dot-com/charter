import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offerToJson } from '../offer.js';
import type { Offer } from '../types.js';
import { checkHostOffer, fetchHostOffer, listedOffers, OFFER_KEEP_MS, OFFER_REFRESH_MS } from './host-offers.js';
import { HostRegistry, hostIdOf } from './hosts.js';

const URL_A = 'https://a.example';
const offerOf = (url: string, over: Partial<Offer> = {}): Offer => ({
  id: 'o1', hostId: hostIdOf(url), url, payTo: `0x${'3'.repeat(40)}`, cpu: 1, memoryMiB: 1024, intervalSeconds: 3600,
  firstTickGraceSeconds: 90, tickPrice: 7000n, openPrice: 0n, statusPrice: 0n, images: ['charter-job-fetch'],
  hiddenHost: false, hiddenEgress: false, expiresAt: 9_999_999_999_000, ...over,
});
const answer = (body: string, status = 200): typeof fetch => (async () => new Response(body, { status })) as typeof fetch;

test('fetchHostOffer reads GET {url}/v1/offer and takes only an offer that names this host and pays only ticks', async () => {
  const asked: string[] = [];
  const f = (async (u: string | URL | Request) => (asked.push(String(u)), new Response(offerToJson(offerOf(URL_A))))) as typeof fetch;
  assert.deepEqual(await fetchHostOffer(URL_A, f), offerOf(URL_A));
  assert.deepEqual(asked, [`${URL_A}/v1/offer`]);
  for (const bad of [
    offerToJson(offerOf(URL_A, { url: 'https://b.example' })),
    offerToJson(offerOf(URL_A, { hostId: hostIdOf('https://b.example') })),
    offerToJson(offerOf(URL_A, { openPrice: 1n })),
    offerToJson(offerOf(URL_A, { statusPrice: 1n })),
    offerToJson(offerOf(URL_A, { intervalSeconds: 60 })),
    offerToJson(offerOf(URL_A, { firstTickGraceSeconds: 91 })),
    'not json',
  ]) assert.equal(await fetchHostOffer(URL_A, answer(bad)), 'bad_offer', bad);
  assert.equal(await fetchHostOffer(URL_A, answer(offerToJson(offerOf(URL_A)), 500)), 'bad_offer');
});

/** A tick is one hour everywhere the door prices it (README): a shorter tick is not a cheaper hour. */
test('checkHostOffer refuses an offer whose tick is not one hour', async () => {
  for (const intervalSeconds of [60, 1800, 7200]) {
    assert.deepEqual(
      await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { intervalSeconds })))),
      { refused: 'interval' },
      `intervalSeconds ${intervalSeconds}`,
    );
  }
  assert.deepEqual(await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A)))), offerOf(URL_A));
});

test('checkHostOffer refuses an offer whose firstTickGraceSeconds exceeds 90 s', async () => {
  for (const firstTickGraceSeconds of [91, 3600]) {
    assert.deepEqual(
      await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { firstTickGraceSeconds })))),
      { refused: 'first_tick_grace' },
      `firstTickGraceSeconds ${firstTickGraceSeconds}`,
    );
  }
  for (const firstTickGraceSeconds of [1, 90]) {
    assert.deepEqual(
      await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { firstTickGraceSeconds })))),
      offerOf(URL_A, { firstTickGraceSeconds }),
      `firstTickGraceSeconds ${firstTickGraceSeconds}`,
    );
  }
});

test('checkHostOffer takes an id of 128 bytes and 16 images of 128 bytes each, and refuses more', async () => {
  const check = (over: Partial<Offer>) => checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, over))));
  const most = { id: 'i'.repeat(128), images: Array.from({ length: 16 }, () => 'm'.repeat(128)) };
  assert.deepEqual(await check(most), offerOf(URL_A, most));
  assert.deepEqual(await check({ id: 'i'.repeat(129) }), { refused: 'id' });
  assert.deepEqual(await check({ id: '\u00e9'.repeat(65) }), { refused: 'id' }, 'bytes, not characters');
  assert.deepEqual(await check({ images: Array.from({ length: 17 }, () => 'm') }), { refused: 'images' });
  assert.deepEqual(await check({ images: ['charter-job-python', 'm'.repeat(129)] }), { refused: 'images' });
  assert.deepEqual(await check({ images: ['\u00e9'.repeat(65)] }), { refused: 'images' }, 'bytes, not characters');
});

test('checkHostOffer refuses a tick price of more than 18 digits', async () => {
  const check = (tickPrice: bigint) => checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { tickPrice }))));
  assert.deepEqual(await check(10n ** 18n - 1n), offerOf(URL_A, { tickPrice: 10n ** 18n - 1n }));
  assert.deepEqual(await check(10n ** 18n), { refused: 'tick_price' });
});

/** A `home` block promises a durable home; without a home image no home lease can open on the offer. */
test('checkHostOffer refuses a home block with no home image listed', async () => {
  const home = { diskGiB: 10, retentionDays: 30, slots: 2 };
  assert.deepEqual(
    await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { home })))),
    { refused: 'home_image' },
    'home block, fetch image only',
  );
  for (const images of [['charter-home'], ['charter-hermes'], ['charter-rattle-home'], ['charter-job-fetch', 'charter-home']]) {
    const o = offerOf(URL_A, { home, images });
    assert.deepEqual(await checkHostOffer(URL_A, answer(offerToJson(o))), o, images.join(','));
  }
  // The converse mismatch: a home image listed with no home block behind it (no slots, disk or retention).
  for (const images of [['charter-home'], ['charter-job-fetch', 'charter-hermes']]) {
    assert.deepEqual(
      await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { images })))),
      { refused: 'home_image' },
      `home image, no home block: ${images.join(',')}`,
    );
  }
  // A home block with no usable slots is refused before this check: offerFromJson takes only positive slots.
  for (const slots of [0, -1]) {
    assert.deepEqual(
      await checkHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { home: { ...home, slots }, images: ['charter-home'] })))),
      { refused: 'unparseable' },
      `home slots ${slots}`,
    );
  }
  // The listing path (fetchHostOffer, which listedOffers is built on) collapses the refusal to 'bad_offer',
  // so a mismatched offer is never listed; registration surfaces the 'home_image' reason itself (hosts-routes).
  assert.equal(await fetchHostOffer(URL_A, answer(offerToJson(offerOf(URL_A, { home })))), 'bad_offer');
});

test('listedOffers: listed hosts only, refetched at most every 60 s; a failing host keeps its offer 10 minutes, then is hidden until it answers', async () => {
  const reg = new HostRegistry(join(mkdtempSync(join(tmpdir(), 'hostoffers-')), 'hosts.json'));
  const clock = { t: 1_000_000 };
  const a = (reg.register(URL_A, clock.t) as { hostId: string }).hostId;
  reg.register('https://b.example', clock.t);
  reg.probeResult(a, true, clock.t);
  let up = true;
  const fetched: string[] = [];
  const offers = listedOffers({
    registry: reg,
    now: () => clock.t,
    fetchOffer: async (url) => {
      fetched.push(url);
      if (!up) throw new Error('down');
      return offerOf(url, { tickPrice: BigInt(clock.t) });
    },
  });
  assert.deepEqual((await offers()).map((o) => o.hostId), [a], 'b is not listed');
  clock.t += OFFER_REFRESH_MS - 1;
  await offers();
  assert.equal(fetched.length, 1, 'inside 60 s the offer is not fetched again');
  clock.t += 1;
  assert.equal((await offers())[0]!.tickPrice, BigInt(clock.t), 'refetched after 60 s');
  const lastGood = clock.t;
  up = false;
  clock.t = lastGood + OFFER_KEEP_MS - 1;
  assert.equal((await offers())[0]!.tickPrice, BigInt(lastGood), 'a failure keeps the last offer');
  clock.t = lastGood + OFFER_KEEP_MS;
  assert.deepEqual(await offers(), [], 'hidden after 10 minutes');
  up = true;
  clock.t += OFFER_REFRESH_MS;
  assert.equal((await offers()).length, 1, 'back once it answers');
});

test('listedOffers: a down host is fetched once per refresh window, not on every call', async () => {
  const reg = new HostRegistry(join(mkdtempSync(join(tmpdir(), 'hostoffers-')), 'hosts.json'));
  const clock = { t: 1_000_000 };
  const a = (reg.register(URL_A, clock.t) as { hostId: string }).hostId;
  reg.probeResult(a, true, clock.t);
  let up = true;
  let fetches = 0;
  const offers = listedOffers({
    registry: reg,
    now: () => clock.t,
    fetchOffer: async (url) => {
      fetches++;
      if (!up) throw new Error('down');
      return offerOf(url);
    },
  });
  await offers();
  up = false;
  clock.t += OFFER_REFRESH_MS;
  for (let i = 0; i < 5; i++) {
    assert.equal((await offers()).length, 1, 'the last offer is served meanwhile');
    clock.t += 1000;
  }
  assert.equal(fetches, 2, 'one fetch when fresh, one failed refetch');
  clock.t += OFFER_REFRESH_MS;
  await offers();
  assert.equal(fetches, 3, 'tried again after the window');
});
