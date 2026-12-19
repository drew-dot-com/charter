import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listed } from './bazaar-catalog.mjs';

const DOOR = 'https://door.example';
const entry = (resource) => ({ resource });
const page = (items, total) => ({ ok: true, text: async () => JSON.stringify({ items, pagination: total === undefined ? undefined : { total } }) });
const fake = (pages) => {
  const urls = [];
  const fetchFn = async (url) => { urls.push(url); return pages[urls.length - 1]; };
  return { fetchFn, urls };
};
const opts = (fetchFn) => ({ fetchFn, catalog: 'https://catalog.example/resources', door: DOOR });

test('listed finds the door past page one', async () => {
  const full = Array.from({ length: 100 }, (_, i) => entry(`https://other.example/${i}`));
  const { fetchFn, urls } = fake([page(full, 101), page([entry(`${DOOR}/v1/tick`)], 101)]);
  assert.equal(await listed('payee', opts(fetchFn)), `LISTED: ${DOOR}/v1/tick`);
  assert.match(urls[1], /offset=100/);
});

test('a short page is not the end when the catalog does not honour limit=100', async () => {
  const { fetchFn, urls } = fake([
    page([entry('https://other.example/a'), entry('https://other.example/b')], 3),
    page([entry(`${DOOR}/v1/tick`)], 3),
  ]);
  assert.equal(await listed('payee', opts(fetchFn)), `LISTED: ${DOOR}/v1/tick`);
  assert.match(urls[1], /offset=2/);
});

test('not listed only once every entry was seen', async () => {
  const { fetchFn } = fake([page([entry('https://other.example/a')], 1)]);
  assert.equal(await listed('payee', opts(fetchFn)), 'not listed: the catalog has 1 entries for payee payee, none from this door');
});

test('an empty page before the total names the unread rest, never not listed', async () => {
  const { fetchFn } = fake([page([entry('https://other.example/a')], 5), page([], 5)]);
  assert.match(await listed('payee', opts(fetchFn)), /the rest were not read, so this does not say the door is unlisted/);
});
