// Collecting the fetch job's pages, one URL at a time. Kept apart from fetch.mjs (which needs
// Playwright) so it can be tested, like launch.mjs.

/**
 * Classify a request's navigation for the route handler: 'main' for the top-level
 * navigation of the page being fetched, 'popup' for any other page's top-level
 * navigation (a window.open/target=_blank main frame looks exactly like the main
 * one until its page is checked), and null for everything else (subresources and
 * subframe navigations, which the guard still checks hop by hop).
 */
export function topLevelNavigation(request, navigatingPage) {
  if (!request.isNavigationRequest()) return null;
  const frame = request.frame();
  if (frame.parentFrame() !== null) return null;
  return frame.page() === navigatingPage ? 'main' : 'popup';
}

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
