import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayPay, MAX_LEASES, payFrom } from './own-leases.js';

const id = (n: number) => n.toString(16).padStart(32, '0');
function memory(): Storage {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) } as unknown as Storage;
}

test('a lease this browser has not opened or agreed to pay is not one it may pay', () => {
  const store = memory();
  assert.equal(mayPay(id(1), store), false);
  payFrom(id(1), store);
  assert.equal(mayPay(id(1), store), true);
  assert.equal(mayPay(id(2), store), false);
});

test('only the newest are kept', () => {
  const store = memory();
  for (let n = 0; n <= MAX_LEASES; n++) payFrom(id(n), store);
  assert.equal(mayPay(id(MAX_LEASES), store), true);
  assert.equal(mayPay(id(0), store), false);
});

test('a damaged list counts as empty, and is written again', () => {
  for (const bad of ['{', '"x"', '{"a":1}', 'null', `[1,"${id(3)}x"]`]) {
    const store = memory();
    store.setItem('charter-pay-leases', bad);
    assert.equal(mayPay(id(3), store), false, bad);
    payFrom(id(3), store);
    assert.equal(mayPay(id(3), store), true, bad);
  }
});

test('with no storage, or a full one, the page is still told yes for the leases of this visit', () => {
  payFrom(id(7), undefined);
  assert.equal(mayPay(id(7), undefined), true);
  assert.equal(mayPay(id(8), undefined), false);
  const full = { getItem: () => null, setItem: () => { throw new Error('quota'); } } as unknown as Storage;
  payFrom(id(9), full);
  assert.equal(mayPay(id(9), full), true);
});
