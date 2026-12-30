// Collecting the fetch job's pages, one URL at a time. Kept apart from fetch.mjs (which needs
// Playwright) so it can be tested, like launch.mjs.

/**
 * One entry per URL, in order: what `fetchOne(url)` returns for a page that loaded, or
 * `{ url, error, text: '' }` for one that did not (a navigation timeout, a blocked host, a
 * screenshot that failed). A page that fails never takes the pages that loaded with it: the
 * renter paid for the whole job, and the clients already read a per-page `error` (the MCP
 * output in mcp/src/core.ts, the web page in web/format.ts). The error is capped, since a
 * Playwright failure carries a call log the renter does not need.
 */
export async function collectPages(urls, fetchOne) {
  const pages = [];
  for (const url of urls) {
    try {
      pages.push(await fetchOne(url));
    } catch (err) {
      pages.push({ url, error: String(err instanceof Error ? err.message : err).slice(0, 500), text: '' });
    }
  }
  return pages;
}

/**
 * Run `load(page)` for one page and always close the page afterwards. Closing is
 * best-effort: if the browser or context is already gone, `page.close()` throws,
 * and that throw must not replace what `load` returned (a loaded page's text and
 * screenshot) or mask the error it failed with.
 */
export async function loadPage(page, load) {
  try {
    return await load(page);
  } finally {
    try {
      await page.close();
    } catch {
      // The page is gone either way; nothing the renter paid for rides on it.
    }
  }
}

/**
 * The page's text, bounded: `page.evaluate` takes no timeout, so a page whose main thread never
 * yields after `load` (an infinite loop, a miner, a huge innerText) would hang the whole job and
 * take the pages already collected with it. Past `timeoutMs` this throws, and collectPages makes
 * it that page's error entry; the late evaluate settling after the page closes is handled by the
 * race, never an unhandled rejection.
 */
export async function pageText(page, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      page.evaluate(() => document.body?.innerText ?? ''),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`page text timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
