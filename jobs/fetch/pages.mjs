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
 * screenshot) or mask the error it failed with. A close that never settles (a hung
 * browser) must not hold the result either, so it is given `closeTimeoutMs` and
 * then left: the job's browser close is the backstop.
 */
export async function loadPage(page, load, closeTimeoutMs = 5_000) {
  try {
    return await load(page);
  } finally {
    let timer;
    try {
      await Promise.race([
        page.close(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, closeTimeoutMs);
        }),
      ]);
    } catch {
      // The page is gone either way; nothing the renter paid for rides on it.
    } finally {
      clearTimeout(timer);
    }
  }
}
