/**
 * A fake Charter door for the tests: one `node:http` server on 127.0.0.1 that answers the calls charter-mcp
 * makes for this run, and never asks for a payment. It also answers the JSON-RPC calls of the Base RPC
 * charter-mcp reads the wallet's USDC balance with, so nothing in the test leaves the machine.
 *
 * Every request is recorded (`seen`), in order, with its headers and body, so a test can show what was
 * called, what was sent, and that no request carried a payment.
 */
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface Seen {
  method: string;
  path: string;
  /** Header names in lower case. */
  headers: Record<string, string>;
  body: string;
}

export interface FakeDoorOptions {
  /** What `GET /v1/offers` answers. Default: one host with a home to spare at 0.012 USDC an hour. */
  offers?: { status: number; body: unknown };
  /** What `POST /v1/rent` answers instead of an open lease. */
  rent?: { status: number; body: unknown };
  /** What `POST /v1/leases/<id>/ticks` answers instead of a paid interval. */
  ticks?: { status: number; body: unknown };
  /** The read of the lease on which the door publishes the SSH address (default 2). */
  sshOnRead?: number;
  /** The state of the lease (default `running`). */
  state?: string;
  /** A settlement transaction the door's `PAYMENT-RESPONSE` header names, as the real one does once a payment settles. */
  tx?: string;
}

export const LEASE_ID = '0f'.repeat(16);
export const SSH = { host: '203.0.113.7', port: 22042 };
const PAY_TO = `0x${'11'.repeat(20)}`;
const SIGNER = `0x${'22'.repeat(20)}`;

export function homeOffer(free = 1): Record<string, unknown> {
  return {
    offerId: `${'f'.repeat(64)}:fake-1`,
    tickPrice: '12000',
    intervalSeconds: 3600,
    cpu: 1,
    memoryMiB: 1024,
    images: ['charter-job-python', 'charter-home'],
    hiddenHost: false,
    hiddenEgress: false,
    home: { diskGiB: 10, retentionDays: 7, slots: 2, root: true, http: true, free, tested: true },
    operator: 'independent',
    record: { probesPassed: 3, leasesFinished: 1, successRate: 1, new: true },
  };
}

const HOUR = 3_600_000;

export interface FakeDoor {
  url: string;
  /** The JSON-RPC endpoint, on the same server, for `CHARTER_BASE_RPC`. */
  rpc: string;
  leaseId: string;
  seen: Seen[];
  close: () => Promise<void>;
}

export async function startFakeDoor(o: FakeDoorOptions = {}): Promise<FakeDoor> {
  const seen: Seen[] = [];
  let leaseReads = 0;
  let paidThrough = 0;
  let intervals = 0;
  const reply = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const receipt = (): Record<string, string> =>
    o.tx ? { 'payment-response': Buffer.from(JSON.stringify({ success: true, transaction: o.tx, network: 'eip155:8453' })).toString('base64') } : {};
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seen.push({ method: req.method ?? '', path: url.pathname, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), body });
      const json = () => (body ? JSON.parse(body) : {});
      if (req.method === 'GET' && url.pathname === '/v1/door') return reply(res, 200, { payTo: PAY_TO, network: 'eip155:8453', receiptSigner: SIGNER, name: 'fake door' });
      if (req.method === 'GET' && url.pathname === '/v1/offers') return o.offers ? reply(res, o.offers.status, o.offers.body) : reply(res, 200, [homeOffer()]);
      if (req.method === 'POST' && url.pathname === '/v1/rent') {
        if (o.rent) return reply(res, o.rent.status, o.rent.body);
        paidThrough = Date.now() + HOUR;
        intervals = 1;
        return reply(res, 200, { leaseId: LEASE_ID, offerId: `${'f'.repeat(64)}:fake-1`, paidIntervals: intervals, paidThrough }, receipt());
      }
      const lease = /^\/v1\/leases\/([0-9a-f]{32})$/.exec(url.pathname);
      if (req.method === 'GET' && lease) {
        if (lease[1] !== LEASE_ID) return reply(res, 404, { error: 'not_found' });
        leaseReads += 1;
        const ssh = leaseReads >= (o.sshOnRead ?? 2);
        return reply(res, 200, {
          lease: {
            state: o.state ?? 'running',
            paidIntervals: intervals,
            paidThrough,
            ...(ssh ? { access: { ssh: SSH } } : {}),
          },
          offer: { offerId: `${'f'.repeat(64)}:fake-1`, tickPrice: '12000' },
        });
      }
      const ticks = /^\/v1\/leases\/([0-9a-f]{32})\/ticks$/.exec(url.pathname);
      if (req.method === 'POST' && ticks) {
        if (o.ticks) return reply(res, o.ticks.status, o.ticks.body);
        const { index } = json() as { index: number };
        if (ticks[1] !== LEASE_ID || index !== intervals) return reply(res, 409, { error: 'busy' });
        paidThrough += HOUR;
        intervals += 1;
        return reply(res, 200, { paidIntervals: intervals, paidThrough }, receipt());
      }
      if (req.method === 'POST' && url.pathname === '/rpc') {
        const { id, method } = json() as { id: number; method: string };
        const result = method === 'eth_chainId' ? '0x2105' : `0x${'0'.repeat(64)}`;
        return reply(res, 200, { jsonrpc: '2.0', id, result });
      }
      return reply(res, 404, { error: 'not_found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    rpc: `http://127.0.0.1:${port}/rpc`,
    leaseId: LEASE_ID,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Whether a request carried a signed x402 payment. */
export const paid = (s: Seen): boolean => 'payment-signature' in s.headers || 'x-payment' in s.headers;

/** An SSH public key line made in the test: a throwaway ed25519 pair, in the OpenSSH wire format charter-mcp checks. */
export function throwawaySshKey(): { line: string; privatePem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const field = (b: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const blob = Buffer.concat([field(Buffer.from('ssh-ed25519')), field(spki)]);
  return { line: `ssh-ed25519 ${blob.toString('base64')} made-in-test`, privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
