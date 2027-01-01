import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPages, loadPage, topLevelNavigation } from './pages.mjs';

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

test("only the fetched page's top-level navigation is main; a popup's is not", () => {
  const mainPage = {};
  const popupPage = {};
  const request = (page, { navigation = true, parent = null } = {}) => ({
    isNavigationRequest: () => navigation,
    frame: () => ({ parentFrame: () => parent, page: () => page }),
  });
  assert.equal(topLevelNavigation(request(mainPage), mainPage), 'main');
  assert.equal(topLevelNavigation(request(popupPage), mainPage), 'popup');
  assert.equal(topLevelNavigation(request(popupPage), undefined), 'popup');
  assert.equal(topLevelNavigation(request(mainPage, { parent: {} }), mainPage), null);
  assert.equal(topLevelNavigation(request(mainPage, { navigation: false }), mainPage), null);
});

test('every page failing still returns one error entry per URL, capped', async () => {
  const pages = await collectPages(['https://a.example/', 'https://b.example/'], async () => {
    throw new Error('x'.repeat(2000));
  });
  assert.equal(pages.length, 2);
  assert.equal(pages[0].error.length, 500);
  assert.equal(pages[1].text, '');
});

test('a close that throws does not discard a page that loaded', async () => {
  let closed = false;
  const page = {
    close: async () => {
      closed = true;
      throw new Error('Target page, context or browser has been closed');
    },
  };
  const pages = await collectPages(['https://a.example/'], (url) =>
    loadPage(page, async () => ({ url, text: 'loaded text', jpegBase64: 'AAAA' })),
  );
  assert.equal(closed, true);
  assert.deepEqual(pages, [{ url: 'https://a.example/', text: 'loaded text', jpegBase64: 'AAAA' }]);
});

test('a close that throws does not mask the navigation error', async () => {
  const page = {
    close: async () => {
      throw new Error('Target page, context or browser has been closed');
    },
  };
  await assert.rejects(
    loadPage(page, async () => {
      throw new Error('page.goto: Timeout 30000ms exceeded');
    }),
    /Timeout 30000ms/,
  );
});
