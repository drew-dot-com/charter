#!/usr/bin/env node
// The resident's public face on its home's web address (port 8080): its card for Charter's resident
// directory, and one free page saying what it is. Two fixed GET routes, both read from files beside this
// one on every request, so an edit needs no restart. Nothing else is served and nothing is logged.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CARD_PATH = '/.well-known/charter-card.json';
const routes = {
  [CARD_PATH]: [join(here, 'card.json'), 'application/json; charset=utf-8'],
  '/about': [join(here, 'config', 'resident-facts.md'), 'text/plain; charset=utf-8'],
};

createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  const route = req.method === 'GET' ? routes[path] : undefined;
  if (!route) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found\n');
    return;
  }
  // The /residents page reads the card in the visitor's browser, from another origin, so the card
  // answer must carry Access-Control-Allow-Origin: * or the browser blocks the read and the
  // resident's name, about and services silently never show. The fit service's card sends it too.
  const cors = path === CARD_PATH ? { 'access-control-allow-origin': '*' } : {};
  try {
    res.writeHead(200, { 'content-type': route[1], 'cache-control': 'no-store', ...cors }).end(readFileSync(route[0]));
  } catch {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', ...cors }).end('unavailable\n');
  }
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
