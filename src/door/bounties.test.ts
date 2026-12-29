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
  // Same size as the glued file the store already read: a shorter replacement would be a
  // shrunk ledger and latch vanished instead of being served.
  const other = '{"claimId":"torn-prefix","bountyId":"rent' + line.replace(PAYOUT, '0x' + '88'.repeat(20));
  assert.equal(other.length, ('{"claimId":"torn-prefix","bountyId":"rent' + line).length);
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

test('a non-regular or missing file after history was read latches vanished instead of serving stale or empty claims', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  assert.equal(s.get(a.claimId)!.state, 'pending');
  unlinkSync(file);
  mkdirSync(file);
  assert.throws(() => s.all(), /vanished/, 'a directory in place of a read ledger is not an empty ledger');
  assert.throws(() => s.get(a.claimId), /vanished/);
  rmdirSync(file);
  writeFileSync(file, line);
  assert.equal(s.get(a.claimId)!.state, 'pending', 'restoring the exact ledger clears the latch');
  unlinkSync(file);
  assert.throws(() => s.all(), /vanished/);
  assert.equal(new BountyStore(file, () => 2).all().length, 0, 'a fresh store with no history still reads an absent ledger as empty');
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
  writeFileSync(bounded, '{"claimId":"fake"}'.repeat(200) + lines[1] + '\n');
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
    assert.throws(() => store.get(claim.claimId), /vanished/, 'stale claims are not served, and neither is an empty ledger');
    writeFileSync(file, '');
    assert.throws(() => store.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b'), /vanished/, 'an empty file reappearing does not clear the refusal');
    assert.equal(readFileSync(file, 'utf8'), '', 'the empty recreated file is not turned into a one-claim ledger');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a shape-dropped previously read record latches vanished, and a partial torn tail is not repaired', () => {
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
    assert.throws(() => s.get(a.claimId), /vanished/, 'a previously read claim dropped by the shape gate is lost history, not "no claim"');
    assert.ok(errors.some((e) => e.includes('dropping a line')), 'the shape drop is logged');
  } finally {
    console.error = origError;
  }
  assert.throws(() => s.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b'), /vanished/, 'the shape drop latches reads and writes like a vanished ledger');
  writeFileSync(file, line + '\n');
  assert.equal(s.get(a.claimId)!.state, 'pending', 'restoring the valid record clears the latch');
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

test('read paths throw the vanished error once latched, and a fresh empty store reads normally', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  assert.equal(s.get('a'.repeat(32)), undefined, 'fresh empty: get does not throw');
  assert.deepEqual(s.all(), []);
  assert.deepEqual(s.forBounty('rent-cold'), []);
  assert.deepEqual(s.liveFor('rent-cold'), []);
  assert.deepEqual(s.paidFor('rent-cold'), []);
  assert.equal(s.tokenOk('a'.repeat(32), 'tok'), false);
  assert.match(s.whyNotPayable('a'.repeat(32))!, /no claim/);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  unlinkSync(file);
  for (const read of [
    () => s.get(a.claimId),
    () => s.all(),
    () => s.forBounty('paid-inference'),
    () => s.liveFor('paid-inference'),
    () => s.paidFor('paid-inference'),
    () => s.tokenOk(a.claimId, 'tok'),
    () => s.whyNotPayable(a.claimId),
    () => bountyStatus(s, bountyById('paid-inference')!, 0, 10),
    () => publicBounty(s, bountyById('paid-inference')!, 0, 10),
  ]) assert.throws(read, /vanished, shrank, or lost/, 'no read path serves the cleared map as an empty ledger');
});

test('a transition on a future-dated pending record stays paid or rejected after reload', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const ahead = new BountyStore(file, () => 1_000_000);
  const a = ahead.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const b = ahead.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  const behind = new BountyStore(file, () => 100);
  const paid = behind.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  assert.ok(paid.updatedAt >= 1_000_000, 'the paid transition is not stamped older than the future-dated pending it replaces');
  assert.equal(behind.reject(b.claimId, 'taken').updatedAt >= 1_000_000, true);
  const reloaded = new BountyStore(file, () => 101);
  assert.equal(reloaded.get(a.claimId)!.state, 'paid', 'reload does not revert paid to the future-dated pending');
  assert.equal(reloaded.get(b.claimId)!.state, 'rejected', 'reload does not revert rejected either');
});

test('appending after a torn partial tail ends the fragment instead of gluing the new record onto it', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  appendFileSync(file, '{"claimId":"torn-frag');
  const s2 = new BountyStore(file, () => 2);
  s2.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.ok(lines.includes('{"claimId":"torn-frag'), 'the torn fragment stays a line of its own');
  assert.equal(JSON.parse(lines.at(-2)!).state, 'paid', 'the transition record is a whole line, not glued salvage');
  assert.equal(s2.get(a.claimId)!.state, 'paid');
  appendFileSync(file, '{"claimId":"torn-again');
  const b = s2.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  const reloaded = new BountyStore(file, () => 3);
  assert.equal(reloaded.get(a.claimId)!.state, 'paid');
  assert.equal(reloaded.get(b.claimId)!.state, 'pending', 'a claim added after a torn tail survives reload whole');
});

test('a shape drop beside an unrepaired torn tail logs once, and a later change is still read', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const bad = JSON.stringify({ claimId: 'e'.repeat(32), bountyId: 'rent-cold', state: 'pending', payoutWallet: 'not-an-address', leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7 });
  writeFileSync(file, bad + '\n{"claimId":"torn-tail');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const s = new BountyStore(file, () => 99);
    s.all();
    s.all();
    s.get('e'.repeat(32));
    assert.equal(errors.filter((e) => e.includes('dropping a line')).length, 1, 'the same shape drop is logged once per process, not per load');
    const good = { claimId: 'c'.repeat(32), bountyId: 'rent-cold', state: 'pending', payoutWallet: PAYOUT, leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7 };
    appendFileSync(file, '\n' + JSON.stringify(good) + '\n');
    assert.equal(s.get(good.claimId)!.state, 'pending', 'an unchanged-file stamp does not mask a later append');
    assert.equal(errors.filter((e) => e.includes('dropping a line')).length, 1, 're-reading after the append does not re-log the same drop');
  } finally {
    console.error = origError;
  }
});

test('salvage skips an over-long suffix but still salvages the genuine record after it', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8').trim();
  writeFileSync(file, '{' + 'x'.repeat(200_000) + line + '\n');
  assert.equal(new BountyStore(file, () => 2).get(a.claimId)!.state, 'pending', 'the record after a long torn prefix still salvages');
});

test('the shape gate validates optional fields, well-formed bounty ids, and present wallet or lease beside a legacy wallet', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const base = { bountyId: 'rent-cold', state: 'pending', payoutWallet: PAYOUT, leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7 };
  const invalid: Record<string, unknown>[] = [
    { payoutTx: 123 },
    { payoutTx: '0x123' },
    { reason: 42 },
    { txHash: 'not-a-tx' },
    { report: 7 },
    { url: {} },
    { url: 'not a url' },
    { homeId: 9 },
    { payMicro: '3.5' },
    { period: -1 },
    { periodStart: '0' },
    { createdAt: -1 },
    { updatedAt: -1 },
    { createdAt: 1e20 },
    { updatedAt: 1e20 },
    { bountyId: 'Not A Bounty!' },
    { wallet: '0x' + 'a'.repeat(40), payoutWallet: 'not-an-address' },
    { wallet: '0x' + 'a'.repeat(40), leaseId: 'not-a-lease' },
    { wallet: 'not-an-address' },
  ];
  const idOf = (i: number) => i.toString(16).padStart(32, '0');
  const lines = invalid.map((patch, i) => JSON.stringify({ ...base, ...patch, claimId: idOf(i + 1) }));
  const recurring = { ...base, claimId: idOf(100), bountyId: 'network-week', state: 'paid', payoutTx: '0x' + 'ab'.repeat(32), period: 1, periodStart: 0, payMicro: '3000000', homeId: 'h1', url: 'https://example.com/a' };
  lines.push(JSON.stringify(recurring));
  // A well-formed bounty id this process does not know (a newer other
  // process, or a custom lookup) is preserved, not shape-dropped.
  const unknown = { ...base, claimId: idOf(101), bountyId: 'unknown-bounty', state: 'paid', payoutTx: '0x' + 'cd'.repeat(32) };
  lines.push(JSON.stringify(unknown));
  // Timestamps at the edge of the representable Date range still load: only
  // beyond it (1e20 above) would rendering throw.
  const boundary = { ...base, claimId: idOf(102), createdAt: 8.64e15, updatedAt: 8.64e15 };
  lines.push(JSON.stringify(boundary));
  writeFileSync(file, lines.join('\n') + '\n');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const s = new BountyStore(file, () => 99);
    invalid.forEach((patch, i) => assert.equal(s.get(idOf(i + 1)), undefined, `invalid optional shape is dropped: ${JSON.stringify(patch)}`));
    assert.equal(s.get(recurring.claimId)!.state, 'paid', 'a genuine recurring record with valid optional fields loads');
    assert.equal(s.get(unknown.claimId)!.state, 'paid', 'a well-formed unknown bounty id is preserved, not shape-dropped');
    assert.equal(s.get(boundary.claimId)!.createdAt, 8.64e15, 'a timestamp at the Date-range edge loads');
    assert.equal(errors.filter((e) => e.includes('dropping a line')).length, invalid.length, 'each distinct dropped line logs once');
  } finally {
    console.error = origError;
  }
});

test('latching vanished logs loudly once, with the operator recovery path', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const s = new BountyStore(file, () => 1);
    const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
    unlinkSync(file);
    assert.throws(() => s.get(a.claimId), /vanished/);
    assert.throws(() => s.all(), /vanished/);
    const latchLogs = errors.filter((e) => e.includes('reads and writes now refuse'));
    assert.equal(latchLogs.length, 1, 'the latch is logged once at latch time, not per refused call');
    assert.match(latchLogs[0]!, /operator recovery: restore the ledger file/);
  } finally {
    console.error = origError;
  }
});

test('a paid line beats a future-dated pending or rejected line in either merge', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const pending = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...pending, updatedAt: 1_000_000 }) + '\n');
  appendFileSync(file, JSON.stringify({ ...pending, state: 'paid', payoutTx: '0x' + 'ab'.repeat(32), updatedAt: 50 }) + '\n');
  const again = new BountyStore(file, () => 99);
  assert.equal(again.get(a.claimId)!.state, 'paid', 'paid beats a future-dated pending even with an earlier updatedAt');
  const b = again.add('paid-inference', { payoutWallet: '0x' + '22'.repeat(20), leaseId: LEASE, txHash: TX }, 'tok2');
  const bPending = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(file, JSON.stringify({ ...bPending, state: 'rejected', reason: 'taken', updatedAt: 1_000_000 }) + '\n');
  appendFileSync(file, '{"claimId":"torn' + JSON.stringify({ ...bPending, state: 'paid', payoutTx: '0x' + 'cd'.repeat(32), updatedAt: 60 }));
  const third = new BountyStore(file, () => 99);
  assert.equal(third.get(b.claimId)!.state, 'paid', 'a salvaged paid beats a future-dated rejected even with an earlier updatedAt');
});

test('the shape-drop log set is bounded: distinct corrupt lines past the cap re-log at most once per cap', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const lines: string[] = [];
  for (let i = 0; i < 2100; i++) lines.push(JSON.stringify({ claimId: 'drop-' + i, junk: i }));
  writeFileSync(file, lines.join('\n') + '\n');
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const s = new BountyStore(file, () => 1);
    assert.deepEqual(s.all(), []);
    const drops = errors.filter((e) => e.includes('dropping a line'));
    assert.equal(drops.length, 2100, 'every distinct drop logs once on first load');
    // The set is bounded: the most recent drop is still remembered (no re-log), while an
    // early drop evicted by a cap clear logs once more instead of being kept forever.
    writeFileSync(file, JSON.stringify({ claimId: 'drop-2099', junk: 2099 }) + '\n' + JSON.stringify({ claimId: 'drop-0', junk: 0 }) + '\n');
    const again = new BountyStore(file, () => 2);
    assert.deepEqual(again.all(), []);
    const second = errors.filter((e) => e.includes('dropping a line')).slice(drops.length);
    assert.equal(second.length, 1, 'only the evicted early drop re-logs');
    assert.ok(second[0]!.includes('drop-0'), 'the re-logged drop is the evicted one');
  } finally {
    console.error = origError;
  }
});

test('salvage reaches a glued record after a torn report holding well over 128 braces', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  writeFileSync(file, '{"claimId":"torn-prefix","report":"' + '{'.repeat(200) + line);
  const glued = new BountyStore(file, () => 2);
  assert.equal(glued.get(a.claimId)!.state, 'pending');
  assert.equal(glued.get(a.claimId)!.payoutWallet, PAYOUT);
});

test('a paid record with a numeric payMicro is normalised, not shape-dropped into invisibility', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const rec = { claimId: 'e'.repeat(32), bountyId: 'network-week', state: 'paid', payoutWallet: PAYOUT, leaseId: LEASE, tokenHash: 'd'.repeat(64), createdAt: 5, updatedAt: 7, payMicro: 3000000, period: 1, periodStart: 0 };
  writeFileSync(file, JSON.stringify(rec) + '\n');
  const s = new BountyStore(file, () => 99);
  assert.equal(s.get(rec.claimId)!.state, 'paid', 'a numeric payMicro from a drifted writer still loads as the paid claim it is');
  assert.equal(s.get(rec.claimId)!.payMicro, '3000000', 'payMicro is normalised to the string form readers expect');
});

test('the vanished latch clears when a ledger holding every previously read record is restored', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const line = readFileSync(file, 'utf8');
  unlinkSync(file);
  assert.throws(() => s.get(a.claimId), /vanished/, 'a vanished ledger still latches');
  writeFileSync(file, '');
  assert.throws(() => s.get(a.claimId), /vanished/, 'an empty file reappearing does not clear the latch');
  writeFileSync(file, line);
  assert.equal(s.get(a.claimId)!.state, 'pending', 'restoring the valid ledger recovers without a restart');
  assert.equal(s.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b').state, 'pending', 'writes work again after recovery');
});

test('a stale backup does not clear the vanished latch over a paid claim', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const pendingLine = readFileSync(file, 'utf8');
  s.markPaid(a.claimId, '0x' + 'ab'.repeat(32));
  const paidLedger = readFileSync(file, 'utf8');
  const rejectedLine = JSON.stringify({ ...JSON.parse(paidLedger.trim().split('\n').at(-1)!), state: 'rejected' }) + '\n';
  unlinkSync(file);
  assert.throws(() => s.get(a.claimId), /vanished/, 'a vanished ledger still latches');
  writeFileSync(file, pendingLine);
  assert.throws(() => s.get(a.claimId), /vanished/, 'restoring the pre-payment backup does not resurrect the paid claim as pending');
  writeFileSync(file, rejectedLine);
  assert.throws(() => s.get(a.claimId), /vanished/, 'a rejected copy does not clear the latch over a paid claim either');
  writeFileSync(file, paidLedger);
  assert.equal(s.get(a.claimId)!.state, 'paid', 'restoring the ledger at the latched state clears the latch');
});

test('a ledger deleted or truncated inside add() refuses instead of recreating over lost history', () => {
  for (const mode of ['delete', 'truncate'] as const) {
    const d = dir();
    const file = join(d, 'bounty-claims.jsonl');
    let armed = false;
    const store = new BountyStore(file, () => {
      if (armed) {
        armed = false;
        if (mode === 'delete') rmSync(file);
        else writeFileSync(file, '');
      }
      return 1_700_000_000_000;
    });
    store.add('rent-cold', { wallet: '0x' + 'a'.repeat(40), url: 'https://example.com/a' }, 'token-a');
    armed = true;
    assert.throws(
      () => store.add('rent-cold', { wallet: '0x' + 'b'.repeat(40), url: 'https://example.com/b' }, 'token-b'),
      /vanished/,
      `a ledger ${mode}d between load and append refuses`,
    );
    if (mode === 'delete') assert.equal(existsSync(file), false, 'no one-claim ledger is recreated');
    else assert.equal(readFileSync(file, 'utf8'), '', 'the truncated file is not turned into a one-claim ledger');
  }
});

test('salvage tries an unknown first key and append refuses a non-regular ledger', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  const s = new BountyStore(file, () => 1);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const withSchema = JSON.stringify({ schema: 2, ...parsed });
  writeFileSync(file, '{"claimId":"torn-prefix","bountyId":"rent' + withSchema + '\n');
  const salvaged = new BountyStore(file, () => 2);
  assert.equal(salvaged.get(a.claimId)!.state, 'pending');
  const d2 = dir();
  const ledgerDir = join(d2, 'bounty-claims.jsonl');
  mkdirSync(ledgerDir);
  const blocked = new BountyStore(ledgerDir, () => 1);
  assert.throws(
    () => blocked.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok'),
    /not a regular file/,
  );
});

test('a ledger that vanishes after only torn lines clears when a valid ledger is restored', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  writeFileSync(file, '{"claimId":"torn-fragment');
  const s = new BountyStore(file, () => 1);
  assert.deepEqual(s.all(), [], 'only a torn fragment was read, no claims');
  unlinkSync(file);
  assert.throws(() => s.all(), /vanished/, 'vanishing after bytes were read still latches');
  const seed = new BountyStore(join(d, 'seed.jsonl'), () => 1);
  const a = seed.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  writeFileSync(file, readFileSync(join(d, 'seed.jsonl'), 'utf8'));
  assert.equal(s.get(a.claimId)!.state, 'pending', 'a restored valid ledger clears the empty-history latch without a restart');
});
