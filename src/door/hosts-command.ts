import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOSTS_FILE, HostRegistry } from './hosts.js';

/**
 * `charter-door hosts drop <hostId>`: drops a host in the data dir's registry for good. A running door picks it
 * up; its reaper then withdraws the host's channels once no lease ticks on it.
 */
export function hostsCommand(args: string[], env: NodeJS.ProcessEnv, now: () => number, out: (m: string) => void): number {
  const hostId = args[1]?.trim().toLowerCase();
  if (args.length !== 2 || args[0] !== 'drop' || !hostId || !/^[0-9a-f]{64}$/.test(hostId)) {
    out('usage: charter-door hosts drop <hostId (64 hex)>');
    return 2;
  }
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (!dataDir) {
    out('CHARTER_DATA_DIR is required');
    return 2;
  }
  const file = join(dataDir, HOSTS_FILE);
  if (!existsSync(file)) {
    out(`no host registry at ${file}: nothing to drop (is CHARTER_DATA_DIR the door's data dir?)`);
    return 1;
  }
  // Read, never written here: the running door owns the file. A corrupt registry must not crash the
  // operator's command with a stack trace: report it and drop nothing, leaving the file in place.
  // A registry whose hosts is not an array is corrupt the same way unparseable JSON is. Every entry
  // must be an object with a string hostId: a malformed entry anywhere in the array makes the whole
  // registry untrustworthy, even when the requested host is itself well-formed — dropping from a
  // corrupt registry would act on records the door can no longer vouch for.
  let known: boolean;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const hosts = (parsed as { hosts?: unknown } | null)?.hosts;
    if (!Array.isArray(hosts)) throw new Error('hosts is not an array');
    if (!hosts.every((h) => typeof h === 'object' && h !== null && typeof (h as { hostId?: unknown }).hostId === 'string')) {
      throw new Error('a host entry is malformed');
    }
    known = hosts.some((h) => (h as { hostId: string }).hostId === hostId);
  } catch {
    out(`host registry ${file} does not read (corrupt?): nothing dropped`);
    return 1;
  }
  if (!known) {
    out(`no host ${hostId} in ${file}`);
    return 1;
  }
  HostRegistry.drop(file, hostId, now());
  out(`dropped ${hostId}`);
  return 0;
}
