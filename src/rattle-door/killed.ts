// For tests that kill a door in the middle of what it does.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { skip } from './made.js';

export const noStrace = skip || ((process.env.PATH ?? '').split(':').some((at) => existsSync(join(at, 'strace'))) ? false : 'there is no strace in PATH');
const AT_ONCE = 8;

/** Runs them, some at once, and gives what they say. All have their turn, also after one that failed. */
export async function each<T>(t: { diagnostic(line: string): void }, cases: T[], nameOf: (one: T) => string, run: (one: T) => Promise<string | null>): Promise<Array<string | null>> {
  const out: Array<string | null> = [];
  const failed: string[] = [];
  let at = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async (_, n) => {
    await sleep(n * 300);
    while (at < cases.length) {
      const place = at++;
      const one = cases[place]!;
      await run(one).then((row) => { out[place] = row; if (row) t.diagnostic(row); }, (e: unknown) => { failed.push(`${nameOf(one)}: ${e instanceof Error ? e.message : String(e)}`); });
    }
  }));
  assert.deepEqual(failed, []);
  return out;
}

/** A write of a file: by which call, and its place among those of its thread, since strace counts so. */
export interface Write { call: string; file: string; nth: number }
const CALLS = ['rename', 'renameat', 'renameat2', 'fsync', 'fdatasync', 'write', 'pwrite64'];
/** Starts a door so that its writes are in this log. */
export const logged = (log: string): string[] => ['strace', '-f', '-y', '-s', '4096', '-o', log, '-e', `trace=${CALLS.join(',')}`];
export function writesIn(log: string, dataDir: string): Write[] {
  const seen = new Map<string, number>();
  const writes = new Set<string>();
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const [, thread, call, rest] = /^(\d+) +(\w+)\((.*)$/.exec(line) ?? [];
    // For a rename that is the new name.
    const at = rest?.lastIndexOf(`${dataDir}/`) ?? -1;
    if (!thread || !CALLS.includes(call!) || at < 0) continue;
    const file = /^[^">]+/.exec(rest!.slice(at + dataDir.length + 1))![0];
    // Of the writes themselves only those of the journals: any other goes to a new file, whose rename counts.
    if (call!.includes('write') && !/^(asked|settling)\.jsonl$/.test(file)) continue;
    // The temporary file of a channel is called after the moment. Its rename comes right after.
    if (file.endsWith('.tmp')) continue;
    const by = `${thread} ${call} ${file}`;
    seen.set(by, (seen.get(by) ?? 0) + 1);
    writes.add(JSON.stringify({ call, file, nth: seen.get(by) }));
  }
  return [...writes].map((it) => JSON.parse(it) as Write);
}
/** Starts a door that is killed before this write. A channel's file has its id for a name. */
export const killedBefore = ({ call, file, nth }: Write) => (dataDir: string): string[] => ['strace', '-f', '-o', '/dev/null', '-P', join(dataDir, file), '-e', `trace=${call}`, '-e', `inject=${call}:error=EIO:signal=SIGKILL:when=${nth}`];
export const nameOf = ({ call, file, nth }: Write): string => `before ${call} ${nth} of ${file.replace(/0x[0-9a-f]{64}/, 'a channel')}`;
