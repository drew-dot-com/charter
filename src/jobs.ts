import { createHash } from 'node:crypto';
import { FETCH_IMAGE, HERMES_IMAGE, HOME_IMAGE, HOME_IMAGES, JOB_IMAGES, PYTHON_IMAGE } from './images.js';
import type { JobSpec } from './types.js';

export { FETCH_IMAGE, HERMES_IMAGE, HOME_IMAGE, HOME_IMAGES, JOB_IMAGES, PYTHON_IMAGE };

export const MAX_URLS = 5;
/** Largest script the python job takes. Keeps the open request small. */
export const MAX_SCRIPT_BYTES = 8 * 1024;

export const MAX_SSH_KEYS = 8;
/** Longest single key line. Fits a 4096-bit RSA key and keeps the open request small. */
export const MAX_SSH_KEY_BYTES = 1024;

// The key types a home takes; ssh-dss is long dead and security-key types are not supported.
const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]*)?$/;

/**
 * Whether `b64` is a real SSH public key blob of `type`: canonical base64 that decodes to
 * length-prefixed wire-format fields which exactly consume the blob, the first naming the
 * declared type, and the fields that key type requires: an ed25519 key is exactly one 32-byte
 * field, an RSA key is exactly the two mpints (e, n), and an ECDSA key is exactly its curve
 * name and one uncompressed point of that curve's length (65 bytes for nistp256, 97 for
 * nistp384, 133 for nistp521). Without this, `ssh-ed25519 AAAA` or a payload whose embedded
 * type differs from the declared one would pass, get hashed into a homeId, and provision a
 * paid home whose authorized_keys sshd rejects — the renter pays for a box they cannot log
 * into (#43).
 */
/** The magnitude of a positive SSH mpint, or null: an mpint whose first byte has its high bit set is
 * negative, and leading zero bytes carry no value. Zero itself has no magnitude here. */
function mpintMagnitude(f: Uint8Array): Uint8Array | null {
  if (f.length === 0 || (f[0]! & 0x80) !== 0) return null;
  let i = 0;
  while (i < f.length && f[i] === 0) i++;
  return i === f.length ? null : f.subarray(i);
}

/** Whether RSA mpints (e, n) are key material OpenSSH parses: a positive odd exponent of at least 3 and a
 * positive modulus of at least 1024 bits, its minimum. Anything else is a line sshd rejects. */
function rsaKeyMaterial(e: Uint8Array, n: Uint8Array): boolean {
  const em = mpintMagnitude(e);
  const nm = mpintMagnitude(n);
  if (!em || !nm) return false;
  if ((em[em.length - 1]! & 1) === 0 || (em.length === 1 && em[0]! < 3)) return false;
  return (nm.length - 1) * 8 + (32 - Math.clz32(nm[0]!)) >= 1024;
}

/** The NIST prime curves an ECDSA key names: the field prime p and b in y^2 = x^3 - 3x + b (mod p). */
const ECDSA_CURVES: Record<string, { curve: string; point: number; p: bigint; b: bigint }> = {
  'ecdsa-sha2-nistp256': {
    curve: 'nistp256', point: 65,
    p: (1n << 256n) - (1n << 224n) + (1n << 192n) + (1n << 96n) - 1n,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
  },
  'ecdsa-sha2-nistp384': {
    curve: 'nistp384', point: 97,
    p: (1n << 384n) - (1n << 128n) - (1n << 96n) + (1n << 32n) - 1n,
    b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
  },
  'ecdsa-sha2-nistp521': {
    curve: 'nistp521', point: 133,
    p: (1n << 521n) - 1n,
    b: 0x0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00n,
  },
};

/** Whether an uncompressed ECDSA point lies on its curve: both coordinates in the field and satisfying
 * the curve equation. A point off the curve is a line OpenSSH will not parse. */
function ecdsaPointOnCurve(pt: Uint8Array, p: bigint, b: bigint): boolean {
  const half = (pt.length - 1) / 2;
  const coord = (bytes: Uint8Array): bigint => bytes.reduce((v, byte) => (v << 8n) | BigInt(byte), 0n);
  const x = coord(pt.subarray(1, 1 + half));
  const y = coord(pt.subarray(1 + half));
  if (x >= p || y >= p) return false;
  const lhs = (y * y) % p;
  const rhs = (((x * x * x - 3n * x + b) % p) + p) % p;
  return lhs === rhs;
}

function isSshKeyBlob(type: string, b64: string): boolean {
  const raw = Buffer.from(b64, 'base64');
  if (raw.toString('base64') !== b64) return false; // non-canonical base64
  const fields: Buffer[] = [];
  let off = 0;
  while (off < raw.length) {
    if (off + 4 > raw.length) return false;
    const n = raw.readUInt32BE(off);
    off += 4;
    if (off + n > raw.length) return false;
    fields.push(raw.subarray(off, off + n));
    off += n;
  }
  if (fields.length < 2 || fields[0].toString('utf8') !== type) return false;
  if (type === 'ssh-ed25519') return fields.length === 2 && fields[1].length === 32;
  if (type === 'ssh-rsa') return fields.length === 3 && rsaKeyMaterial(fields[1], fields[2]);
  // ecdsa-sha2-nistp{256,384,521}: the curve name, then one uncompressed point on that curve.
  const ecdsa = ECDSA_CURVES[type];
  if (!ecdsa) return false;
  return fields.length === 3 && fields[1].toString('utf8') === ecdsa.curve
    && fields[2].length === ecdsa.point && fields[2][0] === 0x04 && ecdsaPointOnCurve(fields[2], ecdsa.p, ecdsa.b);
}

/**
 * The key set a home is for: `v` must be an array of 1 to MAX_SSH_KEYS authorized_keys lines. Each is cut to
 * `<type> <base64>` (the comment is dropped), then sorted and de-duplicated, so the same keys always give the
 * same set. Null when any line is not a key, or the count is out of range. The blob check is on by default;
 * `checkBlob: false` skips it (shape, count and byte length still apply) for keys that were already
 * accepted: the host re-validates a stored job on every create, including a restart, and a live home
 * opened with a junk key before the blob check must not close after the host upgrades.
 */
export function normalizeSshKeys(v: unknown, opts: { checkBlob?: boolean } = {}): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_SSH_KEYS) return null;
  const keys = new Set<string>();
  for (const line of v) {
    if (typeof line !== 'string') return null;
    const t = line.trim();
    if (Buffer.byteLength(t, 'utf8') > MAX_SSH_KEY_BYTES) return null;
    const m = SSH_KEY.exec(t);
    if (!m || (opts.checkBlob !== false && !isSshKeyBlob(m[1], m[2]))) return null;
    keys.add(`${m[1]} ${m[2]}`);
  }
  return [...keys].sort();
}

/** A home's identity: the first 16 hex of the SHA-256 of its normalized key set. */
export function homeIdOf(normalized: string[]): string {
  return createHash('sha256').update(normalized.join('\n')).digest('hex').slice(0, 16);
}

function isUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2000 || v.includes(',')) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A script the python job will take: non-blank, no NUL, at most MAX_SCRIPT_BYTES of UTF-8. */
export function isScript(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && !v.includes('\0') && Buffer.byteLength(v, 'utf8') <= MAX_SCRIPT_BYTES;
}

export function fetchJob(urls: string[]): JobSpec {
  return { image: FETCH_IMAGE, args: { URLS: urls.join(',') } };
}

export function pythonJob(script: string): JobSpec {
  return { image: PYTHON_IMAGE, args: { SCRIPT: script } };
}

export function isHomeImage(v: unknown): v is string {
  return typeof v === 'string' && HOME_IMAGES.includes(v);
}

export function homeJob(normalized: string[], image: string = HOME_IMAGE): JobSpec {
  return { image, args: { SSH_KEYS: normalized.join('\n') } };
}

/**
 * The job a renter's request body asks for: `{ urls: string[] }` for a fetch, `{ python: { script } }` for a
 * script, `{ home: { sshKeys: string[], image? } }` for a home (image is one of the home images, default charter-home). Exactly one of the three. Null when none is well formed.
 */
export function jobFromBody(body: { urls?: unknown; python?: unknown; home?: unknown }): JobSpec | null {
  const { urls, python, home } = body;
  if ([urls, python, home].filter((x) => x !== undefined).length > 1) return null;
  if (home !== undefined) {
    if (typeof home !== 'object' || home === null || Array.isArray(home)) return null;
    const { sshKeys, image = HOME_IMAGE } = home as { sshKeys?: unknown; image?: unknown };
    const keys = normalizeSshKeys(sshKeys);
    return keys && isHomeImage(image) ? homeJob(keys, image) : null;
  }
  if (urls !== undefined) {
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS || !urls.every(isUrl)) return null;
    return fetchJob(urls);
  }
  if (typeof python !== 'object' || python === null || Array.isArray(python)) return null;
  const { script } = python as { script?: unknown };
  return isScript(script) ? pythonJob(script) : null;
}
