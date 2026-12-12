import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPages } from './pages.mjs';

test('a page that fails is an error entry; the pages around it still come back', async () => {
  const pages = await collectPages(
    ['https://good1.example/', 'https://bad.example/', 'https://good2.example/'],
    async (url) => {
      if (url.includes('bad')) throw new Error('page.goto: Timeout 30000ms exceeded');
      return { url, text: `text of ${url}`, jpegBase64: 'AAAA' };
    },
  );
  assert.deepEqual(pages, [
    { url: 'https://good1.example/', text: 'text of https://good1.example/', jpegBase64: 'AAAA' },
    { url: 'https://bad.example/', error: 'page.goto: Timeout 30000ms exceeded', text: '' },
    { url: 'https://good2.example/', text: 'text of https://good2.example/', jpegBase64: 'AAAA' },
  ]);
});

test('every page failing still returns one error entry per URL, capped', async () => {
  const pages = await collectPages(['https://a.example/', 'https://b.example/'], async () => {
    throw new Error('x'.repeat(2000));
  });
  assert.equal(pages.length, 2);
  assert.equal(pages[0].error.length, 500);
  assert.equal(pages[1].text, '');
});
