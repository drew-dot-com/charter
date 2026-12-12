import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listedInCatalog } from './bazaar-catalog.mjs';

const page = (items, total) => ({ ok: true, status: 200, json: async () => ({ items, pagination: { total } }) });
const opts = { catalog: 'https://catalog.example/resources', door: 'https://charterhome.dev', payTo: '0xpayee', pageSize: 2 };

test('finds the door on a later page instead of reporting not listed', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    return url.includes('offset=0')
      ? page([{ resource: 'https://other.example/a' }, { resource: 'https://other.example/b' }], 3)
      : page([{ resource: 'https://charterhome.dev/v1/leases/:id/ticks' }], 3);
  };
  assert.equal(await listedInCatalog({ ...opts, fetchFn }), 'LISTED: https://charterhome.dev/v1/leases/:id/ticks');
  assert.equal(urls.length, 2);
  assert.match(urls[1], /offset=2/);
  assert.match(urls[1], /payTo=0xpayee/);
});

test('reports not listed only after every page is seen', async () => {
  let calls = 0;
  const fetchFn = async () => (++calls === 1 ? page([{ resource: 'https://other.example/a' }, {}], 3) : page([{ resource: 'https://other.example/c' }], 3));
  assert.equal(await listedInCatalog({ ...opts, fetchFn }), 'not listed: the catalog has 3 entries for payee 0xpayee, none from this door');
  assert.equal(calls, 2);
});

test('stops on an empty page and surfaces a catalog error', async () => {
  assert.match(await listedInCatalog({ ...opts, fetchFn: async () => page([], 99) }), /not listed: the catalog has 99 entries/);
  assert.equal(await listedInCatalog({ ...opts, fetchFn: async () => ({ ok: false, status: 503 }) }), 'catalog answered 503');
});
