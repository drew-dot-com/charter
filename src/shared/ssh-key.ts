// The one SSH key blob check, used by the door and host (src/jobs.ts) and the browser
// (web/keys.ts). The MCP package keeps an identical copy at mcp/src/ssh-key.ts (the same
// pattern as home-ssh.ts) so its build layout stays dist/main.js; a parity test keeps
// the two files byte-identical so they cannot drift apart. Written without Node APIs
// (atob/btoa/TextDecoder/DataView/BigInt only) so the browser bundle and both Node
// builds take it as-is. The mcp/ package is MIT while the rest of the tree is
// AGPL-3.0-only; this file is offered under either, so the MCP copy does not change
// that package's license.

/**
 * Whether `b64` is a real SSH public key blob of `type`: canonical base64 that decodes to
 * length-prefixed wire-format fields which exactly consume the blob, the first naming the
 * declared type, and the fields that key type requires: an ed25519 key is exactly one 32-byte
 * field, an RSA key is exactly the two positive mpints (e, n) with an odd exponent of at
 * least 3 and an odd modulus of at least 1024 bits (the floor sshd applies), and an ECDSA
 * key is exactly its curve
 * name and one uncompressed point of that curve's length (65 bytes for nistp256, 97 for
 * nistp384, 133 for nistp521) that actually lies on the curve. Without this, `ssh-ed25519 AAAA`
 * or a payload whose embedded type differs from the declared one would pass, get hashed into a
 * homeId, and provision a paid home whose authorized_keys sshd rejects — the renter pays for a
 * box they cannot log into (#43); the same holds for an ECDSA key whose point is off its curve,
 * e.g. corrupted in the paste while keeping its length (#592).
 */
export function isSshKeyBlob(type: string, b64: string): boolean {
  let raw: Uint8Array;
  let bin: string;
  try {
    bin = atob(b64);
    raw = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  // Re-encode the binary string atob gave us instead of spreading raw into call
  // arguments, which throws RangeError on a large (but valid-base64) blob.
  if (btoa(bin) !== b64) return false; // non-canonical base64
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const text = new TextDecoder();
  const fields: Uint8Array[] = [];
  let off = 0;
  while (off < raw.length) {
    if (off + 4 > raw.length) return false;
    const n = view.getUint32(off);
    off += 4;
    if (off + n > raw.length) return false;
    fields.push(raw.subarray(off, off + n));
    off += n;
  }
  if (fields.length < 2 || text.decode(fields[0]) !== type) return false;
  if (type === 'ssh-ed25519') return fields.length === 2 && fields[1]!.length === 32;
  if (type === 'ssh-rsa') {
    const exp = fields[1]!;
    const mod = fields[2]!;
    // e = 1 is the identity, an even e is not a usable RSA exponent, and an even modulus is not a product of two primes.
    return fields.length === 3 && sshMpintBits(exp) >= 2 && sshMpintOdd(exp)
      && sshMpintBits(mod) >= 1024 && sshMpintOdd(mod);
  }
  // ecdsa-sha2-nistp{256,384,521}: the curve name, then one uncompressed point that lies on it.
  const ECDSA: Record<string, { curve: string; point: number; p: bigint; b: bigint }> = {
    'ecdsa-sha2-nistp256': { curve: 'nistp256', point: 65, p: 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFFn, b: 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604Bn },
    'ecdsa-sha2-nistp384': { curve: 'nistp384', point: 97, p: 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFFFF0000000000000000FFFFFFFFn, b: 0xB3312FA7E23EE7E4988E056BE3F82D19181D9C6EFE8141120314088F5013875AC656398D8A2ED19D2A85C8EDD3EC2AEFn },
    'ecdsa-sha2-nistp521': { curve: 'nistp521', point: 133, p: 0x01FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFn, b: 0x0051953EB9618E1C9A1F929A21A0B68540EEA2DA725B99B315F3B8B489918EF109E156193951EC7E937B1652C0BD3BB1BF073573DF883D2C34F1EF451FD46B503F00n },
  };
  const ecdsa = ECDSA[type];
  if (!ecdsa) return false;
  return fields.length === 3 && text.decode(fields[1]) === ecdsa.curve
    && fields[2]!.length === ecdsa.point && fields[2]![0] === 0x04 && isOnCurve(ecdsa, fields[2]!);
}

function sshMpintBits(mpint: Uint8Array): number {
  if (mpint.length === 0 || (mpint[0]! & 0x80) !== 0) return 0; // empty or negative
  let i = 0;
  while (i < mpint.length && mpint[i] === 0) i++;
  if (i === mpint.length) return 0;
  let bits = (mpint.length - i - 1) * 8;
  for (let v = mpint[i]!; v > 0; v >>= 1) bits++;
  return bits;
}

function sshMpintOdd(mpint: Uint8Array): boolean {
  return mpint.length > 0 && (mpint[mpint.length - 1]! & 1) === 1;
}

/**
 * Whether an uncompressed point (0x04 || x || y) lies on its NIST curve: x, y < p and
 * y² ≡ x³ − 3x + b (mod p). The length check alone cannot tell a corrupted paste from a real
 * key — a flipped base64 character keeps the length but moves the point off the curve (#592).
 */
function isOnCurve(curve: { p: bigint; b: bigint }, point: Uint8Array): boolean {
  const n = (point.length - 1) / 2;
  const hex = (bs: Uint8Array) => Array.from(bs, (b) => b.toString(16).padStart(2, '0')).join('');
  const x = BigInt(`0x${hex(point.subarray(1, 1 + n))}`);
  const y = BigInt(`0x${hex(point.subarray(1 + n))}`);
  if (x >= curve.p || y >= curve.p) return false;
  return (y * y) % curve.p === (((x * x * x - 3n * x + curve.b) % curve.p) + curve.p) % curve.p;
}
