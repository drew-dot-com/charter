import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderResident, type ResidentRow } from './residents.js';

const row: ResidentRow = {
  web: 'https://resident.example',
  card: 'https://resident.example/card.json',
  category: 'agent',
  wallet: '0x' + 'ab'.repeat(20),
  residentSince: 1_700_000_000_000,
  paidHours: 3,
  selfPaidHours: 1,
  host: 'host.example',
  firstParty: false,
};

test('a timestamp past the Date range renders as no date, instead of throwing the page away', () => {
  const html = renderResident({ ...row, residentSince: 1e20, paidThrough: 1e20, cardSeenAt: -1e20 }, undefined);
  assert.match(html, /resident since <\/li>/);
  assert.match(html, /rent paid through <\/li>/);
  assert.match(html, /card last answered <\/li>/);
  assert.match(renderResident(row, undefined), /resident since 2023-11-14/);
});
