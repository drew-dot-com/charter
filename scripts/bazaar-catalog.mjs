/** Whether the facilitator catalog lists a route of this door, paging through every
 *  entry for the payee: reading only the first page reports "not listed" for a door
 *  past it, and the operator's rerun spends a second paid tick. */
export async function listedInCatalog({ fetchFn = fetch, catalog, door, payTo, pageSize = 100 }) {
  let seen = 0;
  let total;
  for (let offset = 0; ; offset += pageSize) {
    const q = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
    if (payTo) q.set('payTo', payTo);
    const res = await fetchFn(`${catalog}?${q}`);
    if (!res.ok) return `catalog answered ${res.status}`;
    const body = await res.json().catch(() => ({}));
    const items = Array.isArray(body.items) ? body.items : [];
    total = body.pagination?.total ?? total;
    const mine = items.filter((i) => typeof i.resource === 'string' && i.resource.startsWith(door));
    if (mine.length) return `LISTED: ${mine.map((i) => i.resource).join(', ')}`;
    seen += items.length;
    if (items.length === 0 || (total !== undefined && seen >= total)) break;
  }
  return `not listed: the catalog has ${total ?? seen} entries for payee ${payTo}, none from this door`;
}
