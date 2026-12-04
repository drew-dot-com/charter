// Proof that a renter holds a private key for one of a home's public keys: an OpenSSH
// signature (ssh-keygen -Y sign, namespace `charter-home`) over a door-issued challenge.
// A home's id is a hash of its public keys, which are public; without this proof anyone
// who knows the keys can open the home, pin it to their host, bind its referral, and let
// the box's own wallet pay for the lease. Verification is node:crypto only: the SSH wire
// formats (key blobs, SSHSIG) are parsed by hand and the key is imported as a JWK.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export const PROOF_NAMESPACE = 'charter-home';

/** The exact message a home proof signs: binds the proof to one home and one challenge. */
export function proofMessage(homeId: string, nonce: string): string {
  return `${PROOF_NAMESPACE}:${homeId}:${nonce}`;
}

function readU32(buf: Buffer, off: number): number | null {
  return off + 4 <= buf.length ? buf.readUInt32BE(off) : null;
}

/** One SSH string (uint32 length + bytes) at `off`, or null when malformed. */
function readString(buf: Buffer, off: number): { bytes: Buffer; next: number } | null {
  const len = readU32(buf, off);
  if (len === null || off + 4 + len > buf.length) return null;
  return { bytes: buf.subarray(off + 4, off + 4 + len), next: off + 4 + len };
}

const b64url = (b: Buffer): string => b.toString('base64url');

/** An mpint's magnitude bytes: the value without its sign byte. */
function magnitude(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
}

const EC_CURVES: Record<string, { crv: string; hash: string; size: number }> = {
  nistp256: { crv: 'P-256', hash: 'sha256', size: 32 },
  nistp384: { crv: 'P-384', hash: 'sha384', size: 48 },
  nistp521: { crv: 'P-521', hash: 'sha512', size: 66 },
};

/** A public key blob as a KeyObject, or null when the type or shape is not one a home takes. */
function keyObject(blob: Buffer): { key: KeyObject; type: string } | null {
  const t = readString(blob, 0);
  if (!t) return null;
  const type = t.bytes.toString('utf8');
  try {
    if (type === 'ssh-ed25519') {
      const k = readString(blob, t.next);
      if (!k || k.bytes.length !== 32 || k.next !== blob.length) return null;
      return { key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64url(k.bytes) }, format: 'jwk' }), type };
    }
    if (type === 'ssh-rsa') {
      const e = readString(blob, t.next);
      const n = e && readString(blob, e.next);
      if (!e || !n || n.next !== blob.length) return null;
      return { key: createPublicKey({ key: { kty: 'RSA', e: b64url(magnitude(e.bytes)), n: b64url(magnitude(n.bytes)) }, format: 'jwk' }), type };
    }
    if (type.startsWith('ecdsa-sha2-')) {
      const curve = readString(blob, t.next);
      const point = curve && readString(blob, curve.next);
      if (!curve || !point || point.next !== blob.length) return null;
      const spec = EC_CURVES[curve.bytes.toString('utf8')];
      if (!spec || point.bytes.length !== 1 + 2 * spec.size || point.bytes[0] !== 4) return null;
      const x = point.bytes.subarray(1, 1 + spec.size);
      const y = point.bytes.subarray(1 + spec.size);
      return { key: createPublicKey({ key: { kty: 'EC', crv: spec.crv, x: b64url(x), y: b64url(y) }, format: 'jwk' }), type };
    }
  } catch {
    return null;
  }
  return null;
}

const ARMOR = /-----BEGIN SSH SIGNATURE-----\s*([A-Za-z0-9+/=\s]+?)-----END SSH SIGNATURE-----/;

/**
 * True when `signature` is a valid OpenSSH signature, by one of `normalizedKeys`, over
 * `proofMessage(homeId, nonce)` in the charter-home namespace. Anything malformed,
 * mismatched or unverifiable is false.
 */
export function verifyHomeProof(normalizedKeys: string[], homeId: string, nonce: string, signature: string): boolean {
  const m = ARMOR.exec(signature);
  if (!m) return false;
  let raw: Buffer;
  try {
    raw = Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64');
  } catch {
    return false;
  }
  // The armored blob: raw "SSHSIG", uint32 version, then SSH strings.
  if (raw.length < 10 || raw.subarray(0, 6).toString('utf8') !== 'SSHSIG') return false;
  const version = readU32(raw, 6);
  if (version !== 1) return false;
  const pub = readString(raw, 10);
  const ns = pub && readString(raw, pub.next);
  const reserved = ns && readString(raw, ns.next);
  const hashAlg = reserved && readString(raw, reserved.next);
  const sig = hashAlg && readString(raw, hashAlg.next);
  if (!pub || !ns || !reserved || !hashAlg || !sig || sig.next !== raw.length) return false;
  if (ns.bytes.toString('utf8') !== PROOF_NAMESPACE) return false;
  const hashName = hashAlg.bytes.toString('utf8');
  if (hashName !== 'sha256' && hashName !== 'sha512') return false;

  // The signing key must be one of the home's keys, byte for byte.
  const pubLine = pub.bytes;
  const known = normalizedKeys.some((line) => {
    const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
    return blob.equals(pubLine);
  });
  if (!known) return false;
  const ko = keyObject(pubLine);
  if (!ko) return false;

  const sigAlg = readString(sig.bytes, 0);
  const sigBytes = sigAlg && readString(sig.bytes, sigAlg.next);
  if (!sigAlg || !sigBytes || sigBytes.next !== sig.bytes.length) return false;
  const alg = sigAlg.bytes.toString('utf8');

  // The signed data: MAGIC_PREAMBLE + namespace + reserved + hash_algorithm + H(message).
  const str = (b: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const digest = createHash(hashName).update(proofMessage(homeId, nonce), 'utf8').digest();
  const signed = Buffer.concat([Buffer.from('SSHSIG'), str(ns.bytes), str(reserved.bytes), str(hashAlg.bytes), str(digest)]);

  try {
    if (ko.type === 'ssh-ed25519') {
      return alg === 'ssh-ed25519' && verify(null, signed, ko.key, sigBytes.bytes);
    }
    if (ko.type === 'ssh-rsa') {
      if (alg === 'rsa-sha2-256') return verify('sha256', signed, ko.key, sigBytes.bytes);
      if (alg === 'rsa-sha2-512') return verify('sha512', signed, ko.key, sigBytes.bytes);
      return false;
    }
    if (ko.type.startsWith('ecdsa-sha2-')) {
      const spec = EC_CURVES[ko.type.slice('ecdsa-sha2-'.length)];
      if (!spec || alg !== ko.type) return false;
      const r = readString(sigBytes.bytes, 0);
      const s = r && readString(sigBytes.bytes, r.next);
      if (!r || !s || s.next !== sigBytes.bytes.length) return false;
      const pad = (b: Buffer): Buffer => {
        const mag = magnitude(b);
        return mag.length === spec.size ? mag : Buffer.concat([Buffer.alloc(spec.size - mag.length), mag]);
      };
      return verify(spec.hash, signed, { key: ko.key, dsaEncoding: 'ieee-p1363' }, Buffer.concat([pad(r.bytes), pad(s.bytes)]));
    }
  } catch {
    return false;
  }
  return false;
}
