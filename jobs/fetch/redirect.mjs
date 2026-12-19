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

/**
 * A GET hop carries no body, so its content headers go with it: not just the length and
 * type, but every header describing the dropped body (its encoding, language, location
 * and digest), as the fetch spec's redirect handling removes them. Left on, a
 * content-encoding or content-digest for a body that is no longer sent can make the
 * next server refuse or misread the GET.
 */
export function stripContentHeaders(headers) {
  const out = { ...headers };
  for (const name of ['content-length', 'content-type', 'content-encoding', 'content-language', 'content-location', 'content-digest', 'content-md5']) {
    delete out[name];
  }
  return out;
}
