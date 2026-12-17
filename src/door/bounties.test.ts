import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOUNTIES, BountyStore, bountiesCommand, bountyById, parseBountiesOpenAt, validateClaim } from './bounties.js';

const dir = () => mkdtempSync(join(tmpdir(), 'bounties-'));
const PAYOUT = '0x' + '77'.repeat(20);
const LEASE = 'a'.repeat(32);
const TX = '0x' + 'ee'.repeat(32);

test('bounty copy ships no em dashes and pays 14 USDC in all', () => {
  const text = JSON.stringify(BOUNTIES);
  assert.equal(text.includes('—'), false);
  assert.equal(BOUNTIES.reduce((s, b) => s + Number(b.payMicro), 0), 14_000_000);
});

test('validateClaim lowercases the wallet and tx and keeps the checked url', () => {
  const v = validateClaim(bountyById('paid-inference')!, { payoutWallet: PAYOUT.toUpperCase().replace('0X', '0x'), leaseId: LEASE, txHash: TX.toUpperCase().replace('0X', '0x') });
  assert.ok(v.ok);
  assert.equal(v.claim.payoutWallet, PAYOUT);
  assert.equal(v.claim.txHash, TX);
  const w = validateClaim(bountyById('watch-door')!, { payoutWallet: PAYOUT, leaseId: LEASE, url: 'https://user:pw@example.test/' });
  assert.equal(w.ok, false);
});

test('the store survives a reload, pays once per bounty, and the command marks paid and rejected', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const b = s.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  assert.ok(s.tokenOk(a.claimId, 'tok'));
  assert.equal(s.tokenOk(a.claimId, 'tok2'), false);
  const out: string[] = [];
  const env = { CHARTER_DATA_DIR: d };
  assert.equal(bountiesCommand(['paid', a.claimId, '0x' + 'ab'.repeat(32)], env, () => 9, (m) => out.push(m)), 0);
  assert.equal(bountiesCommand(['paid', b.claimId, '0x' + 'cd'.repeat(32)], env, () => 9, (m) => out.push(m)), 1);
  assert.match(out.at(-1)!, /already paid/);
  assert.equal(bountiesCommand(['reject', b.claimId, 'taken', 'already'], env, () => 9, (m) => out.push(m)), 0);
  const again = new BountyStore(file, () => 10);
  assert.equal(again.get(a.claimId)!.state, 'paid');
  assert.equal(again.get(b.claimId)!.state, 'rejected');
  assert.equal(again.get(b.claimId)!.reason, 'taken already');
  assert.equal(bountiesCommand(['show', a.claimId], env, () => 9, (m) => out.push(m)), 0);
  assert.equal(out.at(-1)!.includes('tokenHash'), false);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 4);
});

test('parseBountiesOpenAt: unset is off, a real ISO time opens, a day that does not exist is refused', () => {
  assert.equal(parseBountiesOpenAt(undefined), undefined);
  assert.equal(parseBountiesOpenAt('  '), undefined);
  assert.equal(parseBountiesOpenAt('2026-12-15T00:00:00Z'), Date.UTC(2026, 11, 15));
  assert.throws(() => parseBountiesOpenAt('soon'), /CHARTER_BOUNTIES_OPEN_AT/);
  assert.throws(() => parseBountiesOpenAt('2026-04-31T00:00:00Z'), /CHARTER_BOUNTIES_OPEN_AT/);
  assert.equal(parseBountiesOpenAt('2028-02-29T00:00:00Z'), Date.UTC(2028, 1, 29));
});
