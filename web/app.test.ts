// app.ts against a minimal fake DOM: the rent form, with the lease-open answer held back.
import assert from 'node:assert/strict';
import test from 'node:test';

class El {
  children: any[] = [];
  parent: El | undefined;
  listeners = new Map<string, Function[]>();
  style: Record<string, string> = {};
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  checked = false;
  type = '';
  id = '';
  htmlFor = '';
  placeholder = '';
  rows = 0;
  spellcheck = true;
  href = '';
  target = '';
  rel = '';
  alt = '';
  src = '';
  name = '';
  selected = false;
  constructor(public tag: string) {}
  append(...kids: any[]) {
    for (const k of kids) {
      if (k instanceof El) k.parent = this;
      this.children.push(k);
    }
  }
  replaceChildren(...kids: any[]) {
    this.children = [];
    this.append(...kids);
  }
  insertBefore(kid: any, ref: any) {
    const i = this.children.indexOf(ref);
    if (kid instanceof El) kid.parent = this;
    this.children.splice(i < 0 ? this.children.length : i, 0, kid);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = undefined;
  }
  addEventListener(name: string, fn: Function) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  setAttribute() {}
  focus() {}
  set textContent(v: string) { this.children = v ? [v] : []; }
  get textContent(): string {
    return this.children.map((c) => (c instanceof El ? c.textContent : String(c))).join('');
  }
}

const app = new El('div');
const net = new El('div');
const storeMap = new Map<string, string>();
const storage = {
  getItem: (k: string) => storeMap.get(k) ?? null,
  setItem: (k: string, v: string) => void storeMap.set(k, v),
  removeItem: (k: string) => void storeMap.delete(k),
  key: () => null,
  length: 0,
};
let resolveLease!: (v: any) => void;
const leasePost = new Promise<any>((r) => { resolveLease = r; });
const calls: string[] = [];
const reply = (status: number, body: unknown) => ({ status, json: async () => body });
const offer = {
  offerId: 'host1:offer1', cpu: 1, memoryMiB: 1024, intervalSeconds: 3600,
  tickPrice: '7000', hiddenHost: false, images: ['charter-job-python'],
};
const fakeFetch = async (path: string, init?: any) => {
  calls.push(`${init?.method ?? 'GET'} ${path}`);
  if (path === '/v1/dev') return reply(200, {});
  if (path === '/v1/offers') return reply(200, [offer]);
  if (path === '/v1/recent') return reply(200, []);
  if (path === '/v1/leases' && init?.method === 'POST') return leasePost;
  return reply(404, { error: 'not_found' });
};

const g = globalThis as any;
g.window = g;
g.document = {
  createElement: (tag: string) => new El(tag),
  getElementById: (id: string) => (id === 'app' ? app : id === 'net' ? net : null),
};
g.location = { hash: '', origin: 'http://localhost' };
g.localStorage = storage;
g.fetch = fakeFetch;
g.addEventListener = () => {};
g.dispatchEvent = () => true;

const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const findAll = (root: El, pred: (e: El) => boolean, out: El[] = []): El[] => {
  if (pred(root)) out.push(root);
  for (const c of root.children) if (c instanceof El) findAll(c, pred, out);
  return out;
};
const button = (label: string) => findAll(app, (e) => e.tag === 'button' && e.textContent === label)[0]!;
const click = (e: El) => { for (const fn of e.listeners.get('click') ?? []) fn(); };

test('cancel while the lease is opening does not record pay-from or navigate to the lease', async () => {
  await import('./app.js');
  await tick();
  click(button('Rent'));
  await tick();
  const form = findAll(app, (e) => e.tag === 'form')[0]!;
  for (const fn of form.listeners.get('submit') ?? []) fn({ preventDefault() {} });
  await tick();
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST /v1/leases']);

  click(button('Cancel'));
  assert.equal(findAll(app, (e) => e.tag === 'form').length, 0, 'form removed by Cancel');
  assert.equal(button('Rent').disabled, false, 'Rent re-enabled by Cancel');

  const leaseId = 'a'.repeat(32);
  resolveLease(reply(200, { leaseId }));
  await tick();

  // The lease may exist on the server, but this browser cancelled: it must not pay for it or go to it.
  assert.equal(g.location.hash, '');
  assert.equal(storeMap.get('charter-pay-leases'), undefined);
});
