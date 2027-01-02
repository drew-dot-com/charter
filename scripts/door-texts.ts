// Writes the fixed texts of the door's API to JSON files, for the door in Rattle (rattle/door/src/texts.rt), from the code that serves them today:
//
//   npx tsx scripts/door-texts.ts <folder>
//
// openapi.json  the pieces of /openapi.json around what a door puts in: its operator's email and the price now. One set for a door with sleep off, one for sleep on
// terms.json    what /v1/door says beside the addresses
// mcp.json      what /mcp says that is the same for each caller
// bounties.json each bounty with its numbers, and what is said of all
// required.json what a 402 says of a tick and of a rent beside the URL, the price and who is paid
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { BOUNTIES, BountyStore } from '../src/door/bounties.js';
import { HostRegistry } from '../src/door/hosts.js';
import { DoorLedger } from '../src/door/ledger.js';
import { mountMcp } from '../src/door/mcp.js';
import { openApiDoc } from '../src/door/openapi.js';
import { RECURRING_BOUNTIES } from '../src/door/recurring.js';
import { doorApp, REFERRAL_HOW, RENTER_TERMS } from '../src/door/server.js';
import { gateFor } from '../src/rattle-door/gate.js';
import type { X402Config } from '../src/x402/seller.js';

/** Stand for what a door puts in. No text has them. */
const EMAIL = '<<email>>';
const PRICE = '<<price>>';

/** The document before the email, between it and the price, and after that. The email goes in as a member, `,"email":".."`. */
function openApiPieces(sleep: boolean): string[] {
  const text = JSON.stringify(openApiDoc([1n], 1n, () => PRICE, EMAIL, sleep));
  const holes = [`,"email":"${EMAIL}"`, `{"mode":"fixed","currency":"USD","amount":"${PRICE}"}`];
  const pieces = text.split(holes[0]!).flatMap((part) => part.split(holes[1]!));
  if (pieces.length !== 3 || text !== pieces[0] + holes[0]! + pieces[1] + holes[1]! + pieces[2]) throw new Error('the OpenAPI document has another shape than this script knows');
  return pieces;
}

/** What the MCP server says to these, asked of it as a client does. */
async function mcpTexts(): Promise<Record<string, unknown>> {
  const app = express();
  app.use(express.json());
  mountMcp(app, Date.now, { receipts: true });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const ask = async (method: string, params: unknown): Promise<Record<string, unknown>> => {
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const { result } = (await answer.json()) as { result?: Record<string, unknown> };
      if (!result) throw new Error(`the MCP server has no answer to ${method}`);
      return result;
    };
    const { serverInfo, capabilities, instructions } = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'door-texts', version: '1' } });
    return { serverInfo, capabilities, instructions, tools: (await ask('tools/list', {})).tools, howToRent: await ask('tools/call', { name: 'charter_how_to_rent', arguments: {} }) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** What the board says of all bounties, asked of a door that has nothing but them, and the bounties as they are in the code. */
async function bountyTexts(): Promise<Record<string, unknown>> {
  const dataDir = mkdtempSync(join(tmpdir(), 'door-texts-'));
  const none = async (): Promise<never> => { throw new Error('this door has no hosts'); };
  const app = doorApp({
    offers: async () => [], api: () => ({ open: none, tick: none, status: none, output: none, outputPart: none, spent: () => 0n }), registry: new HostRegistry(join(dataDir, 'hosts.json')), ledger: new DoorLedger(join(dataDir, 'ledger.json')), x402: 'free-for-tests', dataDir, webDir: join(dataDir, 'none'),
    bounties: { store: new BountyStore(join(dataDir, 'claims.jsonl'), Date.now), opensAt: 0, firstParty: new Set(), recurring: new Map(RECURRING_BOUNTIES.map(({ id }) => [id, 0])) },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/bounties`);
    const { paidFrom, rules, recurringRules } = (await answer.json()) as Record<string, unknown>;
    return { paidFrom, rules, recurringRules, bounties: [...BOUNTIES, ...RECURRING_BOUNTIES] };
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dataDir, { recursive: true });
  }
}

/** What the gate says of a tick and of a rent, without what the door puts in: the URL, `accepts`, and the lease's id, which is a member of `pathParams`. */
async function requiredTexts(): Promise<Record<string, unknown>> {
  // The key holds nothing and signs nothing: a scheme has to have one.
  const cfg: X402Config = { payTo: `0x${'0'.repeat(38)}b1`, network: 'eip155:8453', facilitatorUrl: 'http://127.0.0.1:9', claimKey: `0x${'11'.repeat(32)}`, channelDir: '.' };
  const app = express();
  app.use(gateFor(cfg, () => 1n, true));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const of = async (path: string): Promise<Record<string, unknown>> => {
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method: 'POST' });
      const { resource, extensions } = decodePaymentRequiredHeader(answer.headers.get('payment-required') ?? '');
      const { url: _, ...rest } = resource;
      return { resource: rest, extensions };
    };
    return { tick: await of(`/v1/leases/${'a'.repeat(32)}/ticks`), rent: await of('/v1/rent') };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Each file by its name. */
export async function doorTexts(): Promise<Record<string, unknown>> {
  return {
    'openapi.json': { plain: openApiPieces(false), sleep: openApiPieces(true) },
    'terms.json': { homeTerms: RENTER_TERMS, referralHow: REFERRAL_HOW },
    'mcp.json': await mcpTexts(),
    'bounties.json': await bountyTexts(),
    'required.json': await requiredTexts(),
  };
}

export async function writeDoorTexts(folder: string): Promise<void> {
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of Object.entries(await doorTexts())) writeFileSync(join(folder, name), `${JSON.stringify(text)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  if (folder === undefined || process.argv.length > 3) {
    console.error('usage: tsx scripts/door-texts.ts <folder>');
    process.exit(2);
  }
  await writeDoorTexts(folder);
}
