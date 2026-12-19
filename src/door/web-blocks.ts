import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copyAsideCorrupt, CorruptStateFile, parseStateJson, readStateText } from './state-file.js';

export const WEB_BLOCKS_FILE = 'web-blocks.json';

export interface WebBlock {
  homeId: string;
  /** True: the home gets no web address. False: a block that was lifted. */
  blocked: boolean;
  /** Epoch ms of the last change. */
  at: number;
}

/**
 * Homes whose web address the door has taken down, by home id. A file in the door's data dir, read on
 * every use, so `charter-door web block` (another process) reaches the running door; written whole
 * (temp file, then rename). With no path it is memory only (tests). A lifted block stays in the file as
 * `blocked: false`, so the door turns a running lease's address on again, also after a restart.
 */
function blockOf(v: unknown): WebBlock | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const b = v as Record<string, unknown>;
  if (typeof b.homeId !== 'string' || b.homeId === '') return undefined;
  if (typeof b.blocked !== 'boolean') return undefined;
  if (typeof b.at !== 'number' || !Number.isFinite(b.at)) return undefined;
  return { homeId: b.homeId, blocked: b.blocked, at: b.at };
}

export class WebBlocks {
  private mem = new Map<string, WebBlock>();
  /** The corrupt text already copied aside, so a check every minute does not spawn a copy a minute. */
  private corruptRaw: string | undefined;

  constructor(private readonly file?: string) {}

  private load(): Map<string, WebBlock> {
    if (!this.file) return this.mem;
    const raw = readStateText(this.file);
    if (raw === undefined) return new Map();
    try {
      const list = parseStateJson(this.file, raw);
      if (!Array.isArray(list)) throw new CorruptStateFile(this.file, 'not a list of blocks');
      const map = new Map<string, WebBlock>();
      for (const v of list) {
        const b = blockOf(v);
        if (!b) throw new CorruptStateFile(this.file, 'a block is missing fields');
        map.set(b.homeId, b);
      }
      return map;
    } catch (e) {
      if (!(e instanceof CorruptStateFile)) throw e;
      // Never silently start with no blocks: empty would hand a web address back to a home the
      // operator took down. The file is copied aside for inspection and left in place, so a restart
      // re-detects it, and every reader refuses with the file named (see state-file.ts).
      if (this.corruptRaw !== raw) {
        this.corruptRaw = raw;
        copyAsideCorrupt(this.file);
      }
      throw e;
    }
  }

  blocked(homeId: string): boolean {
    return this.load().get(homeId)?.blocked === true;
  }

  all(): WebBlock[] {
    return [...this.load().values()];
  }

  set(homeId: string, blocked: boolean, now: number): void {
    const map = this.load();
    map.set(homeId, { homeId, blocked, at: now });
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/**
 * `charter-door web block <homeId>`, `web unblock <homeId>`, `web list`: takes a home's web address down,
 * or gives it back. The running door reads the file: a lease opened on a blocked home gets no web
 * address, and a lease already running is turned off on its host within a minute (enforceWeb).
 */
export function webCommand(args: string[], env: NodeJS.ProcessEnv, now: () => number, out: (m: string) => void): number {
  const usage = (): number => {
    out('usage: charter-door web block <homeId (16 hex)> | web unblock <homeId> | web list');
    return 2;
  };
  const [verb, homeId] = args;
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  try {
    if (verb === 'list' && args.length === 1) {
      if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
      const blocked = new WebBlocks(join(dataDir, WEB_BLOCKS_FILE)).all().filter((b) => b.blocked);
      out(blocked.length ? blocked.map((b) => `${b.homeId} blocked since ${new Date(b.at).toISOString()}`).join('\n') : 'no home is blocked');
      return 0;
    }
    if ((verb !== 'block' && verb !== 'unblock') || args.length !== 2 || !homeId || !/^[0-9a-f]{16}$/.test(homeId)) return usage();
    if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
    new WebBlocks(join(dataDir, WEB_BLOCKS_FILE)).set(homeId, verb === 'block', now());
    out(verb === 'block' ? `blocked ${homeId}: no web address from its next lease on, and a running one is turned off within a minute` : `unblocked ${homeId}`);
    return 0;
  } catch (e) {
    if (e instanceof CorruptStateFile) return (out(e.message), 1);
    throw e;
  }
}

/** What enforceWeb needs to know of a lease in the door's ledger. */
export interface WebLease {
  leaseId: string;
  homeId?: string;
  /** The door pays no further tick for it. */
  stopped: boolean;
  /** Its host gives homes a web address (the offer's home.http at open). */
  http: boolean;
  /** Its host says now that it can serve a home's static files (the offer's home.staticWeb). */
  staticWeb?: boolean;
}

/** A lease's web address at its host: full, static files only, or none. */
export type WebState = boolean | 'static';

/**
 * One pass: every lease the door still pays, on a home that has a block (set or lifted) and a host with
 * web names, is told its state once: off while blocked, else what its grant allows (static files only until the
 * grantee pays an hour; off on a host that cannot serve those), else on. `applied` remembers what each lease was
 * last told, so a pass with nothing new sends nothing; a call that fails is sent again on the next pass,
 * unless the host answers that the lease is over (409), which ends the matter for that lease.
 */
export async function enforceWeb(d: {
  blocks: WebBlocks;
  leases: () => WebLease[];
  web: (leaseId: string, on: WebState) => Promise<void>;
  applied: Map<string, WebState>;
  /** A home's web address under a live grant ('static' until the grantee pays an hour), undefined with none. */
  grantWeb: (homeId: string) => 'on' | 'static' | undefined;
  log?: (m: string) => void;
}): Promise<void> {
  const blocks = new Map(d.blocks.all().map((b) => [b.homeId, b.blocked]));
  for (const l of d.leases()) {
    if (l.stopped || !l.http || !l.homeId) continue;
    const blocked = blocks.get(l.homeId);
    const grant = d.grantWeb(l.homeId);
    // A home neither blocked nor on a grant is left as it opened.
    if (blocked === undefined && grant === undefined) continue;
    const on: WebState = blocked === true ? false : grant !== 'static' ? true : l.staticWeb === true ? 'static' : false;
    const word = on === 'static' ? 'static' : on ? 'on' : 'off';
    // Never told anything: the host's state is unknown — a lease opened on a blocked home starts
    // WEB=0, and a restart wipes `applied` before the first pass — so send the desired state once
    // rather than assuming the host is already on. The host handler is idempotent.
    const was = d.applied.get(l.leaseId);
    if (was !== undefined && was === on) continue;
    try {
      await d.web(l.leaseId, on);
      d.applied.set(l.leaseId, on);
      d.log?.(`web ${word} for lease ${l.leaseId} (home ${l.homeId})`);
    } catch (e) {
      // The host says the lease is over (409 not_live): nothing to turn off, and nothing to try again.
      if ((e as { status?: unknown } | null)?.status === 409) {
        d.applied.set(l.leaseId, on);
        continue;
      }
      d.log?.(`web ${word} for lease ${l.leaseId} failed, will try again: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
