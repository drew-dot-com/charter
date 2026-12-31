import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listedInCatalog } from './bazaar-catalog.mjs';

const door = 'https://charterhome.dev';
const page = (items, total, offset) => ({
  ok: true,
  json: async () => ({ items, pagination: { limit: 100, offset, total } }),
});

test('a door listed past the first catalog page is found', async () => {
  const offsets = [];
  const fetcher = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    offsets.push(offset);
    return offset === 0
      ? page([{ resource: 'https://other.example/x' }], 2, 0)
      : page([{ resource: `${door}/v1/leases/1/ticks` }], 2, offset);
  };
  const out = await listedInCatalog({ catalog: 'https://catalog.example/resources', door, payTo: '0xabc', fetcher });
  assert.match(out, /^LISTED: https:\/\/charterhome\.dev\/v1\/leases\/1\/ticks$/);
  assert.deepEqual(offsets, [0, 1]);
});

test('not listed is reported only after every page is read', async () => {
  let calls = 0;
  const fetcher = async (url) => {
    calls += 1;
    const offset = Number(new URL(url).searchParams.get('offset'));
    return page([{ resource: 'https://other.example/x' }], 3, offset);
  };
  const out = await listedInCatalog({ catalog: 'https://catalog.example/resources', door, payTo: '0xabc', fetcher });
  assert.equal(out, 'not listed: the catalog has 3 entries for payee 0xabc, none from this door');
  assert.equal(calls, 3);
});
