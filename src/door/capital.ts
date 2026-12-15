// What the door has put into each host's channels and not taken back: the capital allocator's `locked`.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The capital file's name inside the door data dir. */
export const CAPITAL_FILE = 'capital.json';

/**
 * Per host: the sum of the deposits the door signed (doorPayer's `onDeposit`) minus what it withdrew, in
 * micro-USDC. A JSON file of decimal strings, rewritten whole through a temp file and a rename, so a restart
 * keeps it.
 */
export class CapitalBook {
  private readonly hosts = new Map<string, bigint>();

  constructor(private readonly file: string) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const parsed: unknown = JSON.parse(raw);
    // The book is what the deposit caps count, so a file that does not read back as decimal strings
    // stops the door rather than understating it: BigInt alone takes "-500000" (a negative locked
    // swallows the next deposit, so the cap lets a second one through), "" and false (both 0, the
    // host's locked silently erased), and an array (its entries keyed "0", "1", ...).
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`capital file ${file} must hold an object of host id to decimal micro-USDC`);
    }
    for (const [hostId, v] of Object.entries(parsed)) {
      if (typeof v !== 'string' || !/^\d+$/.test(v)) {
        throw new Error(`capital file ${file}: locked for ${hostId} must be a decimal micro-USDC string`);
      }
      this.hosts.set(hostId, BigInt(v));
    }
  }

  locked(hostId: string): bigint {
    return this.hosts.get(hostId) ?? 0n;
  }

  /** A deposit the door signed into this host's channel. */
  deposited(hostId: string, amount: bigint): void {
    this.hosts.set(hostId, this.locked(hostId) + amount);
    this.save();
  }

  /** Funds that came back from this host's channel, or a signed deposit that lapsed without landing. */
  withdrawn(hostId: string, amount: bigint): void {
    const left = this.locked(hostId) - amount;
    this.hosts.set(hostId, left > 0n ? left : 0n);
    this.save();
  }

  private save(): void {
    const rows = Object.fromEntries([...this.hosts].map(([k, v]) => [k, v.toString()]));
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/**
 * The door's capital at risk in a host's channels, what the caps count (ruling R10): deposited, less withdrawn
 * (the book), less what the host has charged (money already paid for ticks is not at risk), floored at 0.
 */
export function capitalAtRisk(book: Pick<CapitalBook, 'locked'>, charged: (hostId: string) => bigint): (hostId: string) => bigint {
  return (hostId) => {
    const left = book.locked(hostId) - charged(hostId);
    return left > 0n ? left : 0n;
  };
}
