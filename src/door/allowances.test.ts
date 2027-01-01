import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWANCES_MAX_BYTES, AllowanceStore, BadMove, EXPIRE_MS, billerView, ownerView, pageView, permissionKey, validatePermission, validateRequest } from './allowances.js';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const SPENDER = '0x1111111111111111111111111111111111aAaAaA';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ACCOUNT = '0xCAa32aC8bD59741Fd6Aab2432Cc4802fd0DCa334';

function store(now = { t: 1_000 }) {
  const dir = mkdtempSync(join(tmpdir(), 'allowances-'));
  const file = join(dir, 'sub', 'allowances.jsonl');
  return { file, now, s: new AllowanceStore(file, () => now.t) };
}
function req() {
  const v = validateRequest({ sshKeys: [KEY] });
  assert.equal(v.ok, true);
  const r = v as Extract<typeof v, { ok: true }>;
  return { sshKeys: r.sshKeys, image: r.image, tickMicro: 7000n };
}
const perm = () => ({
  signature: '0x' + 'ab'.repeat(65),
  chainId: 8453,
  permissionHash: '0x' + 'cd'.repeat(32),
  permission: {
    account: ACCOUNT,
    spender: SPENDER,
    token: USDC,
    allowance: '5208000',
    period: 2592000,
    start: 1_700_000_000,
    end: 281474976710655,
    salt: '0x' + '00'.repeat(31) + '01',
    extraData: '0x',
  },
});
const NOW_MS = 1_700_000_000_000;
const o = () => ({ spender: SPENDER, tickMicro: 7000n, now: NOW_MS });
function withPerm(patch: Record<string, unknown>, top: Record<string, unknown> = {}) {
  const p = perm();
  return { ...p, ...top, permission: { ...p.permission, ...patch } };
}

test('add makes a waiting allowance with a 32-hex id and hashed token', () => {
  const { s } = store();
  const a = s.add(req(), 'tok');
  assert.equal(a.state, 'waiting');
  assert.match(a.allowanceId, /^[0-9a-f]{32}$/);
  assert.notEqual(a.tokenHash, 'tok');
  assert.equal(s.tokenOk(a.allowanceId, 'tok'), true);
  assert.equal(s.tokenOk(a.allowanceId, 'x'), false);
  assert.equal(s.tokenOk('nope', 'tok'), false);
});

test('the store reloads from its file and survives a torn last line', () => {
  const { s, file, now } = store();
  const a = s.add(req(), 'tok');
  s.update(a.allowanceId, { state: 'approved' });
  appendFileSync(file, '{"allowanceId":"torn","sta');
  const s2 = new AllowanceStore(file, () => now.t);
  assert.equal(s2.get(a.allowanceId)?.state, 'approved');
  assert.equal(s2.tokenOk(a.allowanceId, 'tok'), true);
  const b = s2.add(req(), 'tok2');
  const s3 = new AllowanceStore(file, () => now.t);
  assert.equal(s3.get(b.allowanceId)?.state, 'waiting');
  assert.equal(s3.all().length, 2);
});

test('liveForHome expires a waiting allowance after 7 days', () => {
  const { s, now } = store();
  const a = s.add(req(), 'tok');
  assert.equal(s.liveForHome(a.homeId)?.allowanceId, a.allowanceId);
  now.t += EXPIRE_MS + 1;
  assert.equal(s.liveForHome(a.homeId), undefined);
  assert.equal(s.get(a.allowanceId)?.state, 'expired');
});

test('liveForHome does not expire an approved allowance', () => {
  const { s, now } = store();
  const a = s.add(req(), 'tok');
  s.update(a.allowanceId, { state: 'approved' });
  now.t += EXPIRE_MS + 1;
  assert.equal(s.liveForHome(a.homeId)?.state, 'approved');
});

test('update refuses a move the table does not allow', () => {
  const { s } = store();
  const a = s.add(req(), 'tok');
  assert.throws(() => s.update(a.allowanceId, { state: 'active' }), BadMove);
  s.update(a.allowanceId, { state: 'approved' });
  s.update(a.allowanceId, { state: 'active' });
  s.update(a.allowanceId, { state: 'short' });
  s.update(a.allowanceId, { state: 'stopping' });
  s.update(a.allowanceId, { state: 'ended' });
  assert.throws(() => s.update(a.allowanceId, { state: 'active' }), BadMove);
});

test('validateRequest takes keys and defaults the image', () => {
  const v = validateRequest({ sshKeys: [KEY] });
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.image, 'charter-home');
  assert.equal(validateRequest({ sshKeys: [KEY], image: 'x' }).ok, false);
  assert.equal(validateRequest({ sshKeys: [KEY], image: 'charter-hermes' }).ok, true);
  // Nine real keys: the refusal is the count, not the key bytes.
  const keyN = (i: number) => {
    const field = (b: Buffer) => {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(b.length, 0);
      return Buffer.concat([h, b]);
    };
    const key = Buffer.alloc(32);
    key.writeUInt32BE(i, 28);
    return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(key)]).toString('base64')}`;
  };
  const keys = Array.from({ length: 9 }, (_, i) => keyN(i));
  assert.equal(validateRequest({ sshKeys: keys }).ok, false);
  assert.equal(validateRequest(null).ok, false);
});

test("validatePermission accepts the spike's shape", () => {
  const v = validatePermission(perm(), o());
  assert.equal(v.ok, true);
});

test('validatePermission refuses', () => {
  const bad = (b: unknown, field: string) => {
    const v = validatePermission(b, o());
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.error, new RegExp(field));
  };
  assert.equal(validatePermission(withPerm({ spender: SPENDER.toLowerCase() }), o()).ok, true);
  bad(withPerm({ spender: '0x2222222222222222222222222222222222222222' }), 'spender');
  bad(withPerm({ token: '0x2222222222222222222222222222222222222222' }), 'token');
  bad(withPerm({}, { chainId: 1 }), 'chainId');
  bad(withPerm({ period: 86400 }), 'period');
  // At least 720 ticks (30 days of the home), so a smaller allowance never loses the home every month.
  bad(withPerm({ allowance: '5039999' }), 'allowance');
  assert.equal(validatePermission(withPerm({ allowance: '5040000' }), o()).ok, true);
  bad(withPerm({ end: 1000 }), 'end');
  bad(withPerm({}, { signature: 'zz' }), 'signature');
  bad(withPerm({}, { signature: '0x' }), 'signature');
  bad(withPerm({ account: 'nope' }), 'account');
  bad(null, 'body');
});

test('validatePermission bounds every field to its Solidity type', () => {
  const bad = (b: unknown, field: string) => {
    const v = validatePermission(b, o());
    assert.equal(v.ok, false, field);
    if (!v.ok) assert.match(v.error, new RegExp(field));
  };
  const ok = (b: unknown) => assert.equal(validatePermission(b, o()).ok, true);
  // allowance: uint160
  ok(withPerm({ allowance: (2n ** 160n - 1n).toString() }));
  bad(withPerm({ allowance: (2n ** 160n).toString() }), 'allowance');
  bad(withPerm({ allowance: '9'.repeat(78) }), 'allowance');
  // start and end: uint48
  ok(withPerm({ end: 2 ** 48 - 1 }));
  bad(withPerm({ end: 2 ** 48 }), 'end');
  bad(withPerm({ end: Number.MAX_SAFE_INTEGER }), 'end');
  bad(withPerm({ start: 2 ** 48 }), 'start');
  // salt: uint256
  ok(withPerm({ salt: '0x' + 'ff'.repeat(32) }));
  bad(withPerm({ salt: '0x1' + '00'.repeat(32) }), 'salt');
  bad(withPerm({ salt: '0x' + '0'.repeat(200) }), 'salt');
  // extraData: bytes, even-length hex, capped
  ok(withPerm({ extraData: '0x' }));
  ok(withPerm({ extraData: '0xabcd' }));
  bad(withPerm({ extraData: '0xabc' }), 'extraData');
  bad(withPerm({ extraData: '0x' + 'ab'.repeat(1025) }), 'extraData');
  // signature: bytes, even-length, up to 20000 characters (an ERC-6492 wrapped passkey signature is long)
  ok(withPerm({}, { signature: '0x' + 'ab'.repeat(4000) }));
  ok(withPerm({}, { signature: '0x' + 'ab'.repeat(9999) }));
  bad(withPerm({}, { signature: '0x' + 'ab'.repeat(10000) }), 'signature');
  bad(withPerm({}, { signature: '0xabc' }), 'signature');
});

test('validatePermission refuses a start more than 10 minutes ahead of the door clock', () => {
  const nowSec = NOW_MS / 1000;
  assert.equal(validatePermission(withPerm({ start: nowSec + 600 }), o()).ok, true);
  const v = validatePermission(withPerm({ start: nowSec + 601 }), o());
  assert.equal(v.ok, false);
  if (!v.ok) assert.match(v.error, /start/);
  // A start in the past (the page passes an hour ago) is fine.
  assert.equal(validatePermission(withPerm({ start: nowSec - 3600 }), o()).ok, true);
});

test('pageView hides keys, homeId, token hash, signature and leaseId; ownerView adds homeId and leaseId', () => {
  const { s } = store();
  const a0 = s.add(req(), 'tok');
  const v = validatePermission(perm(), o());
  assert.equal(v.ok, true);
  const a = s.update(a0.allowanceId, { state: 'approved', signed: (v as { signed: never }).signed, account: ACCOUNT, leaseId: 'lease-1' });
  const pv = pageView(a, SPENDER);
  const text = JSON.stringify(pv);
  for (const k of ['sshKeys', 'homeId', 'tokenHash', 'signature', 'leaseId']) assert.equal(k in pv, false, k);
  assert.equal(text.includes('ab'.repeat(65)), false);
  assert.equal(pv.allowanceId, a.allowanceId);
  assert.equal(pv.suggestedMicro, '5208000');
  assert.equal(pv.minMicro, '5040000');
  assert.equal(pv.periodDays, 30);
  assert.equal(pv.spender, SPENDER);
  assert.equal(pv.account, ACCOUNT);
  const ov = ownerView(a, SPENDER);
  assert.equal(ov.homeId, a.homeId);
  assert.equal(ov.leaseId, 'lease-1');
  assert.equal('sshKeys' in ov, false);
  assert.equal('tokenHash' in ov, false);
  const bv = billerView(a);
  assert.equal('tokenHash' in bv, false);
  assert.ok('signed' in bv && 'sshKeys' in bv);
});

test('permissionHolder finds the allowance that ever stored a permission, by account and salt', () => {
  const { s, file } = store();
  const a = s.add(req(), 'tok');
  const v = validatePermission(perm(), o());
  assert.equal(v.ok, true);
  const signed = (v as Extract<typeof v, { ok: true }>).signed;
  assert.equal(s.permissionHolder(ACCOUNT, signed.permission.salt), undefined);
  s.update(a.allowanceId, { state: 'approved', signed, account: ACCOUNT });
  // Any case of the account, any hex spelling of the salt: the same permission.
  assert.equal(s.permissionHolder(ACCOUNT.toLowerCase(), '0x1'), a.allowanceId);
  assert.equal(s.permissionHolder(ACCOUNT.toUpperCase().replace('0X', '0x'), '0x' + '00'.repeat(31) + '01'), a.allowanceId);
  assert.equal(s.permissionHolder(ACCOUNT, '0x2'), undefined);
  assert.equal(s.permissionHolder('0x' + '22'.repeat(20), '0x1'), undefined);
  // Still held once the allowance is over, and after a reload.
  s.update(a.allowanceId, { state: 'stopping' });
  s.update(a.allowanceId, { state: 'ended', endReason: 'stopped' });
  assert.equal(s.permissionHolder(ACCOUNT, '0x1'), a.allowanceId);
  assert.equal(new AllowanceStore(file, () => 1).permissionHolder(ACCOUNT, '0x1'), a.allowanceId);
  assert.equal(permissionKey('0xAB', '0x0a'), permissionKey('0xab', '0xA'));
});

test('validatePermission rejects permissions where end <= start even when end is in the future', () => {
  const opts = o();
  const nowSec = Math.floor(opts.now / 1000);
  const pBefore = perm();
  pBefore.permission.start = nowSec + 300;
  pBefore.permission.end = nowSec + 100;
  const before = validatePermission(pBefore, opts);
  assert.equal(before.ok, false);
  if (!before.ok) assert.match(before.error, /end must be after start/);

  const pEqual = perm();
  pEqual.permission.start = nowSec + 300;
  pEqual.permission.end = nowSec + 300;
  const equal = validatePermission(pEqual, opts);
  assert.equal(equal.ok, false);
  if (!equal.ok) assert.match(equal.error, /end must be after start/);

  const pValid = perm();
  pValid.permission.start = nowSec + 300;
  pValid.permission.end = nowSec + 301;
  const valid = validatePermission(pValid, opts);
  assert.equal(valid.ok, true);
});

test('isFull: true while the records need more bytes than the bound, each counted once and as it is now', () => {
  const { s, file, now } = store();
  const a = s.add(req(), 'tok');
  const bytes = () => Buffer.byteLength(JSON.stringify(s.get(a.allowanceId))) + 1;
  const at = (max: number) => new AllowanceStore(file, () => now.t, max).isFull();
  assert.equal(at(bytes()), false, 'exactly the bound');
  assert.equal(at(bytes() - 1), true);
  s.update(a.allowanceId, { state: 'approved' });
  for (let i = 1; i <= 20; i++) s.update(a.allowanceId, { hoursPaid: i });
  assert.equal(at(bytes()), false);
  assert.equal(at(bytes() - 1), true);
  const small = new AllowanceStore(file, () => now.t, bytes());
  small.update(a.allowanceId, { reason: 'longer' });
  assert.equal(small.isFull(), true, 'without a reload');
  assert.equal(ALLOWANCES_MAX_BYTES, 16 * 1024 * 1024);
});

test('a full store still takes every change to an allowance it has, and expires a waiting one', () => {
  const { file, now } = store();
  const s = new AllowanceStore(file, () => now.t, 1);
  const a = s.add(req(), 'a');
  const b = s.add(req(), 'b');
  assert.equal(s.isFull(), true);
  s.update(a.allowanceId, { state: 'approved', signed: perm(), account: ACCOUNT });
  s.update(a.allowanceId, { state: 'active', hoursPaid: 2 });
  now.t += EXPIRE_MS + 1;
  assert.equal(s.liveForHome(a.homeId)!.allowanceId, a.allowanceId);
  const again = new AllowanceStore(file, () => now.t, 1);
  assert.equal(again.get(a.allowanceId)!.hoursPaid, 2);
  assert.equal(again.get(b.allowanceId)!.state, 'expired');
});

test('dropExpiredKeys drops the key lines of expired allowances, writes the file anew, and changes nothing else', () => {
  const { s, file, now } = store();
  const expired = s.add(req(), 'a');
  s.update(expired.allowanceId, { state: 'expired' });
  const waiting = s.add(req(), 'b');
  const ended = s.add(req(), 'c');
  s.update(ended.allowanceId, { state: 'approved', signed: perm(), account: ACCOUNT });
  s.update(ended.allowanceId, { state: 'active' });
  s.update(ended.allowanceId, { state: 'ended', endReason: 'stopped' });
  const view = ownerView(s.get(expired.allowanceId)!, SPENDER);
  const others = [s.get(waiting.allowanceId), s.get(ended.allowanceId)];
  const tight = new AllowanceStore(file, () => now.t, s.all().reduce((n, a) => n + Buffer.byteLength(JSON.stringify(a)) + 1, 0) - 1);
  assert.equal(tight.isFull(), true);
  tight.dropExpiredKeys();
  assert.equal(tight.isFull(), false);
  assert.equal(readFileSync(file, 'utf8').trimEnd().split('\n').length, 3, 'one line for each record');
  for (const x of [tight, new AllowanceStore(file, () => now.t)]) {
    assert.deepEqual(x.get(expired.allowanceId)!.sshKeys, []);
    assert.deepEqual(ownerView(x.get(expired.allowanceId)!, SPENDER), view, 'its owner reads the same');
    assert.equal(x.tokenOk(expired.allowanceId, 'a'), true);
    assert.deepEqual([x.get(waiting.allowanceId), x.get(ended.allowanceId)], others);
    assert.equal(x.permissionHolder(ACCOUNT, perm().permission.salt), ended.allowanceId);
  }
});

test('dropExpiredKeys deletes an expired record older than EXPIRE_MS outright, so its stub cannot hold the store full', () => {
  const { s, file, now } = store();
  const old = s.add(req(), 'a');
  s.update(old.allowanceId, { state: 'expired' });
  // Exactly EXPIRE_MS past its last update is not older than EXPIRE_MS: the record stays, keys dropped.
  now.t += EXPIRE_MS;
  const recent = s.add(req(), 'b');
  s.update(recent.allowanceId, { state: 'expired' });
  s.dropExpiredKeys();
  assert.ok(s.get(old.allowanceId), 'at the bound the record stays');
  assert.deepEqual(s.get(old.allowanceId)!.sshKeys, []);
  // One tick past the bound the stub goes, and its bytes are given back: a store bound at exactly
  // the surviving record's size is full before the drop and not full after it.
  now.t += 1;
  const bound = Buffer.byteLength(JSON.stringify(s.get(recent.allowanceId))) + 1;
  const tight = new AllowanceStore(file, () => now.t, bound);
  assert.equal(tight.isFull(), true);
  tight.dropExpiredKeys();
  assert.equal(tight.isFull(), false, 'the stub bytes are given back');
  assert.equal(tight.get(old.allowanceId), undefined);
  assert.ok(tight.get(recent.allowanceId), 'the younger expired record stays');
  assert.equal(readFileSync(file, 'utf8').trimEnd().split('\n').length, 1, 'the file holds no stub');
  const reloaded = new AllowanceStore(file, () => now.t);
  assert.equal(reloaded.get(old.allowanceId), undefined, 'a reload does not bring it back');
  assert.ok(reloaded.get(recent.allowanceId));
});

test('dropExpiredKeys never deletes an expired record that carries a signed permission', () => {
  const { s, file, now } = store();
  const a = s.add(req(), 'a');
  s.update(a.allowanceId, { state: 'expired' });
  // No live path puts a signed permission on an expired record (signing approves it), but if one is
  // on file the permissionHolder lookup must keep finding it however old the record gets.
  const line = JSON.parse(readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!);
  line.signed = perm();
  line.account = ACCOUNT;
  writeFileSync(file, JSON.stringify(line) + '\n');
  now.t += EXPIRE_MS + 1;
  const s2 = new AllowanceStore(file, () => now.t);
  s2.dropExpiredKeys();
  assert.ok(s2.get(a.allowanceId), 'the signed record stays');
  assert.deepEqual(s2.get(a.allowanceId)!.sshKeys, [], 'its key lines are still dropped');
  assert.equal(s2.permissionHolder(ACCOUNT, perm().permission.salt), a.allowanceId);
  assert.equal(new AllowanceStore(file, () => now.t).permissionHolder(ACCOUNT, perm().permission.salt), a.allowanceId);
});

test('dropExpiredKeys: a rewrite that failed is made at the next call, and then no more', () => {
  const { s, file } = store();
  const a = s.add(req(), 'a');
  s.update(a.allowanceId, { state: 'expired' });
  const before = readFileSync(file, 'utf8');
  mkdirSync(`${file}.tmp`); // a folder in the way of the new file: the write fails
  assert.throws(() => s.dropExpiredKeys());
  assert.equal(readFileSync(file, 'utf8'), before, 'the old file is whole');
  assert.throws(() => s.dropExpiredKeys(), 'still due, so tried again');
  rmdirSync(`${file}.tmp`);
  s.dropExpiredKeys();
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify({ ...s.get(a.allowanceId), sshKeys: [] }) + '\n');
  const { ino } = statSync(file);
  s.dropExpiredKeys();
  assert.equal(statSync(file).ino, ino, 'nothing is due: the file is left alone');
});
