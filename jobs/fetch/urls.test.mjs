import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUrlsArg } from './urls.mjs';

test('parseUrlsArg: newline marker keeps commas inside a URL; legacy comma join still reads', () => {
  assert.deepEqual(parseUrlsArg('\nhttps://api.example.test/items?ids=1,2\nhttps://b.com/'),
    ['https://api.example.test/items?ids=1,2', 'https://b.com/']);
  assert.deepEqual(parseUrlsArg('https://a.com,https://b.com'), ['https://a.com', 'https://b.com']);
  assert.deepEqual(parseUrlsArg(''), []);
  assert.deepEqual(parseUrlsArg(undefined), []);
});
