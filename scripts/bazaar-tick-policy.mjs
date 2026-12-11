// The payment policy for scripts/bazaar-tick.mjs, kept apart so it can be tested without
// running the script (which reads the live door at import time).

export const BASE_NETWORK = 'eip155:8453';
/** USDC on Base mainnet: the only asset the door is paid in. */
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/**
 * Of what a 402 offers, only `exact` USDC on Base, to the payee the door named at
 * `GET /v1/door`, at no more than the picked offer's one tick. Without it the x402
 * client signed whatever the 402 quoted up to its own $1 default cap, to any payee:
 * a door (or a CHARTER_DOOR_URL) quoting $1 for a 0.012 USDC tick was paid $1.
 */
export function onlyDoorTick(payTo, maxMicro) {
  return (_version, reqs) =>
    reqs.filter(
      (r) =>
        r.scheme === 'exact' &&
        r.network === BASE_NETWORK &&
        String(r.asset).toLowerCase() === BASE_USDC.toLowerCase() &&
        String(r.payTo).toLowerCase() === String(payTo).toLowerCase() &&
        /^\d+$/.test(String(r.amount)) &&
        BigInt(r.amount) <= maxMicro,
    );
}
