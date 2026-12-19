/**
 * A fake Charter door for the tests: one HTTP server on 127.0.0.1 that answers the five requests
 * charter-mcp makes for this plugin, with x402's own shape (a 402 that names the price, then a 200
 * once a signed payment header arrives). It never verifies a signature, never settles anything and
 * never opens a connection to anything but the loopback it listens on, so nothing is paid.
 *
 * It records every request it gets, so a test can show that a refusal came before any request
 * that could pay.
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const PAY_TO = '0x' + randomBytes(20).toString('hex');
export const OFFER_ID = `${randomBytes(32).toString('hex')}:fake-1`;
export const LEASE_ID = randomBytes(16).toString('hex');
export const TX = () => '0x' + randomBytes(32).toString('hex');

/** The test's one machine: 0.012 USDC an hour (the door states prices in micro-USDC), a home with slots free. */
export function offer(priceMicro = '12000', home = { diskGiB: 10, retentionDays: 7, slots: 6, root: true, http: true, free: 3, tested: true }, extra = {}) {
  return {
    offerId: OFFER_ID,
    tickPrice: String(priceMicro),
    intervalSeconds: 3600,
    cpu: 1,
    memoryMiB: 1024,
    images: ['charter-job-fetch', 'charter-job-python', 'charter-home', 'charter-hermes'],
    hiddenHost: false,
    hiddenEgress: true,
    home,
    operator: 'independent',
    record: { probesPassed: 21, leasesFinished: 20, successRate: 0.9, new: false },
    ...extra,
  };
}

/**
 * Starts the door.
 *
 * - `offers`: what GET /v1/offers lists (one machine by default).
 * - `sshAt`: the lease read after which the home's SSH address is published (0: at once).
 * - `refusePayments`: answer 402 even to a paid request, with x402's own reason header, as the real
 *   door does when the facilitator turns a payment down.
 * - `leaseState`: the state the lease reads show (`running` by default).
 */
export async function startFakeDoor({ offers = [offer()], sshAt = 0, refusePayments = false, leaseState = 'running' } = {}) {
  /** Every request: method, path, whether it carried a payment header, and what the payment said. */
  const calls = [];
  let leaseReads = 0;
  let paidIntervals = 0;
  const paidThrough = () => Date.now() + (paidIntervals + 1) * 3_600_000;

  /** x402 v2's 402: the requirements ride in the PAYMENT-REQUIRED header (base64 JSON), with the same document as the body. */
  const paymentRequired = (url) => {
    const doc = {
      x402Version: 2,
      error: 'payment required',
      resource: { url, description: 'Charter', mimeType: 'application/json' },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: String(offers[0].tickPrice),
          asset: USDC,
          payTo: PAY_TO,
          maxTimeoutSeconds: 60,
          extra: { name: 'USD Coin', version: '2' },
        },
      ],
    };
    return { header: Buffer.from(JSON.stringify(doc)).toString('base64'), body: JSON.stringify(doc) };
  };
  const answer402 = (res, url, reason) => {
    const required = paymentRequired(url);
    res.writeHead(402, { 'content-type': 'application/json', 'payment-required': required.header, ...(reason ? { 'payment-required-reason': reason } : {}) });
    res.end(required.body);
  };

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, `http://127.0.0.1:${server.address().port}`);
      const header = req.headers['x-payment'] ?? req.headers['payment-signature'];
      let payment;
      if (typeof header === 'string') {
        const p = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
        payment = { to: p.payload?.authorization?.to, from: p.payload?.authorization?.from, micro: p.payload?.authorization?.value, signature: p.payload?.signature };
      }
      calls.push({ method: req.method, path: url.pathname, paid: payment !== undefined, payment, body: chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined });

      if (req.method === 'GET' && url.pathname === '/v1/offers') return json(res, 200, offers);
      if (req.method === 'GET' && url.pathname === '/v1/door') return json(res, 200, { payTo: PAY_TO, network: 'eip155:8453' });
      if (req.method === 'GET' && url.pathname === `/v1/leases/${LEASE_ID}`) {
        leaseReads += 1;
        const ssh = leaseReads > sshAt ? { host: 'home.example.net', port: 22000, user: 'tenant' } : undefined;
        return json(res, 200, { lease: { state: leaseState, ...(leaseState === 'closed' ? { closedReason: 'the paid time ran out' } : {}), paidIntervals, paidThrough: paidThrough() - 3_600_000, ...(ssh ? { access: { ssh } } : {}) }, offer: { offerId: OFFER_ID, tickPrice: offers[0].tickPrice } });
      }
      if (req.method === 'POST' && (url.pathname === '/v1/rent' || url.pathname === `/v1/leases/${LEASE_ID}/ticks`)) {
        const full = `http://127.0.0.1:${server.address().port}${url.pathname}`;
        if (payment === undefined) return answer402(res, full);
        if (refusePayments) {
          // The real door's refusal: a 402 whose PAYMENT-REQUIRED header carries the facilitator's reason.
          const required = paymentRequired(full);
          const doc = JSON.parse(Buffer.from(required.header, 'base64').toString('utf8'));
          doc.error = 'invalid signature';
          res.writeHead(402, { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(doc)).toString('base64') });
          return res.end(required.body);
        }
        paidIntervals += 1;
        const tx = TX();
        const receipt = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: 'eip155:8453', payer: payment.from })).toString('base64');
        const body = url.pathname === '/v1/rent' ? { leaseId: LEASE_ID, offer: { offerId: OFFER_ID, tickPrice: offers[0].tickPrice }, paidThrough: paidThrough() } : { index: paidIntervals - 1, paidThrough: paidThrough() };
        return json(res, 200, body, { 'payment-response': receipt, 'x-payment-response': receipt });
      }
      return json(res, 404, { error: 'not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    get paidIntervals() {
      return paidIntervals;
    },
    /** Every POST: the requests that could have paid (a 402 comes before each signed one). */
    posts: () => calls.filter((c) => c.method === 'POST'),
    /** The requests that arrived with a signed payment: a payment left the wallet for each of these. */
    signedPayments: () => calls.filter((c) => c.paid),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}
