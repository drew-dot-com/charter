import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { realGate } from '../door/x402.js';
import { buildSchemes, type Gate, type X402Config } from '../x402/seller.js';

/** The door's gate with a facilitator that is not asked, and that lists both schemes, or `exact` alone. Any lease and any rent has a price. */
export function gateFor(cfg: X402Config, priceOf: (leaseId: string) => bigint, hasBatch: boolean, facilitator: Partial<FacilitatorClient> = {}): Gate {
  const no = async (): Promise<never> => { throw new Error('nobody is asked here'); };
  const kinds = [...(hasBatch ? ['batch-settlement'] : []), 'exact'].map((scheme) => ({ x402Version: 2, scheme, network: cfg.network }));
  const schemes = buildSchemes(cfg);
  const server = new x402ResourceServer({ verify: no, settle: no, getSupported: async () => ({ kinds, extensions: [], signers: {} }), ...facilitator })
    .register(cfg.network, schemes.batch).register(cfg.network, new ExactEvmScheme());
  return realGate(cfg, priceOf, { ...schemes, server }, hasBatch, async () => priceOf(''));
}
