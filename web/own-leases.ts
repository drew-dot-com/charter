/**
 * The leases this browser pays for: those it opened, and those its user said yes to on the lease page. A lease's address
 * is a link anyone can send, and the page signs payments with no wallet prompt once a channel is open, so a lease that is
 * not listed here is shown and not paid.
 */

const KEY = 'charter-pay-leases';
/** The newest leases kept. */
export const MAX_LEASES = 200;
const LEASE_ID = /^[0-9a-f]{32}$/;

/** Said in this visit: what is left when the browser keeps no storage. */
const visit = new Set<string>();

function kept(store: Pick<Storage, 'getItem'> | undefined): string[] {
  try {
    const list: unknown = JSON.parse(store?.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && LEASE_ID.test(x)) : [];
  } catch {
    return [];
  }
}

/** Whether this browser may pay for the lease without asking. */
export const mayPay = (id: string, store: Pick<Storage, 'getItem'> | undefined): boolean => (store ? kept(store).includes(id) : false) || visit.has(id);

/** This browser pays for the lease from now on. */
export function payFrom(id: string, store: Pick<Storage, 'getItem' | 'setItem'> | undefined): void {
  try {
    if (!store) throw new Error('no storage');
    store.setItem(KEY, JSON.stringify([...kept(store).filter((x) => x !== id), id].slice(-MAX_LEASES)));
  } catch {
    visit.add(id);
  }
}
