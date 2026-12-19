import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSources } from './sources.js';

const dir = (): string => mkdtempSync(join(tmpdir(), 'social-src-'));
const lease = { leaseId: 'L1', payer: '0xabc', ticksPaidByRenter: 2, losses: '0', createdAt: 1 };

test('readSources reads all four files', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([lease]));
  writeFileSync(join(d, 'tick-txs.jsonl'), JSON.stringify({ leaseId: 'L1', tick: 1, tx: '0x1', at: 5 }) + '\n');
  writeFileSync(join(d, 'grants.jsonl'),
    JSON.stringify({ grantId: 'G1', state: 'queued' }) + '\n' + JSON.stringify({ grantId: 'G1', state: 'active' }) + '\n');
  writeFileSync(join(d, 'hosts.json'), JSON.stringify({ hosts: [{ hostId: 'h1', probes: { passed: 1 } }], homes: {} }));
  const s = readSources(d);
  assert.ok(!('error' in s));
  assert.equal(s.leases.length, 1);
  assert.equal(s.tickTxs.length, 1);
  assert.equal(s.grants.length, 1);
  assert.equal(s.grants[0]!.state, 'active');
  assert.equal(s.hosts[0]!.hostId, 'h1');
});

test('readSources returns { error } on truncated ledger JSON', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), '[{"leaseId":"L1","pay');
  assert.ok('error' in readSources(d));
});

test('readSources returns { error } on a missing ledger file', () => {
  assert.ok('error' in readSources(dir()));
});

test('readSources tolerates a missing tick-txs.jsonl, grants.jsonl or hosts.json', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), '[]');
  const s = readSources(d);
  assert.ok(!('error' in s));
  assert.deepEqual([s.leases, s.grants, s.hosts, s.tickTxs], [[], [], [], []]);
});

test('readSources skips malformed jsonl lines', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), '[]');
  writeFileSync(join(d, 'grants.jsonl'), 'not json\n' + JSON.stringify({ grantId: 'G1', state: 'active' }) + '\n{"grantId":"G2","sta');
  writeFileSync(join(d, 'tick-txs.jsonl'), '{bad\n' + JSON.stringify({ leaseId: 'L', tick: 1, tx: 't', at: 1 }) + '\n');
  const s = readSources(d);
  assert.ok(!('error' in s));
  assert.deepEqual(s.grants.map((g) => g.grantId), ['G1']);
  assert.equal(s.tickTxs.length, 1);
});

test('readSources reads the opt-in code hashes and skips anything else on those lines', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), '[]');
  assert.deepEqual((readSources(d) as { optinCodes: unknown[] }).optinCodes, []);
  writeFileSync(join(d, 'optin-codes.jsonl'), [JSON.stringify({ kind: 'lease', id: 'L1', hash: 'h1' }), '{torn', JSON.stringify({ kind: 'host', id: 'x', hash: 'h' }), JSON.stringify({ kind: 'grant', id: 'G1', hash: 'h2' })].join('\n'));
  assert.deepEqual((readSources(d) as { optinCodes: unknown[] }).optinCodes, [{ kind: 'lease', id: 'L1', hash: 'h1' }, { kind: 'grant', id: 'G1', hash: 'h2' }]);
});

const BILLER = '0x17F2000000000000000000000000000000000001';
const allow = (o: Record<string, unknown>) => JSON.stringify({ allowanceId: 'A1', homeId: 'H1', state: 'active', createdAt: 10, updatedAt: 10, ...o }) + '\n';

test('a lease paid by the allowance biller takes the payer of the account behind the allowance', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([{ ...lease, payer: BILLER.toLowerCase(), homeId: 'H1', createdAt: 50 }]));
  writeFileSync(join(d, 'allowances.jsonl'), allow({ state: 'waiting' }) + allow({ account: '0xAccount' }));
  const s = readSources(d, { allowAddress: BILLER });
  assert.ok(!('error' in s));
  assert.equal(s.leases[0]!.payer, '0xaccount');
});

test('the newest allowance made before the lease was last paid wins', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([{ ...lease, payer: BILLER, homeId: 'H1', createdAt: 50, lastTickAt: 90 }]));
  writeFileSync(join(d, 'allowances.jsonl'),
    allow({ account: '0xOld' }) + allow({ allowanceId: 'A2', createdAt: 40, account: '0xNew' }) + allow({ allowanceId: 'A3', createdAt: 200, account: '0xLater' }));
  const s = readSources(d, { allowAddress: BILLER });
  assert.ok(!('error' in s));
  assert.equal(s.leases[0]!.payer, '0xnew');
});

test('a biller lease with no allowance account behind it has no payer', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([
    { ...lease, payer: BILLER, homeId: 'H9' },
    { ...lease, leaseId: 'L2', payer: BILLER },
  ]));
  writeFileSync(join(d, 'allowances.jsonl'), allow({ account: '0xAccount' }));
  const s = readSources(d, { allowAddress: BILLER });
  assert.ok(!('error' in s));
  assert.equal(s.leases[0]!.payer, undefined);
  assert.equal(s.leases[1]!.payer, undefined);
});

test('other payers are untouched, and without allowAddress nothing is remapped', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([{ ...lease, homeId: 'H1' }, { ...lease, leaseId: 'L2', payer: BILLER, homeId: 'H1' }]));
  writeFileSync(join(d, 'allowances.jsonl'), allow({ account: '0xAccount' }));
  const a = readSources(d, { allowAddress: BILLER });
  assert.ok(!('error' in a));
  assert.equal(a.leases[0]!.payer, '0xabc');
  const b = readSources(d);
  assert.ok(!('error' in b));
  assert.equal(b.leases[1]!.payer, BILLER);
});

test('each biller lease takes the newest eligible allowance for its own home', () => {
  const d = dir();
  writeFileSync(join(d, 'door-ledger.json'), JSON.stringify([
    { ...lease, leaseId: 'L1', payer: BILLER, homeId: 'H1', createdAt: 50, lastTickAt: 90 },
    { ...lease, leaseId: 'L2', payer: BILLER, homeId: 'H2', createdAt: 50, lastTickAt: 90 },
    { ...lease, leaseId: 'L3', payer: BILLER, homeId: 'H3', createdAt: 50, lastTickAt: 90 },
  ]));
  writeFileSync(join(d, 'allowances.jsonl'),
    allow({ allowanceId: 'A1', homeId: 'H1', createdAt: 10, account: '0xH1Old' }) +
    allow({ allowanceId: 'A2', homeId: 'H2', createdAt: 80, account: '0xH2New' }) +
    allow({ allowanceId: 'A3', homeId: 'H1', createdAt: 40, account: '0xH1New' }) +
    allow({ allowanceId: 'A4', homeId: 'H2', createdAt: 20, account: '0xH2Old' }) +
    allow({ allowanceId: 'A5', homeId: 'H1', createdAt: 200, account: '0xH1Later' }));
  const s = readSources(d, { allowAddress: BILLER });
  assert.ok(!('error' in s));
  assert.deepEqual(s.leases.map((l) => l.payer), ['0xh1new', '0xh2new', undefined]);
});
