// Signing a home proof from the renter's machine: ask the door for a challenge, sign it with a
// private key from ~/.ssh whose public half is one of the home's keys (ssh-keygen -Y sign).
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSshKeys } from '../jobs.js';
import { PROOF_NAMESPACE } from '../ssh-proof.js';
import type { Answer } from '../fund/door-client.js';

export interface HomeProof {
  nonce: string;
  signature: string;
}

/** The private key in `sshDir` whose public half is one of `sshKeys`, or undefined. */
export function findPrivateKey(sshKeys: string[], sshDir: string = join(homedir(), '.ssh')): string | undefined {
  const wanted = new Set(normalizeSshKeys(sshKeys) ?? []);
  let names: string[];
  try {
    names = readdirSync(sshDir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith('.pub')) continue;
    try {
      const pub = normalizeSshKeys([readFileSync(join(sshDir, name), 'utf8')]);
      if (pub && wanted.has(pub[0]!)) return join(sshDir, name.slice(0, -4));
    } catch {
      // An unreadable or malformed .pub is not a candidate.
    }
  }
  return undefined;
}

/** Signs `message` with `ssh-keygen -Y sign`; undefined when ssh-keygen or the key cannot. */
export async function signProof(keyFile: string, message: string): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'charter-proof-'));
  try {
    const file = join(dir, 'message');
    writeFileSync(file, message);
    const ok = await new Promise<boolean>((resolve) => {
      execFile('ssh-keygen', ['-Y', 'sign', '-f', keyFile, '-n', PROOF_NAMESPACE, file], (e) => resolve(!e));
    });
    return ok ? readFileSync(`${file}.sig`, 'utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A proof for opening this home, signed with a matching private key from ~/.ssh. Undefined when no
 * key is at hand and the home is unclaimed (it opens as before, unclaimed). Throws when the home is
 * claimed and no key here can sign: opening it needs the key holder.
 */
export async function homeProofFor(
  post: (path: string, json: unknown) => Promise<Answer>,
  sshKeys: string[],
  opts: { sshDir?: string } = {},
): Promise<HomeProof | undefined> {
  const a = await post('/v1/homes/challenge', { sshKeys });
  const { claimed, nonce, message } = (a.body ?? {}) as { claimed?: unknown; nonce?: unknown; message?: unknown };
  if (a.status !== 200 || typeof nonce !== 'string' || typeof message !== 'string') return undefined;
  const keyFile = findPrivateKey(sshKeys, opts.sshDir);
  if (!keyFile) {
    if (claimed === true) throw new Error('this home is claimed by a key proof and no matching private key is in ~/.ssh: open it from a machine that holds one of its keys');
    return undefined;
  }
  const signature = await signProof(keyFile, message);
  return signature ? { nonce, signature } : undefined;
}
