// For tests only: the part of S3 that restic uses, held in memory or in a folder, and a CONNECT proxy, so a backup can be
// run with no account and no network. It checks no signatures.
//   node s3-stand-in.mjs s3 <port> <folder> <cert> <key>     node s3-stand-in.mjs proxy <port>
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTls } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The bytes of an `aws-chunked` body: `<hex size>;chunk-signature=...\r\n<bytes>\r\n`, up to a chunk of 0. */
function unchunk(buf) {
  const out = [];
  for (let at = 0; ; ) {
    const end = buf.indexOf('\r\n', at);
    const n = parseInt(buf.subarray(at, end).toString('latin1'), 16);
    if (!n) return Buffer.concat(out);
    out.push(buf.subarray(end + 2, end + 2 + n));
    at = end + 2 + n + 2;
  }
}

/** Objects as files under `dir`, or in memory without one. */
function objects(dir) {
  if (!dir) return new Map();
  mkdirSync(dir, { recursive: true });
  const file = (k) => join(dir, encodeURIComponent(k));
  return {
    get: (k) => {
      try {
        return readFileSync(file(k));
      } catch {
        return undefined;
      }
    },
    set: (k, v) => {
      writeFileSync(`${file(k)}~`, v);
      renameSync(`${file(k)}~`, file(k));
    },
    delete: (k) => rmSync(file(k), { force: true }),
    keys: () => readdirSync(dir).filter((n) => !n.endsWith('~')).map(decodeURIComponent),
  };
}

/** `hook(req)` may answer true to drop the connection. `sent` counts the bytes put. */
export function s3Server({ dir, tls, hook = () => false } = {}) {
  const store = objects(dir);
  const seen = { sent: 0, store };
  const handler = (req, res) => {
    const parts = [];
    req.on('error', () => {});
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      if (hook(req)) return void req.socket.destroy();
      const u = new URL(req.url, 'http://x');
      const key = decodeURIComponent(u.pathname.slice(1));
      const xml = (code, text) => {
        res.writeHead(code, { 'content-type': 'application/xml' });
        res.end(req.method === 'HEAD' ? undefined : `<?xml version="1.0" encoding="UTF-8"?>${text}`);
      };
      const none = () => xml(404, '<Error><Code>NoSuchKey</Code><Message>none</Message></Error>');
      const [bucket, ...rest] = key.split('/');
      if (!rest.join('/')) {
        if (u.searchParams.has('location')) return xml(200, '<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>');
        if (req.method === 'GET') {
          const prefix = u.searchParams.get('prefix') ?? '';
          const all = [...store.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).sort();
          const item = (k) => `<Contents><Key>${k.slice(bucket.length + 1)}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"0"</ETag><Size>${store.get(k).length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
          return xml(200, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${all.length}</KeyCount><MaxKeys>1000000</MaxKeys><IsTruncated>false</IsTruncated>${all.map(item).join('')}</ListBucketResult>`);
        }
        return xml(200, '');
      }
      if (req.method === 'PUT') {
        const raw = Buffer.concat(parts);
        const body = req.headers['x-amz-decoded-content-length'] !== undefined ? unchunk(raw) : raw;
        seen.sent += body.length;
        store.set(key, body);
        res.writeHead(200, { etag: '"0"' });
        return res.end();
      }
      const body = store.get(key);
      if (req.method === 'DELETE') {
        store.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (!body) return none();
      const head = { etag: '"0"', 'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT', 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' };
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const from = range ? Number(range[1]) : 0;
      if (range && (from >= body.length || (range[2] && Number(range[2]) < from))) return xml(416, '<Error><Code>InvalidRange</Code><Message>range not satisfiable</Message></Error>');
      const to = range && range[2] ? Math.min(Number(range[2]) + 1, body.length) : body.length;
      const cut = body.subarray(from, to);
      res.writeHead(range ? 206 : 200, { ...head, 'content-length': cut.length, ...(range ? { 'content-range': `bytes ${from}-${to - 1}/${body.length}` } : {}) });
      res.end(req.method === 'HEAD' ? undefined : cut);
    });
  };
  const server = tls ? createTls(tls, handler) : createServer(handler);
  return Object.assign(server, { seen });
}

/** A proxy that only tunnels, as a home's does. `route(host)` may send a name elsewhere. `seen` holds what was asked for. */
export function connectProxy({ route = (h) => h } = {}) {
  const seen = [];
  const server = createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, socket, head) => {
    seen.push(req.url);
    const [host, port] = req.url.split(':');
    const out = connect(Number(port), route(host), () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      out.write(head);
      out.pipe(socket).pipe(out);
    });
    out.on('error', () => socket.destroy());
    socket.on('error', () => out.destroy());
  });
  return Object.assign(server, { seen });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [what, port, dir, cert, key] = process.argv.slice(2);
  const server = what === 'proxy' ? connectProxy() : s3Server({ dir, tls: { cert: readFileSync(cert), key: readFileSync(key) } });
  server.listen(Number(port), '0.0.0.0', () => console.log(`${what} ready`));
  process.on('SIGTERM', () => process.exit(0));
}
