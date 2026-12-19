// The real payment side: x402 `exact` in USDC on Base, to the home's own wallet, checked and settled through a
// facilitator. The same steps as examples/self-paying-seller, which took a paid call on Base mainnet.
import type { IncomingMessage } from 'node:http';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { FacilitatorResponseError, HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import type { Answer, Payments, Settled } from './server.js';

export const NETWORK = 'eip155:8453';
export const DEFAULT_FACILITATOR = 'https://facilitator.payai.network';

class Adapter {
  constructor(private readonly req: IncomingMessage) {}
  getHeader(name: string): string | undefined {
    const v = this.req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  }
  getMethod(): string {
    return this.req.method ?? 'GET';
  }
  getPath(): string {
    return (this.req.url ?? '/').split('?')[0]!;
  }
  getUrl(): string {
    return `${this.getHeader('x-forwarded-proto') ?? 'http'}://${this.getHeader('host') ?? 'localhost'}${this.req.url ?? '/'}`;
  }
  getAcceptHeader(): string {
    return this.getHeader('accept') ?? '';
  }
  getUserAgent(): string {
    return this.getHeader('user-agent') ?? '';
  }
}

/** `price` in x402 syntax ("$0.05"). Resolves once the facilitator has said it supports the route. */
export async function x402Payments(o: { payTo: string; price: string; facilitatorUrl?: string }): Promise<Payments> {
  const facilitator = new HTTPFacilitatorClient({ url: o.facilitatorUrl ?? DEFAULT_FACILITATOR });
  const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
  const x402 = new x402HTTPResourceServer(resourceServer, {
    'POST /v1/fit': {
      description: 'Run an install script in a fresh Charter home and report the memory, disk and time it took',
      mimeType: 'application/json',
      accepts: [{ scheme: 'exact', network: NETWORK, price: o.price, payTo: o.payTo, maxTimeoutSeconds: 120 }],
    },
  });
  await x402.initialize();

  const refused = (e: unknown): Answer => {
    if (e instanceof FacilitatorResponseError) return { status: 502, body: { error: 'facilitator', hint: e.message.slice(0, 200) } };
    throw e;
  };

  return {
    async check(req) {
      const adapter = new Adapter(req);
      const context = { adapter, path: adapter.getPath(), decodedPath: adapter.getPath(), method: adapter.getMethod(), paymentHeader: adapter.getHeader('payment-signature') || adapter.getHeader('x-payment') };
      let result: Awaited<ReturnType<typeof x402.processHTTPRequest>>;
      try {
        result = await x402.processHTTPRequest(context);
      } catch (e) {
        return { kind: 'reject', answer: refused(e) };
      }
      if (result.type === 'payment-error') return { kind: 'reject', answer: result.response as Answer };
      if (result.type !== 'payment-verified') return { kind: 'reject', answer: { status: 500, body: { error: 'internal' } } };
      const verified = result;
      return {
        kind: 'paid',
        settle: async (responseBody): Promise<Settled> => {
          const responseHeaders = { 'cache-control': 'private, no-store' };
          try {
            const s = await x402.processSettlement(verified.paymentPayload, verified.paymentRequirements, verified.declaredExtensions, { request: context, responseBody, responseHeaders });
            if (!s.success) return { ok: false, answer: s.response as Answer };
            let payer: string | undefined;
            let tx: string | undefined;
            try {
              const receipt = decodePaymentResponseHeader(s.headers['PAYMENT-RESPONSE'] ?? '');
              payer = receipt.payer;
              tx = receipt.transaction;
            } catch {
              // A receipt that does not decode changes nothing: the settlement succeeded.
            }
            return { ok: true, headers: s.headers, ...(payer ? { payer } : {}), ...(tx ? { tx } : {}) };
          } catch (e) {
            const err = e as { name?: string; errorReason?: string; errorMessage?: string; payer?: string; transaction?: string; network?: string };
            if (err?.name === 'SettleError') {
              // The facilitator refused the transfer (the usual cause: the buyer holds too little USDC).
              const refusal = { success: false as const, errorReason: err.errorReason, errorMessage: err.errorMessage, payer: err.payer, transaction: err.transaction ?? '', network: (err.network ?? NETWORK) as `${string}:${string}` };
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const built = await (x402 as any).buildSettlementFailureResponse({ ...refusal, headers: (x402 as any).createSettlementHeaders(refusal) }, { request: context, responseBody, responseHeaders });
              return { ok: false, answer: built as Answer };
            }
            return { ok: false, answer: refused(e) };
          }
        },
      };
    },
  };
}
