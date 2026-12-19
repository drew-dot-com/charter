import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkHostOffer } from './host-offers.js';

const url = 'https://host.example';
const offer = {
  id: 'offer-1',
  hostId: createHash('sha256').update(url, 'utf8').digest('hex'),
  url,
  payTo: '0x00000000000000000000000000000000000000aa',
  cpu: 1,
  memoryMiB: 1024,
  intervalSeconds: 3600,
  firstTickGraceSeconds: 3600,
  tickPrice: '11000',
  openPrice: '0',
  statusPrice: '0',
  images: ['charter-box'],
  hiddenHost: false,
  hiddenEgress: false,
};

test('an offer that is already expired is refused, not listed', async () => {
  const now = Date.UTC(2026, 11, 19);
  for (const expiresAt of [0, now - 1, now]) {
    const f = async () => new Response(JSON.stringify({ ...offer, expiresAt }), { status: 200 });
    assert.deepEqual(await checkHostOffer(url, f as typeof fetch, now), { refused: 'expired' }, String(expiresAt));
  }
  const f = async () => new Response(JSON.stringify({ ...offer, expiresAt: now + 45 * 60_000 }), { status: 200 });
  assert.equal('refused' in (await checkHostOffer(url, f as typeof fetch, now)), false);
});
