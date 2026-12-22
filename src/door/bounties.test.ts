import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
  assert.throws(() => racing.markPaid(a.claimId, '0x' + 'cd'.repeat(32)), /not pending/);
});

test('a claim whose append throws leaves no phantom claim behind', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  // /dev/full accepts the open and fails every write with ENOSPC, writing nothing: the append
  // throws after load() saw a size of 0, so the next load early-returns on the same size.
  symlinkSync('/dev/full', file);
  assert.throws(() => s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok'));
  unlinkSync(file);
  writeFileSync(file, '');
  assert.deepEqual(s.all(), []);
});

test('a record glued onto a torn line is salvaged, and a same-size replacement is re-read', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  writeFileSync(file, '{"claimId":"torn-prefix","bountyId":"rent' + line);
  const glued = new BountyStore(file, () => 2);
  assert.equal(glued.get(a.claimId)!.state, 'pending');
  const other = line.replace(PAYOUT, '0x' + '88'.repeat(20));
  assert.equal(other.length, line.length);
  writeFileSync(file, other);
  const future = new Date(Date.now() + 60_000);
  utimesSync(file, future, future);
  assert.equal(glued.get(a.claimId)!.payoutWallet, '0x' + '88'.repeat(20));
  // The glued record need not serialise claimId first: another writer's key order salvages too.
  const parsed = JSON.parse(line) as Record<string, unknown>;
  const reordered = JSON.stringify({ state: parsed.state, updatedAt: parsed.updatedAt, claimId: parsed.claimId, ...parsed });
  writeFileSync(file, '{"claimId":"torn-prefix","bountyId":"rent' + reordered + '\n');
  const salvaged = new BountyStore(file, () => 3);
  assert.equal(salvaged.get(a.claimId)!.state, 'pending');
});

test('salvage does not accept an inner object with a claimId as the record, but still salvages a genuine glued record', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  // A torn line whose nested object carries a string claimId (and even a known state and a
  // bountyId) is not a complete record: it has no wallet, lease, token hash or timestamps, so
  // salvage must not invent a claim from it.
  writeFileSync(file, '{"claimId":"torn-prefix","meta":{"claimId":"inner-fake","bountyId":"paid-inference","state":"paid"}\n');
  const inner = new BountyStore(file, () => 2);
  assert.equal(inner.get('inner-fake'), undefined);
  assert.deepEqual(inner.all(), []);
  // The genuine record glued onto a torn prefix still salvages: it has the full record shape.
  writeFileSync(file, '{"claimId":"torn-prefix","bountyId":"rent' + line);
  const glued = new BountyStore(file, () => 3);
  assert.equal(glued.get(a.claimId)!.state, 'pending');
  assert.equal(glued.get(a.claimId)!.payoutWallet, PAYOUT);
});

test('a non-regular or missing file clears stale claims instead of serving them', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  assert.equal(s.get(a.claimId)!.state, 'pending');
  unlinkSync(file);
  mkdirSync(file);
  assert.deepEqual(s.all(), []);
  assert.equal(s.get(a.claimId), undefined);
  rmdirSync(file);
  writeFileSync(file, line);
  assert.equal(s.get(a.claimId)!.state, 'pending');
  unlinkSync(file);
  assert.deepEqual(s.all(), []);
});

test('an older salvaged state does not resurrect over paid, and a shape-less line injects no claim', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paid = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  const older = { ...paid, state: 'pending', updatedAt: paid.updatedAt - 1 };
  appendFileSync(file, '{"claimId":"torn' + JSON.stringify(older));
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid');
  appendFileSync(file, '\n' + JSON.stringify({ claimId: 'injected' }) + '\n');
  const third = new BountyStore(file, () => 100);
  assert.equal(third.get('injected'), undefined);
  assert.equal(third.get(a.claimId)!.state, 'paid');
});
test('an equal-timestamp salvaged state does not resurrect over paid', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paid = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  const tied = { ...paid, state: 'pending' };
  appendFileSync(file, '{"claimId":"torn' + JSON.stringify(tied));
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'a same-millisecond pending must not resurrect over paid');
});

test('an equal-timestamp salvaged paid record beats pending', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const pending = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  const tiedPaid = { ...pending, state: 'paid', payoutTxHash: '0x' + 'ab'.repeat(32) };
  appendFileSync(file, '{"claimId":"torn' + JSON.stringify(tiedPaid));
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'a same-millisecond salvaged paid must beat pending');
});

test('an equal-timestamp normal line does not resurrect pending over paid or rejected', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paid = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...paid, state: 'pending' }) + '\n');
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'a same-millisecond normal pending line must not resurrect over paid');
  const b = again.add('paid-inference', { payoutWallet: '0x' + '22'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok2');
  again.reject(b.claimId, 'taken');
  const rejected = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...rejected, state: 'pending' }) + '\n');
  const third = new BountyStore(file, () => 99);
  assert.equal(third.get(b.claimId)!.state, 'rejected', 'a same-millisecond normal pending line must not resurrect over rejected');
});

test('equal-timestamp paid beats rejected in either line order', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paid = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...paid, state: 'rejected', reason: 'taken' }) + '\n');
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'a same-millisecond rejected after paid must not reopen the slot');
  const b = again.add('paid-inference', { payoutWallet: '0x' + '22'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok2');
  again.reject(b.claimId, 'taken');
  const rejected = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...rejected, state: 'paid', payoutTx: '0x' + 'cd'.repeat(32) }) + '\n');
  const third = new BountyStore(file, () => 99);
  assert.equal(third.get(b.claimId)!.state, 'paid', 'a same-millisecond paid after rejected must win deterministically');
});

test('a ledger truncated or replaced by a shorter file after being read refuses add()', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  writeFileSync(file, '');
  assert.throws(
    () => s.add('paid-inference', { payoutWallet: '0x' + '22'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok2'),
    /vanished, shrank, or lost/,
    'truncation to an empty regular file must not reopen the paid slot',
  );
  const d2 = dir();
  const file2 = join(d2, 'bounty-claims.jsonl');
  const s2 = new BountyStore(file2, () => t++);
  const b = s2.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s2.markPaid(b.claimId, '0x' + 'cd'.repeat(32));
  const other = new BountyStore(join(d2, 'other.jsonl'), () => t++);
  other.add('paid-inference', { payoutWallet: '0x' + '33'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok3');
  writeFileSync(file2, readFileSync(join(d2, 'other.jsonl'), 'utf8'));
  assert.throws(
    () => s2.add('paid-inference', { payoutWallet: '0x' + '44'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok4'),
    /vanished, shrank, or lost/,
    'a replacement ledger missing the paid record must not reopen the paid slot',
  );
});

test('an older rent-cold claim shape ({wallet, url}) survives a reload and torn-line salvage', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1_700_000_000_000);
  const claim = s.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a');
  const reloaded = new BountyStore(file, () => 1_700_000_000_001);
  assert.equal(reloaded.get(claim.claimId)!.state, 'pending', 'legacy shape is not dropped on load');
  const line = readFileSync(file, 'utf8').trim();
  appendFileSync(file, '{"claimId":"torn' + line + '\n');
  const salvaged = new BountyStore(file, () => 1_700_000_000_002);
  assert.equal(salvaged.get(claim.claimId)!.state, 'pending', 'legacy shape is salvaged too');
});

test('an older normal line does not resurrect over paid, shape drops are logged, salvage is bounded, and a directory ledger refuses add()', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  appendFileSync(file, lines[0] + '\n');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    appendFileSync(file, JSON.stringify({ claimId: 'mystery', state: 'pending' }) + '\n');
    const again = new BountyStore(file, () => 99);
    assert.equal(again.get(a.claimId)!.state, 'paid', 'an older pending line must not resurrect over paid');
    assert.equal(again.get('mystery'), undefined);
    assert.ok(errors.some((e) => e.includes('dropping a line') && e.includes('mystery')), 'a shape-gate drop is logged, not silent');
  } finally {
    console.error = origError;
  }
  const bounded = join(d, 'bounded.jsonl');
  writeFileSync(bounded, '{'.repeat(200) + lines[1] + '\n');
  assert.equal(new BountyStore(bounded, () => 99).get(a.claimId), undefined, 'salvage attempts are bounded');
  const asDir = join(d, 'ledger-dir');
  mkdirSync(asDir);
  const dirStore = new BountyStore(asDir, () => 99);
  assert.throws(() => dirStore.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a'));
  rmdirSync(asDir);
  assert.equal(dirStore.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a').state, 'pending', 'a non-regular path with no history does not brick add() once a regular file can be created');
});

test('a mixed-case wallet record loads, and an equal-timestamp terminal flip does not replace paid', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const rec = { claimId: 'c'.repeat(32), bountyId: 'rent-cold', state: 'paid', payoutWallet: '0x' + 'Ab'.repeat(20), leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7 };
  writeFileSync(file, JSON.stringify(rec) + '\n' + JSON.stringify({ ...rec, state: 'rejected' }) + '\n');
  const s = new BountyStore(file, () => 99);
  assert.equal(s.get(rec.claimId)!.state, 'paid', 'first terminal state wins at equal timestamps');
  assert.equal(s.get(rec.claimId)!.payoutWallet, rec.payoutWallet, 'a checksummed mixed-case wallet is not dropped');
});

test('a ledger that vanishes after being read refuses add() instead of recreating over lost history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-bounties-vanish-'));
  try {
    const file = join(dir, 'bounties.jsonl');
    const store = new BountyStore(file, () => 1_700_000_000_000);
    const claim = store.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a');
    rmSync(file);
    assert.throws(() => store.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b'), /vanished/);
    assert.equal(existsSync(file), false, 'no one-claim ledger is recreated');
    assert.equal(store.get(claim.claimId), undefined, 'stale claims are not served');
    writeFileSync(file, '');
    assert.throws(() => store.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b'), /vanished/, 'an empty file reappearing does not clear the refusal');
    assert.equal(readFileSync(file, 'utf8'), '', 'the empty recreated file is not turned into a one-claim ledger');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a shape-dropped previously read record does not latch vanished, and a partial torn tail is not repaired', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8').trim();
  const futureShape = JSON.stringify({ ...JSON.parse(line), state: 'future-state' });
  writeFileSync(file, futureShape + '\n');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    assert.equal(s.get(a.claimId), undefined, 'the unrecognised shape is dropped');
    assert.ok(errors.some((e) => e.includes('dropping a line')), 'the shape drop is logged');
  } finally {
    console.error = origError;
  }
  assert.equal(s.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b').state, 'pending', 'a shape drop on an intact file does not brick add() as vanished');
  const partial = join(d, 'partial.jsonl');
  writeFileSync(partial, line.slice(0, 40));
  const p = new BountyStore(partial, () => 99);
  assert.equal(readFileSync(partial, 'utf8'), line.slice(0, 40), 'a partial torn tail is left alone, not split by a repair newline');
  appendFileSync(partial, line.slice(40) + '\n');
  assert.equal(p.get(a.claimId)!.state, 'pending', 'the completed in-flight append is read whole on the next load');
});

test('a state transition after the ledger vanished refuses instead of recreating a one-record ledger', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 7);
  const a = s.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a');
  unlinkSync(file);
  assert.throws(() => (s as unknown as { set(c: unknown): unknown }).set({ ...a, state: 'rejected' }), /vanished/);
  assert.equal(existsSync(file), false, 'the vanished ledger is not recreated by a transition');
});


test('a transition built on a stale snapshot does not overwrite a terminal record from another process', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 7);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const b = s.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  let raced = false;
  const racing = new BountyStore(file, () => {
    if (!raced) {
      raced = true;
      appendFileSync(file, JSON.stringify({ ...a, state: 'rejected', reason: 'taken', updatedAt: 99 }) + '\n');
    }
    return 100;
  });
  assert.throws(() => racing.markPaid(a.claimId, '0x' + 'ab'.repeat(32)), /rejected, not pending/);
  assert.equal(new BountyStore(file, () => 101).get(a.claimId)!.state, 'rejected', 'the terminal record is not overwritten by the stale paid snapshot');
  let raced2 = false;
  const racing2 = new BountyStore(file, () => {
    if (!raced2) {
      raced2 = true;
      appendFileSync(file, JSON.stringify({ ...b, state: 'paid', payoutTx: '0x' + 'cd'.repeat(32), updatedAt: 102 }) + '\n');
    }
    return 103;
  });
  assert.throws(() => racing2.reject(b.claimId, 'taken'), /paid, not pending/);
  assert.equal(new BountyStore(file, () => 104).get(b.claimId)!.state, 'paid');
});

test('a future-dated pending line does not resurrect over paid or rejected', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paid = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...paid, state: 'pending', updatedAt: paid.updatedAt + 86_400_000 }) + '\n');
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'a pending line a day ahead of the paid clock must not resurrect the claim');
  const b = again.add('paid-inference', { payoutWallet: '0x' + '22'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok2');
  again.reject(b.claimId, 'taken');
  const rejected = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, 'torn{' + JSON.stringify({ ...rejected, state: 'pending', updatedAt: rejected.updatedAt + 86_400_000 }) + '\n');
  const third = new BountyStore(file, () => 99);
  assert.equal(third.get(b.claimId)!.state, 'rejected', 'a future-dated salvaged pending must not resurrect over rejected');
});


test('a shape-valid record whose claimId is not the 32-hex id add() writes is dropped', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const rec = { claimId: 'c'.repeat(32), bountyId: 'rent-cold', state: 'paid', payoutWallet: '0x' + 'ab'.repeat(20), leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7 };
  writeFileSync(file, JSON.stringify({ ...rec, claimId: 'not-a-claim-id' }) + '\n' + JSON.stringify(rec) + '\n');
  const s = new BountyStore(file, () => 99);
  assert.equal(s.get('not-a-claim-id'), undefined, 'a non-32-hex claimId is not a record this store writes');
  assert.equal(s.get(rec.claimId)!.state, 'paid', 'the genuine 32-hex record still loads');
});
