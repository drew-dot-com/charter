// Redirect rules for the fetch job's manual hop loop (RFC 7231 §6.4.2-6.4.4).
// Kept apart from fetch.mjs (which runs its job on import) so it can be tested.

/** Statuses the hop loop follows. fetch does not follow 300/304/305/306. */
export const FOLLOWED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function shouldFollowRedirect(status) {
  return FOLLOWED_REDIRECT_STATUSES.has(status);
}

/**
 * True when a hop with this status must turn the request into a GET with no
 * body: 303 answering anything but GET/HEAD, and 301/302 answering a POST.
 * 307/308 replay the request unchanged.
 */
export function downgradeForRedirect(status, method) {
  const m = String(method ?? 'GET').toUpperCase();
  if (status === 303) return m !== 'GET' && m !== 'HEAD';
  if (status === 301 || status === 302) return m === 'POST';
  return false;
}

/** A GET hop carries no body, so its content headers go with it. */
export function stripContentHeaders(headers) {
  const out = { ...headers };
  delete out['content-length'];
  delete out['content-type'];
  return out;
}

/**
 * Headers for a hop from `from` to `to`: a hop to another origin carries no
 * Authorization (or Cookie) header, as fetch strips both there -- a page's
 * token for one API must not ride its redirect to a different host (a signed
 * download URL, say). Same-origin hops keep them.
 */
export function stripCrossOriginHeaders(headers, from, to) {
  const out = { ...headers };
  let cross = false;
  try {
    cross = new URL(from).origin !== new URL(to).origin;
  } catch {
    cross = true;
  }
  if (cross) {
    for (const name of Object.keys(out)) {
      if (['authorization', 'cookie', 'host'].includes(name.toLowerCase())) delete out[name];
    }
  }
  return out;
}

/**
 * A data: URL decoded to the response it carries, or undefined for any other URL. A redirect may
 * land on one (a placeholder image, say), and the guard lets it through, but route.fetch and
 * context.request.fetch speak HTTP(S) only: handing them a data: URL throws, and the hop loop
 * would abort a request the browser itself would have answered from the URL alone.
 */
export function dataUrlResponse(url) {
  const m = /^data:([^,]*),([\s\S]*)$/i.exec(String(url));
  if (!m) return undefined;
  let meta = m[1];
  const base64 = /;base64$/i.test(meta);
  if (base64) meta = meta.slice(0, -';base64'.length);
  const contentType = meta || 'text/plain;charset=US-ASCII';
  if (base64) return { contentType, body: Buffer.from(m[2], 'base64') };
  // Percent-encoded bytes, decoded byte by byte: %FF is a byte, not half of a UTF-8 sequence.
  const bytes = [];
  for (let i = 0; i < m[2].length; i++) {
    const hex = m[2].slice(i + 1, i + 3);
    if (m[2][i] === '%' && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      for (const b of Buffer.from(m[2][i], 'utf8')) bytes.push(b);
    }
  }
  return { contentType, body: Buffer.from(bytes) };
}
