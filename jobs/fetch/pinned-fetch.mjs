// Fetch one URL connecting only to addresses the SSRF guard already checked (guard.mjs
// resolveChecked). The hostname is kept for the Host header and TLS, so a second DNS
// answer can never point the connection inward. Redirects are returned, not followed;
// the caller checks each hop. The body is cut off once it passes maxBytes.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export const PINNED_FETCH_MAX_BYTES = 10 * 1024 * 1024;
export const PINNED_FETCH_TIMEOUT_MS = 30_000;

/**
 * Fetch `url` over the checked `addresses` ([{address, family}]). Resolves to
 * { status, headers, body } with headers as a plain object (lower-case names, repeated
 * headers joined). Rejects on a network error, a timeout, or a body over maxBytes.
 */
export function fetchPinned(url, { addresses, method = 'GET', headers = {}, body, timeoutMs = PINNED_FETCH_TIMEOUT_MS, maxBytes = PINNED_FETCH_MAX_BYTES } = {}) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const all = addresses.map((a) => ({ address: a.address, family: a.family ?? isIP(a.address) }));
  // Hands the connection only the addresses checked by the guard, whatever it asks for.
  const lookup = (_name, opts, cb) => {
    if (opts.all) cb(null, all);
    else cb(null, all[0].address, all[0].family);
  };
  const sent = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'host') sent[k] = v;
  }
  if (body !== undefined && body !== null) sent['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      {
        protocol: u.protocol,
        hostname: host,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method,
        headers: sent,
        lookup,
        agent: false,
        ...(u.protocol === 'https:' && !isIP(host) ? { servername: host } : {}),
      },
      (res) => {
        const chunks = [];
        let seen = 0;
        let over = false;
        res.on('data', (c) => {
          if (over) return;
          seen += c.length;
          if (seen > maxBytes) {
            over = true;
            res.destroy();
            reject(new Error(`body over ${maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (over) return;
          const out = {};
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
            const k = res.rawHeaders[i].toLowerCase();
            out[k] = out[k] === undefined ? res.rawHeaders[i + 1] : `${out[k]}, ${res.rawHeaders[i + 1]}`;
          }
          resolve({ status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}
