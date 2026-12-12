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
