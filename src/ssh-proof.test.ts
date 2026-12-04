import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeIdOf, normalizeSshKeys } from './jobs.js';
import { PROOF_NAMESPACE, proofMessage, verifyHomeProof } from './ssh-proof.js';

const str = (b: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};
const mpint = (b: Buffer): Buffer => str(b[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);

interface TestKey {
  line: string; // normalized `<type> <base64>`
  signProof: (homeId: string, nonce: string, namespace?: string) => string;
}

function armor(raw: Buffer): string {
  const b64 = raw.toString('base64').replace(/.{70}/g, '$&\n');
  return `-----BEGIN SSH SIGNATURE-----\n${b64}\n-----END SSH SIGNATURE-----\n`;
}

function makeKey(kind: 'ed25519' | 'rsa' | 'ec'): TestKey {
  const { publicKey, privateKey } =
    kind === 'ed25519'
      ? generateKeyPairSync('ed25519')
      : kind === 'rsa'
        ? generateKeyPairSync('rsa', { modulusLength: 2048 })
        : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  let blob: Buffer;
  let alg: string;
  let signData: (data: Buffer) => Buffer;
  if (kind === 'ed25519') {
    blob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(Buffer.from(jwk.x!, 'base64url'))]);
    alg = 'ssh-ed25519';
    signData = (d) => sign(null, d, privateKey);
  } else if (kind === 'rsa') {
    blob = Buffer.concat([str(Buffer.from('ssh-rsa')), mpint(Buffer.from(jwk.e!, 'base64url')), mpint(Buffer.from(jwk.n!, 'base64url'))]);
    alg = 'rsa-sha2-256';
    signData = (d) => sign('sha256', d, privateKey);
  } else {
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    blob = Buffer.concat([str(Buffer.from('ecdsa-sha2-nistp256')), str(Buffer.from('nistp256')), str(point)]);
    alg = 'ecdsa-sha2-nistp256';
    signData = (d) => {
      const raw = sign('sha256', d, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      return Buffer.concat([mpint(raw.subarray(0, 32)), mpint(raw.subarray(32))]);
    };
  }
  const type = kind === 'ed25519' ? 'ssh-ed25519' : kind === 'rsa' ? 'ssh-rsa' : 'ecdsa-sha2-nistp256';
  return {
    line: `${type} ${blob.toString('base64')}`,
    signProof: (homeId, nonce, namespace = PROOF_NAMESPACE) => {
      const digest = createHash('sha256').update(proofMessage(homeId, nonce), 'utf8').digest();
      const signed = Buffer.concat([Buffer.from('SSHSIG'), str(Buffer.from(namespace)), str(Buffer.alloc(0)), str(Buffer.from('sha256')), str(digest)]);
      const sigBlob = Buffer.concat([str(Buffer.from(alg)), str(signData(signed))]);
      const version = Buffer.alloc(4);
      version.writeUInt32BE(1);
      const raw = Buffer.concat([Buffer.from('SSHSIG'), version, str(blob), str(Buffer.from(namespace)), str(Buffer.alloc(0)), str(Buffer.from('sha256')), str(sigBlob)]);
      return armor(raw);
    },
  };
}

const NONCE = 'ab'.repeat(32);

for (const kind of ['ed25519', 'rsa', 'ec'] as const) {
  test(`a ${kind} proof verifies for its home and challenge`, () => {
    const k = makeKey(kind);
    const keys = normalizeSshKeys([k.line])!;
    const homeId = homeIdOf(keys);
    assert.equal(verifyHomeProof(keys, homeId, NONCE, k.signProof(homeId, NONCE)), true);
  });
}

test('a proof for another home, nonce, namespace or key does not verify', () => {
  const k = makeKey('ed25519');
  const other = makeKey('ed25519');
  const keys = normalizeSshKeys([k.line])!;
  const homeId = homeIdOf(keys);
  const sig = k.signProof(homeId, NONCE);
  assert.equal(verifyHomeProof(keys, homeId, 'cd'.repeat(32), sig), false, 'wrong nonce');
  assert.equal(verifyHomeProof(keys, 'f'.repeat(16), NONCE, sig), false, 'wrong home');
  assert.equal(verifyHomeProof(keys, homeId, NONCE, k.signProof(homeId, NONCE, 'other-namespace')), false, 'wrong namespace');
  assert.equal(verifyHomeProof(keys, homeId, NONCE, other.signProof(homeId, NONCE)), false, 'key not in the home set');
  assert.equal(verifyHomeProof(keys, homeId, NONCE, 'not a signature'), false, 'malformed');
  // Flip one base64 character inside the signed blob (not the armor text).
  const lines = sig.split('\n');
  const i = lines.findIndex((l) => /^[A-Za-z0-9+/=]{20,}$/.test(l));
  lines[i] = (lines[i]![0] === 'A' ? 'B' : 'A') + lines[i]!.slice(1);
  assert.equal(verifyHomeProof(keys, homeId, NONCE, lines.join('\n')), false, 'tampered');
});

test('a proof by any one of the home\'s keys verifies', () => {
  const a = makeKey('ed25519');
  const b = makeKey('rsa');
  const keys = normalizeSshKeys([a.line, b.line])!;
  const homeId = homeIdOf(keys);
  assert.equal(verifyHomeProof(keys, homeId, NONCE, b.signProof(homeId, NONCE)), true);
});

test('a real ssh-keygen signature verifies', (t) => {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), 'sshproof-'));
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(dir, 'id')], { stdio: 'pipe' });
  } catch {
    t.skip('ssh-keygen not available');
    return;
  }
  const pub = readFileSync(join(dir, 'id.pub'), 'utf8').trim();
  const keys = normalizeSshKeys([pub])!;
  const homeId = homeIdOf(keys);
  const msg = join(dir, 'msg');
  writeFileSync(msg, proofMessage(homeId, NONCE));
  execFileSync('ssh-keygen', ['-Y', 'sign', '-f', join(dir, 'id'), '-n', PROOF_NAMESPACE, msg], { stdio: 'pipe' });
  const sig = readFileSync(`${msg}.sig`, 'utf8');
  assert.equal(verifyHomeProof(keys, homeId, NONCE, sig), true);
});
