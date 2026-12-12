import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUrls } from './urls.mjs';

const NL = String.fromCharCode(10);

test('parseUrls reads the newline-marked list, commas inside a URL included', () => {
  assert.deepEqual(parseUrls(NL + 'https://api.example.test/items?ids=1,2' + NL + 'https://example.test/b'), [
    'https://api.example.test/items?ids=1,2',
    'https://example.test/b',
  ]);
});

test('parseUrls still reads a legacy comma-joined list', () => {
  assert.deepEqual(parseUrls('https://example.test/a,https://example.test/b'), [
    'https://example.test/a',
    'https://example.test/b',
  ]);
});

test('parseUrls of an empty value is an empty list', () => {
  assert.deepEqual(parseUrls(''), []);
});
