import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listedInCatalog } from './bazaar-catalog.mjs';

const DOOR = 'https://door.example';
const CATALOG = 'https://catalog.example/discovery/resources';

/** A catalog of `resources`, served in pages the way PayAI serves them. */
function catalogOf(resources) {
  const asked = [];
  const fetchFn = async (url) => {
    asked.push(url);
    const q = new URL(url).searchParams;
    const limit = Number(q.get('limit'));
    const offset = Number(q.get('offset') ?? 0);
    const items = resources.slice(offset, offset + limit).map((resource) => ({ resource }));
    return {
      ok: true,
      status: 200,
      json: async () => ({ items, pagination: { limit, offset, total: resources.length } }),
    };
  };
  return { fetchFn, asked };
}

const others = (n) => Array.from({ length: n }, (_, i) => `https://other.example/${i}`);

test('a door past the first page is listed, not reported missing', async () => {
  const { fetchFn, asked } = catalogOf([...others(100), `${DOOR}/v1/leases`]);
  const line = await listedInCatalog({ fetchFn, catalog: CATALOG, door: DOOR, payTo: '0xabc' });
  assert.equal(line, `LISTED: ${DOOR}/v1/leases`);
  assert.equal(asked.length, 2);
  assert.match(asked[1], /offset=100/);
  assert.match(asked[1], /payTo=0xabc/);
});

test('not listed only after every page has been read', async () => {
  const { fetchFn, asked } = catalogOf(others(250));
  const line = await listedInCatalog({ fetchFn, catalog: CATALOG, door: DOOR, payTo: '0xabc' });
  assert.equal(line, 'not listed: the catalog has 250 entries for payee 0xabc, none from this door');
  assert.equal(asked.length, 3);
});

test('a door on the first page needs no second page', async () => {
  const { fetchFn, asked } = catalogOf([`${DOOR}/v1/rent`, ...others(150)]);
  const line = await listedInCatalog({ fetchFn, catalog: CATALOG, door: DOOR, payTo: '0xabc' });
  assert.equal(line, `LISTED: ${DOOR}/v1/rent`);
  assert.equal(asked.length, 1);
});

test('a catalog refusal is reported, on any page', async () => {
  const { fetchFn: pageOne } = catalogOf(others(150));
  let calls = 0;
  const fetchFn = async (url) => (++calls === 1 ? pageOne(url) : { ok: false, status: 503, json: async () => ({}) });
  const line = await listedInCatalog({ fetchFn, catalog: CATALOG, door: DOOR, payTo: '0xabc' });
  assert.equal(line, 'catalog answered 503');
});

test('an empty catalog is not listed, without paging forever', async () => {
  const { fetchFn, asked } = catalogOf([]);
  const line = await listedInCatalog({ fetchFn, catalog: CATALOG, door: DOOR, payTo: '0xabc' });
  assert.equal(line, 'not listed: the catalog has 0 entries for payee 0xabc, none from this door');
  assert.equal(asked.length, 1);
});
