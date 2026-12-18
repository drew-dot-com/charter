import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOUNTIES, BountyStore, bountiesCommand, bountyById, bountyStatus, publicBounty, slotsOf, validateClaim } from './bounties.js';

const dir = () => mkdtempSync(join(tmpdir(), 'bounties-'));
const PAYOUT = '0x' + '77'.repeat(20);
const LEASE = 'a'.repeat(32);
const TX = '0x' + 'ee'.repeat(32);

test('bounty copy ships no em dashes and pays 23 USDC in all (rent-cold has 4 slots)', () => {
  const text = JSON.stringify(BOUNTIES);
  assert.equal(text.includes('—'), false);
  assert.equal(BOUNTIES.reduce((s, b) => s + Number(b.payMicro) * slotsOf(b), 0), 23_000_000);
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

test('rent-cold pays 4 different wallets, then is taken; a wallet is paid once', () => {
  const d = dir();
  const s = new BountyStore(join(d, 'bounty-claims.jsonl'), () => 5);
  const b = bountyById('rent-cold')!;
  const w = (i: number) => '0x' + String(i).repeat(40).slice(0, 40);
  const tx = (i: number) => '0x' + String(i).repeat(64).slice(0, 64);
  const claims = [1, 2, 3, 4, 5].map((i) => s.add('rent-cold', { payoutWallet: w(i), leaseId: String(i).repeat(32).slice(0, 32), report: 'r' }, 't' + i));
  const twice = s.add('rent-cold', { payoutWallet: w(1), leaseId: 'f'.repeat(32), report: 'r' }, 'tt');
  s.markPaid(claims[0]!.claimId, tx(1));
  assert.throws(() => s.markPaid(twice.claimId, tx(9)), /already paid to wallet/);
  for (const i of [1, 2]) s.markPaid(claims[i]!.claimId, tx(i + 1));
  assert.equal(bountyStatus(s, b, 0, 10), 'open');
  assert.equal(publicBounty(s, b, 0, 10).slotsLeft, 1);
  s.markPaid(claims[3]!.claimId, tx(4));
  assert.equal(bountyStatus(s, b, 0, 10), 'taken');
  assert.deepEqual(publicBounty(s, b, 0, 10).payoutTxs, [1, 2, 3, 4].map(tx));
  assert.throws(() => s.markPaid(claims[4]!.claimId, tx(5)), /already paid to claim/);
});

test('a record the other process appends during add() is seen by the next read, not counted as read', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  // The command process marks a paid while this store is inside add() for b: after its load, before its
  // append. The now() call sits exactly there, so it stands in for the other process.
  let raced = false;
  const racing = new BountyStore(file, () => {
    if (!raced) {
      raced = true;
      appendFileSync(file, JSON.stringify({ ...a, state: 'paid', payoutTx: '0x' + 'ab'.repeat(32), updatedAt: 99 }) + '\n');
    }
    return t++;
  });
  racing.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  assert.equal(racing.get(a.claimId)!.state, 'paid');
});

test('a record glued onto a torn line during load() is recovered, not lost', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  // A crash left a torn last line; while a load was ending it, the command process appended its paid
  // record, which landed glued onto the partial with no newline between.
  appendFileSync(file, '{"claimId":"torn');
  appendFileSync(file, JSON.stringify({ ...a, state: 'paid', payoutTx: '0x' + 'ab'.repeat(32), updatedAt: 99 }) + '\n');
  assert.equal(s.get(a.claimId)!.state, 'paid');
  assert.equal(new BountyStore(file, () => 10).get(a.claimId)!.state, 'paid');
  assert.throws(() => s.markPaid(a.claimId, '0x' + 'cd'.repeat(32)), /not pending/);
});

test('a paid record glued to the next record without its newline is recovered, not dropped', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  // The paid record's write landed every JSON byte but not the final newline, so the next claim's
  // record is glued onto the same line. Both records are whole; neither may be dropped on reload.
  appendFileSync(file, JSON.stringify({ ...a, state: 'paid', payoutTx: '0x' + 'ab'.repeat(32), updatedAt: 99 }));
  const b = { ...a, claimId: 'b'.repeat(32), payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), createdAt: 100, updatedAt: 100 };
  appendFileSync(file, JSON.stringify(b) + '\n');
  const fresh = new BountyStore(file, () => 10);
  assert.equal(fresh.get(a.claimId)!.state, 'paid');
  assert.equal(fresh.get(b.claimId)!.state, 'pending');
  assert.throws(() => fresh.markPaid(a.claimId, '0x' + 'cd'.repeat(32)), /not pending/);
});
