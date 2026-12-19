// The Bazaar catalog read for bazaar-tick.mjs, kept apart so it can be tested without running a tick.
const CATALOG = 'https://facilitator.payai.network/discovery/resources';
const DOOR = (process.env.CHARTER_DOOR_URL ?? 'https://charterhome.dev').replace(/\/$/, '');

async function json(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 200) };
  }
}

/** Whether the catalog lists a route of this door. A page is not the whole catalog: page until the door
 * is found or every entry was seen, so a listing past page one is not reported as not listed (the advice
 * that follows a false "not listed" is a rerun, and a rerun pays another tick). */
export async function listed(payTo, { fetchFn = fetch, catalog = CATALOG, door = DOOR } = {}) {
  const mine = [];
  let seen = 0;
  let total;
  for (let page = 0; page < 20; page++) {
    const q = `?${payTo ? `payTo=${encodeURIComponent(payTo)}&` : ''}limit=100&offset=${seen}`;
    const res = await fetchFn(`${catalog}${q}`);
    if (!res.ok) return `catalog answered ${res.status}`;
    const { items = [], pagination } = await json(res);
    if (typeof pagination?.total === 'number') total = pagination.total;
    mine.push(...items.filter((i) => typeof i.resource === 'string' && i.resource.startsWith(door)));
    seen += items.length;
    if (mine.length) return `LISTED: ${mine.map((i) => i.resource).join(', ')}`;
    // A short page is not the end unless the catalog's own total says every entry was seen: the
    // catalog may not honour limit=100, and ending on a short page would report a listed door as
    // not listed. Keep paging by the offset actually seen; the page bound still caps the scan.
    if (total !== undefined && seen >= total) break;
    if (items.length === 0) {
      if (total !== undefined && seen < total) break; // empty page before the total: rest unread, named below
      break;
    }
    if (page === 19) {
      return `not found in the first ${seen} of ${total ?? 'unknown'} catalog entries for payee ${payTo}; the rest were not read, so this does not say the door is unlisted`;
    }
  }
  if (total !== undefined && seen < total) {
    return `not found in the first ${seen} of ${total} catalog entries for payee ${payTo}; the rest were not read, so this does not say the door is unlisted`;
  }
  return `not listed: the catalog has ${total ?? seen} entries for payee ${payTo}, none from this door`;
}

