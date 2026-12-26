import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listed } from './bazaar-tick.mjs';

const DOOR = 'https://door.example';
const page = (items, total) => ({ ok: true, text: async () => JSON.stringify({ items, pagination: { total } }) });
const entry = (resource) => ({ resource });

test('listed pages past the first 100 entries', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return urls.length === 1
      ? page(Array.from({ length: 100 }, (_, i) => entry(`https://other.example/${i}`)), 101)
      : page([entry(`${DOOR}/v1/leases/x/ticks`)], 101);
  };
  assert.match(await listed('0xpayee', fetchImpl, DOOR, 'https://catalog.example'), /^LISTED: https:\/\/door\.example/);
  assert.match(urls[1], /offset=100/);
});

test('listed reports not listed only after every page', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1
      ? page(Array.from({ length: 100 }, (_, i) => entry(`https://other.example/${i}`)), 150)
      : page(Array.from({ length: 50 }, (_, i) => entry(`https://other.example/${100 + i}`)), 150);
  };
  assert.match(await listed('0xpayee', fetchImpl, DOOR, 'https://catalog.example'), /not listed: the catalog has 150 entries/);
  assert.equal(calls, 2);
});
