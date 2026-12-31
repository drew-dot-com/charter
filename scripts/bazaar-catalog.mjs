// Whether a facilitator catalog lists a route of this door, paging through every
// entry for the payee: the door can sit past the first page, and a false
// "not listed" invites a second paid tick.

/**
 * @param {object} opts
 * @param {typeof fetch} [opts.fetchFn]
 * @param {string} opts.catalog catalog endpoint, without a query string
 * @param {string} opts.door door origin the listed resource must start with
 * @param {string} [opts.payTo] payee to filter the catalog by
 * @param {number} [opts.pageSize]
 * @returns {Promise<string>} a line for the operator: LISTED, not listed, or the catalog's refusal
 */
export async function listedInCatalog({ fetchFn = fetch, catalog, door, payTo, pageSize = 100 }) {
  let seen = 0;
  let total;
  for (;;) {
    const params = new URLSearchParams({ limit: String(pageSize), offset: String(seen) });
    if (payTo) params.set('payTo', payTo);
    const res = await fetchFn(`${catalog}?${params}`);
    if (!res.ok) return `catalog answered ${res.status}`;
    const body = await res.json().catch(() => ({}));
    const items = Array.isArray(body?.items) ? body.items : [];
    const mine = items.filter((i) => typeof i?.resource === 'string' && i.resource.startsWith(door));
    if (mine.length) return `LISTED: ${mine.map((i) => i.resource).join(', ')}`;
    seen += items.length;
    if (typeof body?.pagination?.total === 'number') total = body.pagination.total;
    if (items.length === 0) break;
    if (total !== undefined ? seen >= total : items.length < pageSize) break;
  }
  return `not listed: the catalog has ${total ?? seen} entries for payee ${payTo}, none from this door`;
}
