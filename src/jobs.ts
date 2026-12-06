import { createHash, createPublicKey } from 'node:crypto';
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

/** One length-prefixed string of an SSH wire-format blob, or null when it overruns the blob. */
function readSshString(blob: Buffer, off: number): { value: Buffer; next: number } | null {
  if (off + 4 > blob.length) return null;
  const len = blob.readUInt32BE(off);
  if (len > blob.length - off - 4) return null;
  return { value: blob.subarray(off + 4, off + 4 + len), next: off + 4 + len };
}

/** One SSH mpint (a length-prefixed two's-complement integer), or null when it is not one. */
function readSshMpint(blob: Buffer, off: number): { next: number } | null {
  const s = readSshString(blob, off);
  if (!s || s.value.length < 1) return null;
  // A leading zero is only canonical when the next byte needs it (its high bit is set).
  if (s.value[0] === 0 && (s.value.length < 2 || s.value[1] < 0x80)) return null;
  return { next: s.next };
}

// Uncompressed EC point size (0x04 || X || Y) per curve.
const ECDSA_POINT_BYTES: Record<string, number> = {
  'ecdsa-sha2-nistp256': 65,
  'ecdsa-sha2-nistp384': 97,
  'ecdsa-sha2-nistp521': 133,
};

// JWK curve name per SSH key type, for the on-curve check below.
const ECDSA_JWK_CURVE: Record<string, string> = {
  'ecdsa-sha2-nistp256': 'P-256',
  'ecdsa-sha2-nistp384': 'P-384',
  'ecdsa-sha2-nistp521': 'P-521',
};

/**
 * Whether an uncompressed EC point lies on its curve. Node's JWK import rejects points that are not
 * on the curve (including the point at infinity, 0x04 followed by zeroes), which a length-and-prefix
 * check alone cannot catch — and which OpenSSH refuses as a public key.
 */
function isPointOnCurve(type: string, point: Buffer): boolean {
  const crv = ECDSA_JWK_CURVE[type];
  if (!crv) return false;
  const coord = (point.length - 1) / 2;
  try {
    createPublicKey({
      key: {
        kty: 'EC',
        crv,
        x: point.subarray(1, 1 + coord).toString('base64url'),
        y: point.subarray(1 + coord).toString('base64url'),
      },
      format: 'jwk',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the base64 payload is a real SSH public key of the declared type, in SSH wire format: the
 * first length-prefixed string must equal the declared type, the remaining fields must exactly consume
 * the blob, and each type's fields must be well formed (ed25519: one 32-byte key; RSA: two mpints;
 * ECDSA: the matching curve name plus an uncompressed point of the curve's size that lies on the
 * curve). The base64 must also re-encode canonically, so truncated or non-canonical payloads are refused.
 */
function isSshKeyBlob(type: string, payload: string): boolean {
  const blob = Buffer.from(payload, 'base64');
  if (blob.toString('base64') !== payload) return false;
  const first = readSshString(blob, 0);
  if (!first || first.value.toString('utf8') !== type) return false;
  if (type === 'ssh-ed25519') {
    const key = readSshString(blob, first.next);
    return !!key && key.value.length === 32 && key.next === blob.length;
  }
  if (type === 'ssh-rsa') {
    const e = readSshMpint(blob, first.next);
    if (!e) return false;
    const n = readSshMpint(blob, e.next);
    return !!n && n.next === blob.length;
  }
  const curve = { 'ecdsa-sha2-nistp256': 'nistp256', 'ecdsa-sha2-nistp384': 'nistp384', 'ecdsa-sha2-nistp521': 'nistp521' }[type];
  const pointBytes = ECDSA_POINT_BYTES[type];
  if (!curve || !pointBytes) return false;
  const curveField = readSshString(blob, first.next);
  if (!curveField || curveField.value.toString('utf8') !== curve) return false;
  const point = readSshString(blob, curveField.next);
  if (!point || point.value.length !== pointBytes || point.value[0] !== 0x04 || point.next !== blob.length) return false;
  return isPointOnCurve(type, point.value);
}

/**
 * The key set a home is for: `v` must be an array of 1 to MAX_SSH_KEYS authorized_keys lines. Each is cut to
 * `<type> <base64>` (the comment is dropped), then sorted and de-duplicated, so the same keys always give the
 * same set. Null when any line is not a key, or the count is out of range.
 */
export function normalizeSshKeys(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_SSH_KEYS) return null;
  const keys = new Set<string>();
  for (const line of v) {
    if (typeof line !== 'string') return null;
    const t = line.trim();
    if (Buffer.byteLength(t, 'utf8') > MAX_SSH_KEY_BYTES) return null;
    const m = SSH_KEY.exec(t);
    if (!m) return null;
    if (!isSshKeyBlob(m[1], m[2])) return null;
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
