// Whether the facilitator catalog lists a route of this door. The catalog pages with
// limit/offset and reports pagination.total, so every page is read until the door is
// found or total entries have been seen: reading only the first page reports a listed
// door past page one as not listed, and the rerun that invites spends a second paid tick.
export async function listedInCatalog({ catalog, door, payTo, fetcher = fetch }) {
  const mine = [];
  let seen = 0;
  let total;
  for (;;) {
    const q = new URLSearchParams({ limit: '100', offset: String(seen) });
    if (payTo) q.set('payTo', payTo);
    const res = await fetcher(`${catalog}?${q}`);
    if (!res.ok) return `catalog answered ${res.status}`;
    const body = await res.json().catch(() => ({}));
    const items = Array.isArray(body.items) ? body.items : [];
    total = body.pagination?.total ?? seen + items.length;
    mine.push(...items.filter((i) => typeof i.resource === 'string' && i.resource.startsWith(door)));
    seen += items.length;
    if (mine.length || items.length === 0 || seen >= total) break;
  }
  return mine.length
    ? `LISTED: ${mine.map((i) => i.resource).join(', ')}`
    : `not listed: the catalog has ${total} entries for payee ${payTo}, none from this door`;
}
