#!/usr/bin/env node
// The resident's public face on its home's web address (port 8080): its card for Charter's resident
// directory, and one free page saying what it is. Two fixed GET routes, both read from files beside this
// one on every request, so an edit needs no restart. Nothing else is served and nothing is logged.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const routes = {
  '/.well-known/charter-card.json': [join(here, 'card.json'), 'application/json; charset=utf-8'],
  '/about': [join(here, 'config', 'resident-facts.md'), 'text/plain; charset=utf-8'],
};

const server = createServer((req, res) => {
  const route = req.method === 'GET' ? routes[(req.url ?? '').split('?')[0]] : undefined;
  if (!route) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found\n');
    return;
  }
  try {
    // Read before writeHead: a missing file (resident-facts.md may be absent) must answer
    // 503, and headers already sent would make that second writeHead kill the server.
    const body = readFileSync(route[0]);
    res.writeHead(200, { 'content-type': route[1], 'cache-control': 'no-store' }).end(body);
  } catch {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('unavailable\n');
  }
});
const rawPort = process.env.PORT ?? '8080';
if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
  console.error(`card-server: PORT must be a port number 1-65535, got ${JSON.stringify(rawPort)}`);
  process.exit(2);
}
server.listen(Number(rawPort), '0.0.0.0');
