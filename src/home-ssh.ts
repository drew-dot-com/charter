/**
 * Using a rented home from the renter's own machine: a command run in it, a file copied in or out. It is what
 * charter_home_exec, charter_home_put and charter_home_get do, and `exec`, `put` and `get` of `charter` and
 * `charter-mcp`. Everything goes through this machine's own `ssh`; the design and what each option is for are in
 * docs/superpowers/specs/2026-12-23-home-tools-design.md. src/home-ssh.ts and mcp/src/home-ssh.ts are the same
 * file, since charter-mcp is its own package; a test keeps them equal.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** What one stream of a command's output may hold here: past it the start and the end are kept. */
export const MAX_STREAM_BYTES = 20_000;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_COMMAND_BYTES = 16 * 1024;
export const DEFAULT_TIMEOUT_S = 40;
export const MAX_TIMEOUT_S = 240;
/** A file copy has no limit of its own to choose, only this one. */
const COPY_TIMEOUT_S = 240;
const CONNECT_TIMEOUT_S = 15;
/** What a call may take past its command's own limit: the connection, and the stop of a command that will not stop. */
const GRACE_MS = 25_000;

/** This machine's side of it. */
export interface HomeSsh {
  /** Charter's folder on this machine (~/.charter): the key it made and the host keys it remembers. */
  dir: string;
  /** The user's home folder on this machine. */
  userHome: string;
  /** The private key file to log in with, and no other. Without it: the key Charter made, then the user's own. */
  identity?: string;
  /** More files that never leave this machine, such as a wallet key. */
  secrets?: string[];
  /** Runs `ssh`. A seam for tests. */
  spawn?: (args: string[]) => ChildProcessWithoutNullStreams;
  graceMs?: number;
  /** An agent, not a person, names the files here: see `localPath`. */
  confined?: boolean;
}

/** Where a home is reached, as the door's read of the lease gave it. */
export interface HomeAt {
  leaseId: string;
  host: string;
  port: number;
}

export interface UseOpts {
  user?: 'tenant' | 'root';
  /** The fingerprint of a new host key to accept, on a lease this machine has not used before. */
  acceptHostKey?: string;
}

export interface HostKey {
  fingerprint: string;
  /** first-contact: nothing to compare it with, so taken on trust. accepted: named in acceptHostKey. */
  status: 'known' | 'first-contact' | 'accepted';
  note?: string;
}

const FIRST = 'First connection to this home from this machine: its host key was taken on trust and is remembered from now on. If you expected files from an earlier home, this is not that disk: a home opened on another host is a new, empty one.';

// ---- The SSH key

/** The key Charter makes for a renter that has none. */
export const homeKeyFile = (dir: string): string => join(dir, 'home_ed25519');

/** The renter's key made by Charter, as its public line. Made first when there is none and `make` is set; never replaced. */
export function makeHomeKey(dir: string, make: boolean): { file: string; publicKey: string; made: boolean } {
  const file = homeKeyFile(dir);
  let made = false;
  if (!existsSync(file)) {
    if (!make) throw new Error(`there is no SSH key at ${file} and this server may not make one`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = mkdtempSync(join(dir, 'new-key-'));
    try {
      const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'charter-home', '-f', join(tmp, 'k')], { stdio: 'ignore' });
      if (r.status !== 0) throw new Error('ssh-keygen could not make a key: install OpenSSH on this machine, or give your own SSH public keys');
      try {
        // A link never replaces, so of two servers starting at once both end up with the first one's key.
        linkSync(join(tmp, 'k'), file);
        made = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  // From the private key itself, so the two cannot disagree. -P '' asks nobody for a passphrase.
  const r = spawnSync('ssh-keygen', ['-y', '-P', '', '-f', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const line = /^(ssh-[a-z0-9-]+ [A-Za-z0-9+/=]+)/.exec(r.stdout ?? '')?.[1];
  if (r.status !== 0 || !line) throw new Error(`${file} could not be read as an SSH key. Move it away to have a new one made, or give your own SSH public keys`);
  return { file, publicKey: `${line} charter-home`, made };
}

// ---- The host keys remembered

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const fingerprintOf = (b64: string): string => `SHA256:${createHash('sha256').update(Buffer.from(b64, 'base64')).digest('base64').replace(/=+$/, '')}`;

/**
 * One line a memory: `<name> <key>`, only ever added to. A name is a lease or an address. A lease's first line stands,
 * since its key never changes; an address's last one does, since the next home there may be another.
 */
const bookFile = (dir: string): string => join(dir, 'known_homes');
const leaseName = (at: HomeAt): string => `lease-${at.leaseId}`;
const addressName = (at: HomeAt): string => `[${at.host.toLowerCase()}]:${at.port}`;

function remembered(dir: string, at: HomeAt): { lease?: string; address?: string } {
  let text: string;
  try {
    text = readFileSync(bookFile(dir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  const got: { lease?: string; address?: string } = {};
  for (const line of text.split('\n')) {
    const [name, type, key] = line.split(' ');
    if (type !== 'ssh-ed25519' || !key) continue;
    if (name === leaseName(at)) got.lease ??= key;
    else if (name === addressName(at)) got.address = key;
  }
  return got;
}

function remember(dir: string, at: HomeAt, key: string, had: { lease?: string; address?: string }): void {
  const lines = [...(had.lease === undefined ? [leaseName(at)] : []), ...(had.address !== key ? [addressName(at)] : [])].map((n) => `${n} ssh-ed25519 ${key}\n`);
  if (lines.length === 0) return;
  // The first line break ends a last line that a person's editor left open.
  appendFileSync(bookFile(dir), `\n${lines.join('')}`, { mode: 0o600 });
}

/** Fails before anything is run when the host key could not be remembered after it. */
function canRemember(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    closeSync(openSync(bookFile(dir), 'a', 0o600));
  } catch (e) {
    throw new Error(`the home's host key cannot be remembered: ${bookFile(dir)} cannot be written (${(e as NodeJS.ErrnoException).code ?? 'error'}). Nothing was sent.`);
  }
}

// ---- One ssh session

/** One word for a POSIX shell, whatever is in it. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Runs `$3` with the arguments after it, in a process group of its own, and stops the group after `$2` seconds. What
 * became of it goes to stderr as `$1:<what>;`, `$1` being a random word: ssh's own exit code cannot tell a command's
 * 255 from a lost connection. Two marks on stdout say where the command's output begins and ends. The wrapper's own stderr is closed to the command's, so bash's notices never mix in.
 */
const WRAPPER = `exec 3>&2 2>/dev/null
word=$1 limit=$2 script=$3
shift 3
printf '%s:start;' "$word" >&3
printf '%s:out;' "$word"
SECONDS=0
set -m
bash -c -- "$script" charter "$@" 2>&3 3>&- &
p=$!
( sleep "$limit"; printf '%s:timeout;' "$word" >&3; kill -TERM -- "-$p"; sleep 3; kill -KILL -- "-$p" ) </dev/null >/dev/null &
w=$!
disown "$w"
wait "$p"
code=$?
if [ "$SECONDS" -ge "$limit" ]; then sleep 1; kill -KILL -- "-$p"; fi
kill -KILL -- "-$w"
printf '%s:end;' "$word"
printf '%s:exit:%s;' "$word" "$code" >&3`;

/** Keeps a stream's start and end, and counts the rest. */
class Ends {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail = Buffer.alloc(0);
  total = 0;
  constructor(private readonly half: number) {}
  add(b: Buffer): void {
    this.total += b.length;
    const room = this.half - this.headBytes;
    if (room > 0) {
      const first = b.subarray(0, room);
      this.head.push(Buffer.from(first));
      this.headBytes += first.length;
      b = b.subarray(first.length);
    }
    if (b.length > 0) this.tail = Buffer.from(Buffer.concat([this.tail, b]).subarray(-this.half));
  }
  /** What was kept, start then end. */
  bytes(): Buffer {
    return Buffer.concat([...this.head, this.tail]);
  }
}

/** Bytes kept of `total`: as text, with a line where the middle was left out. */
function textOf(kept: Buffer, total: number): { text: string; cut: boolean } {
  if (total <= kept.length) return { text: kept.toString('utf8'), cut: false };
  const half = MAX_STREAM_BYTES / 2;
  return { text: `${kept.subarray(0, half).toString('utf8')}\n[cut: ${total - kept.length} bytes left out here]\n${kept.subarray(half).toString('utf8')}`, cut: true };
}

interface Ran {
  started: boolean;
  timedOut: boolean;
  code?: number;
  out: Ends;
  err: Ends;
  /** What ssh itself said before the home answered. */
  said: string;
  /** ssh could not be run at all. */
  missing: boolean;
  /** More came than this call takes, and it was stopped. */
  tooMuch: boolean;
  /** What went wrong here when the home let us in. */
  trouble?: Error;
}

/** Finds marks (`<word>:<what>;`) in a stream that comes in pieces, and hands on what is between them. */
class Marks {
  private held: Buffer = Buffer.alloc(0);
  private readonly start: Buffer;
  constructor(word: string, private readonly text: (b: Buffer) => void, private readonly mark: (what: string) => void) {
    this.start = Buffer.from(`${word}:`);
  }
  add(b: Buffer, last = false): void {
    let rest = this.held.length > 0 ? Buffer.concat([this.held, b]) : b;
    let from = 0;
    for (;;) {
      const at = rest.indexOf(this.start, from);
      if (at < 0) break;
      // The longest mark is "timeout;".
      const what = /^[a-z0-9:]{1,8};/.exec(rest.subarray(at + this.start.length, at + this.start.length + 9).toString('latin1'))?.[0];
      if (what === undefined) {
        if (!last && rest.length < at + this.start.length + 9) break;
        from = at + 1;
        continue;
      }
      if (at > 0) this.text(rest.subarray(0, at));
      this.mark(what.slice(0, -1));
      rest = rest.subarray(at + this.start.length + what.length);
      from = 0;
    }
    const keep = last ? 0 : Math.min(rest.length, this.start.length + 9);
    if (rest.length > keep) this.text(rest.subarray(0, rest.length - keep));
    this.held = Buffer.from(rest.subarray(rest.length - keep));
  }
}

/** Runs ssh once and reads the marks the wrapper leaves. `most`: stop once more stdout than this has come. */
function session(d: HomeSsh, args: string[], word: string, limitS: number, stdin: Buffer, half: number, most: number, onStart: () => void): Promise<Ran> {
  return new Promise((done) => {
    const r: Ran = { started: false, timedOut: false, out: new Ends(half), err: new Ends(MAX_STREAM_BYTES / 2), said: '', missing: false, tooMuch: false };
    const p = (d.spawn ?? ((a) => spawn('ssh', a, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })))(args);
    let over = false;
    const finish = (): void => {
      if (over) return;
      err.add(Buffer.alloc(0), true);
      out.add(Buffer.alloc(0), true);
      over = true;
      clearTimeout(deadline);
      done(r);
    };
    const stop = (): void => {
      if (over) return;
      p.kill('SIGKILL');
      finish();
    };
    const deadline = setTimeout(stop, limitS * 1000 + (d.graceMs ?? GRACE_MS));
    // What the login's own start-up files print comes before the first mark on stdout and is not the command's.
    let printing = false;
    let printed = false;
    const ended = (): void => {
      // Both streams were read to where the command ended. A program it left running may go on printing.
      if (r.code !== undefined && printed) setImmediate(stop);
    };
    const err = new Marks(
      word,
      (b) => {
        if (r.code !== undefined) return;
        if (r.started) r.err.add(b);
        else r.said = (r.said + b.toString('utf8')).slice(-4000);
      },
      (what) => {
        // The home knows the word too, so each mark counts once.
        if (what === 'start' && !r.started) {
          r.started = true;
          try {
            onStart();
          } catch (e) {
            r.trouble = e as Error;
            setImmediate(stop);
          }
        } else if (what === 'timeout' && r.code === undefined) r.timedOut = true;
        else if (/^exit:\d{1,3}$/.test(what)) {
          r.code ??= Number(what.slice(5));
          ended();
        }
      },
    );
    const out = new Marks(
      word,
      (b) => {
        if (!printing || printed || r.tooMuch) return;
        r.out.add(b);
        if (r.out.total > most) {
          r.tooMuch = true;
          setImmediate(stop);
        }
      },
      (what) => {
        if (what === 'out') printing = true;
        else if (what === 'end') {
          printed = true;
          ended();
        }
      },
    );
    p.stdout.on('data', (b: Buffer) => over || out.add(b));
    p.stderr.on('data', (b: Buffer) => over || err.add(b));
    p.on('error', () => {
      r.missing = true;
      finish();
    });
    p.on('close', finish);
    // ssh that ends early closes the pipe: how it ended says why.
    p.stdin.on('error', () => undefined);
    p.stdin.end(stdin);
  });
}

/** A path as an ssh option's value: ssh expands % and splits at spaces. */
const optionPath = (p: string): string => `"${p.replace(/%/g, '%%')}"`;

/**
 * The keys to log in with: the one named, or Charter's own and then the files the user's ssh would try. All in one
 * connection, since an sshd shuts out an address after a few failed logins. An SSH agent's other keys are offered only
 * when Charter made none: an agent goes first, and one full of keys would use up the tries.
 *
 * For root the user's own keys must be named. A host could lead the address to a server of the user's that takes them,
 * and what was meant for the home would run there; no other machine has a user tenant or knows Charter's key.
 */
function login(d: HomeSsh, user: 'tenant' | 'root'): string[] {
  // -i expands % too, but takes the whole word.
  const files = (f: string[]): string[] => f.flatMap((x) => ['-i', x.replace(/%/g, '%%')]);
  const only = ['-o', 'IdentitiesOnly=yes'];
  if (d.identity !== undefined) {
    if (!statSync(d.identity, { throwIfNoEntry: false })?.isFile()) throw new Error(`there is no SSH key file at ${d.identity}; nothing was sent`);
    return [...only, ...files([resolve(d.identity)])];
  }
  const charters = existsSync(homeKeyFile(d.dir));
  if (user === 'root') {
    if (!charters) throw new Error('to log in as root, name the SSH key the home was rented with: CHARTER_SSH_KEY_FILE for the MCP server, --identity in a shell. Nothing was sent.');
    return [...only, ...files([homeKeyFile(d.dir)])];
  }
  const own = ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => join(d.userHome, '.ssh', n)).filter((f) => existsSync(f));
  return charters ? [...only, ...files([homeKeyFile(d.dir), ...own])] : files(own);
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();

function changedKey(d: HomeSsh, at: HomeAt, sameLease: boolean, was: string, now: string | undefined): Error {
  const seen = `it was ${fingerprintOf(was)} and is now ${now ?? 'another one'}`;
  const start = `WARNING: the host key of this home has changed (${seen}). Nothing was sent and nothing was run.`;
  if (sameLease) {
    return new Error(`${start} A home keeps its key for as long as its lease runs, so this is not the machine you used before under this lease, or its disk was replaced. Do not send it anything. Tell your operator: only a person can clear this, by taking the lines for lease-${at.leaseId} and ${addressName(at)} out of ${bookFile(d.dir)} after checking with the host.`);
  }
  return new Error(`${start} This is a new lease at an address used before, so there can be an innocent reason: the old home's disk was deleted after its hold, or the port now belongs to another home. Then this is a new, empty home. It can also be someone between you and the host. ${now ? `To go on, repeat the call with acceptHostKey (--accept-host-key in a shell) set to exactly ${now}` : 'Read the lease again before going on'}.`);
}

interface Use {
  script: string;
  args?: string[];
  limitS: number;
  stdin?: Buffer;
  /** How much of stdout to keep at each end. */
  half?: number;
  /** Stop once more stdout than this has come. */
  most?: number;
}

type Answered = Ran & { code: number | undefined; hostKey: HostKey };

/** Logs in to the home and runs one script. It throws unless the script was started and was seen to end or time out. */
async function use(d: HomeSsh, at: HomeAt, o: UseOpts, u: Use): Promise<Answered> {
  const user = o.user ?? 'tenant';
  if (user !== 'tenant' && user !== 'root') throw new Error('the user is tenant or root; nothing was sent');
  if (!HOST.test(at.host) || !Number.isInteger(at.port) || at.port < 1 || at.port > 65535) throw new Error('the lease shows an address that is not a valid ssh address; nothing was sent');
  if (!/^[0-9a-f]{32}$/.test(at.leaseId)) throw new Error('a leaseId is 32 lowercase hex characters; nothing was sent');
  if (o.acceptHostKey !== undefined && !FINGERPRINT.test(o.acceptHostKey)) throw new Error('acceptHostKey is a fingerprint as the warning gave it: SHA256: and 43 characters; nothing was sent');
  const keys = login(d, user);
  canRemember(d.dir);
  const had = remembered(d.dir, at);
  const tmp = mkdtempSync(join(tmpdir(), 'charter-ssh-'));
  try {
    const book = join(tmp, 'known_hosts');
    const shown = (): string | undefined => {
      try {
        return /^home ssh-ed25519 (\S+)/m.exec(readFileSync(book, 'utf8'))?.[1];
      } catch {
        return undefined;
      }
    };
    const args = (known: boolean, how: string[]): string[] => [
      '-F', 'none', '-T', '-p', String(at.port),
      // ed25519 only: it is the one kind a home has, and a key of another kind would pass as new.
      ...['BatchMode=yes', `ConnectTimeout=${CONNECT_TIMEOUT_S}`, 'ServerAliveInterval=15', 'ServerAliveCountMax=2', 'LogLevel=ERROR', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes', 'HostKeyAlias=home', 'HostKeyAlgorithms=ssh-ed25519', 'UpdateHostKeys=no', 'GlobalKnownHostsFile=none', `UserKnownHostsFile=${optionPath(book)}`, `StrictHostKeyChecking=${known ? 'yes' : 'accept-new'}`].flatMap((x) => ['-o', x]),
      ...how,
      '--', `${user}@${at.host}`,
    ];
    let expected = had.lease ?? had.address;
    let status: HostKey['status'] = expected === undefined ? 'first-contact' : 'known';
    if (o.acceptHostKey !== undefined && had.lease === undefined && (expected === undefined || fingerprintOf(expected) !== o.acceptHostKey)) {
      // The key is looked at first, with no login offered, so nothing reaches a home that shows another one.
      const looked = await session(d, [...args(false, ['-o', 'PreferredAuthentications=none']), 'true'], 'none', 1, Buffer.alloc(0), 0, 0, () => undefined);
      const key = shown();
      if (key === undefined) throw unreachable(at, looked);
      if (fingerprintOf(key) !== o.acceptHostKey) throw new Error(`WARNING: the home now shows the host key ${fingerprintOf(key)}, which is not the one in acceptHostKey. Nothing was sent and nothing was run. Do not go on without your operator.`);
      expected = key;
      status = 'accepted';
    }
    if (expected !== undefined) writeFileSync(book, `home ssh-ed25519 ${expected}\n`, { mode: 0o600 });
    const word = randomBytes(12).toString('hex');
    const remote = `exec bash -c ${[WRAPPER, 'charter', word, String(u.limitS), u.script, ...(u.args ?? [])].map(q).join(' ')}`;
    // Remembered once the home has let us in: an address that answered for something else must not be held against it.
    const r = await session(d, [...args(expected !== undefined, keys), remote], word, u.limitS, u.stdin ?? Buffer.alloc(0), u.half ?? MAX_STREAM_BYTES / 2, u.most ?? Infinity, () => {
      const key = expected ?? shown();
      if (key !== undefined) remember(d.dir, at, key, had);
    });
    if (!r.started) {
      if (expected !== undefined && /IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(r.said)) {
        throw changedKey(d, at, had.lease !== undefined, expected, /SHA256:[A-Za-z0-9+/]{43}/.exec(r.said)?.[0]);
      }
      throw unreachable(at, r, user);
    }
    if (r.trouble) throw new Error(`the call was stopped, because the home's host key could not be remembered in ${bookFile(d.dir)} (${(r.trouble as NodeJS.ErrnoException).code ?? 'error'}). It may have run in part. Check in the home before doing it again.`);
    if (r.tooMuch) throw new Error('the home sent more than was asked for, so the call was stopped and what came was thrown away');
    if (r.code === undefined && !r.timedOut) throw new Error('the connection to the home was lost before the end was seen, so it may have run in part or in full. Check in the home before doing it again.');
    const key = expected ?? shown();
    return { ...r, code: r.timedOut ? undefined : r.code, hostKey: { fingerprint: key === undefined ? 'unknown' : fingerprintOf(key), status, ...(status === 'first-contact' ? { note: FIRST } : {}) } };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The home was not used: ssh is missing, or the login was refused, or nothing answered. */
export class NoAnswer extends Error {}

function unreachable(at: HomeAt, r: Ran, user = 'tenant'): Error {
  if (r.missing) return new Error('there is no ssh program on this machine: install the OpenSSH client. Nothing was sent.');
  const said = clean(r.said).slice(-300);
  if (/Permission denied|Too many authentication failures/.test(said)) {
    return new NoAnswer(`the home refused the SSH key${user === 'root' ? ', or its host has no root login (home.root in the offer): try as tenant' : ''}. It lets in only the keys it was rented with. If that key is in another file, name the file: CHARTER_SSH_KEY_FILE for the MCP server, --identity in a shell. (ssh said: ${said})`);
  }
  return new NoAnswer(`the home did not answer at ${at.host} port ${at.port}${said ? ` (ssh said: ${said})` : ''}. One that just opened or woke needs up to a minute: wait, read the lease, and try again. Nothing was seen to run.`);
}

// ---- The three things to do

export interface CommandResult {
  /** Null when the time ran out. */
  exitCode: number | null;
  timedOut?: true;
  stdout: string;
  stdoutCut?: true;
  stderr: string;
  stderrCut?: true;
  hostKey: HostKey;
}

const streams = (out: Buffer, outTotal: number, err: Buffer, errTotal: number) => {
  const o = textOf(out, outTotal);
  const e = textOf(err, errTotal);
  return { stdout: o.text, ...(o.cut ? { stdoutCut: true as const } : {}), stderr: e.text, ...(e.cut ? { stderrCut: true as const } : {}) };
};

function commandOf(command: string): string {
  if (typeof command !== 'string' || command.trim() === '') throw new Error('the command is empty; nothing was sent');
  if (command.includes('\0')) throw new Error('the command holds a NUL character; nothing was sent');
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) throw new Error(`the command is over ${MAX_COMMAND_BYTES / 1024} KiB: put a script in the home first and run that; nothing was sent`);
  return command;
}

/** Runs a command in the home's shell, from the login's home folder, and waits for it. */
export async function runCommand(d: HomeSsh, at: HomeAt, command: string, o: UseOpts & { timeoutSeconds?: number } = {}): Promise<CommandResult> {
  const limitS = o.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(limitS) || limitS < 1 || limitS > MAX_TIMEOUT_S) throw new Error(`the time limit is 1 to ${MAX_TIMEOUT_S} seconds; nothing was sent. For longer work start it in the background`);
  const r = await use(d, at, o, { script: commandOf(command), limitS });
  return { exitCode: r.code ?? null, ...(r.timedOut ? { timedOut: true as const } : {}), ...streams(r.out.bytes(), r.out.total, r.err.bytes(), r.err.total), hostKey: r.hostKey };
}

/** What a constant script of ours said went wrong. */
function refused(r: Answered, what: string): Error {
  if (r.timedOut) return new Error(`${what}: it took over ${COPY_TIMEOUT_S} seconds and was stopped`);
  return new Error(`${what}: ${clean(r.err.bytes().toString('utf8')).slice(0, 500) || `it ended with ${r.code}`}`);
}

const JOB = /^[0-9a-f]{16}$/;
/** When process $1 started, or nothing when it is over. A process id may be given out again after a restart, so this is kept with it. */
const BEGAN = `began() {
  if [ -r "/proc/$1/stat" ]; then sed 's/.*) //' "/proc/$1/stat" | awk '$1 != "Z" { print $20 }'
  else LC_ALL=C ps -o lstart= -p "$1" | sed 's/^ *//;s/ *$//'; fi
}
`;
const START = `${BEGAN}old=$(umask)
umask 077
d=$HOME/.charter/jobs/$1
mkdir -p "$d" || exit 1
set -m
( umask "$old"; bash -c -- "$2" charter; echo $? > "$d/exit.new"; mv "$d/exit.new" "$d/exit" ) </dev/null > "$d/out" 2> "$d/err" &
p=$!
echo "$p $(began "$p")" > "$d/pid"
disown "$p"
echo "$p"`;

/** Starts a command that goes on after the call. Its output is kept in ~/.charter/jobs/<job> in the home. */
export async function startJob(d: HomeSsh, at: HomeAt, command: string, o: UseOpts = {}): Promise<{ job: string; pid: number; hostKey: HostKey }> {
  const job = randomBytes(8).toString('hex');
  const r = await use(d, at, o, { script: START, args: [job, commandOf(command)], limitS: 30 });
  const pid = Number(r.out.bytes().toString('utf8').trim());
  if (r.code !== 0 || !Number.isSafeInteger(pid) || pid < 1) throw refused(r, 'the job was not started');
  return { job, pid, hostKey: r.hostKey };
}

/** First a line of `state exit outBytes errBytes`, then what is kept of the two, each at most $2 bytes. */
const CHECK = `${BEGAN}d=$HOME/.charter/jobs/$1 half=$(( $2 / 2 ))
if ! [ -f "$d/pid" ]; then echo "there is no such job in this home for this user" >&2; exit 1; fi
read -r p when < "$d/pid"
state=stopped
if ! [ -f "$d/exit" ] && [ -n "$when" ] && [ "$(began "$p")" = "$when" ]; then state=running; fi
code=-
if [ -f "$d/exit" ]; then state=finished; code=$(cat "$d/exit"); fi
o=$(( $(wc -c < "$d/out") )) e=$(( $(wc -c < "$d/err") ))
echo "$state $code $o $e"
part() {
  if [ "$2" -eq 0 ]; then return; fi
  if [ "$2" -le $(( half * 2 )) ]; then head -c "$2" "$1"
  else head -c "$half" "$1"; tail -c "+$(( $2 - half + 1 ))" "$1" | head -c "$half"; fi
}
part "$d/out" "$o"
part "$d/err" "$e"`;

export interface JobResult extends Omit<CommandResult, 'timedOut'> {
  /** stopped: it ended without an exit code, because the home slept or restarted or something killed it. */
  state: 'running' | 'finished' | 'stopped';
}

export async function checkJob(d: HomeSsh, at: HomeAt, job: string, o: UseOpts = {}): Promise<JobResult> {
  if (!JOB.test(job)) throw new Error('a job id is 16 hex characters; nothing was sent');
  const r = await use(d, at, o, { script: CHECK, args: [job, String(MAX_STREAM_BYTES)], limitS: 30, half: MAX_STREAM_BYTES + 100, most: MAX_STREAM_BYTES * 2 + 200 });
  if (r.code !== 0) throw refused(r, 'the job was not read');
  const all = r.out.bytes();
  const nl = all.indexOf(10);
  const m = /^(running|finished|stopped) (\d{1,3}|-) (\d{1,15}) (\d{1,15})$/.exec(all.subarray(0, Math.max(nl, 0)).toString('latin1'));
  if (!m) throw new Error('the home gave no usable answer about the job; try again');
  const outTotal = Number(m[3]);
  const split = nl + 1 + Math.min(outTotal, MAX_STREAM_BYTES);
  return {
    state: m[1] as JobResult['state'],
    exitCode: m[2] === '-' ? null : Number(m[2]),
    ...streams(all.subarray(nl + 1, split), outTotal, all.subarray(split), Number(m[4])),
    hostKey: r.hostKey,
  };
}

/** A path in the home, as given: from the login's home folder unless it starts at /. */
function remotePath(p: string): string {
  if (typeof p !== 'string' || p === '') throw new Error('the path in the home is empty; nothing was sent');
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new Error('the path in the home holds a control character; nothing was sent');
  if (Buffer.byteLength(p) > 4096) throw new Error('the path in the home is too long; nothing was sent');
  return p;
}

/** Only `~/` at the front means anything; every other character of a path is itself. */
const WHERE = `case $1 in "~/"*) f=$HOME/\${1#"~/"};; /*) f=$1;; *) f=$HOME/$1;; esac
if [ -d "$f" ]; then echo "$f is a folder: name one file (pack a folder with tar first)" >&2; exit 1; fi
`;

/** The upload goes beside the file and takes its place whole, once every byte is there. */
const PUT = `${WHERE}dir=$(dirname "$f")
mkdir -p "$dir" || exit 1
t=$(mktemp "$dir/.charter-put.XXXXXX") || exit 1
trap 'rm -f "$t"' EXIT
cat > "$t" || exit 1
n=$(( $(wc -c < "$t") ))
if [ "$n" -ne "$2" ]; then echo "only $n of $2 bytes arrived; an old file there is unchanged" >&2; exit 1; fi
mode=644
if [ -f "$f" ]; then mode=$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f"); fi
chmod "$mode" "$t" || exit 1
case $3 in x) chmod +x "$t";; n) chmod a-x "$t";; esac
mv -f "$t" "$f" || exit 1
printf '%s' "$f"`;

const GET = `${WHERE}if ! [ -f "$f" ]; then echo "there is no file $f in the home" >&2; exit 1; fi
if ! [ -r "$f" ]; then echo "$f may not be read by this user" >&2; exit 1; fi
n=$(( $(wc -c < "$f") ))
if [ "$n" -gt "$2" ]; then echo "$f is $n bytes, over the 20 MiB one copy may hold: split or compress it in the home first" >&2; exit 1; fi
echo "$n"
if [ "$n" -gt 0 ]; then head -c "$n" "$f"; fi`;

/** The real path of a file here, with every link in it followed and the disk's own spelling. The last name need not exist. */
function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return join(realpathSync.native(dirname(p)), basename(p));
  }
}

/**
 * Whether an agent may name this file: in the user's home folder, the folder this program runs in or a temporary one,
 * with nothing hidden on the way and not in the Mac's Library. That leaves out what holds logins (.aws, .env), and what
 * runs by itself once written (.zshenv, .git/hooks, LaunchAgents).
 */
function agentMay(d: HomeSsh, real: string): boolean {
  const folder = (p: string): string | undefined => {
    try {
      return realpathSync.native(p);
    } catch {
      return undefined;
    }
  };
  const home = folder(d.userHome);
  const library = home === undefined ? undefined : join(home, 'library').toLowerCase();
  const inside = (base: string, p: string): boolean => p.startsWith(base.endsWith(sep) ? base : base + sep);
  if (library !== undefined && inside(library, real.toLowerCase())) return false;
  return [home, folder(process.cwd()), folder(tmpdir()), folder('/tmp')].some(
    (base) => base !== undefined && dirname(base) !== base && inside(base, real) && !real.slice(base.length).split(sep).some((name) => name.startsWith('.')),
  );
}

/** A file of this machine as named, or an error when it is one of the user's keys. */
function localPath(d: HomeSsh, given: string): string {
  if (typeof given !== 'string' || given === '' || given.includes('\0')) throw new Error('localPath is empty; nothing was sent');
  const asked = given === '~' || given.startsWith('~/') ? join(d.userHome, given.slice(1)) : resolve(given);
  let real: string;
  try {
    real = realPath(asked);
  } catch {
    throw new Error(`there is no file or folder at ${asked}; nothing was sent`);
  }
  const maybe = (p: string): string => {
    try {
      return realPath(p);
    } catch {
      return p;
    }
  };
  // Lower case, since most Macs and Windows disks take .SSH for .ssh even where nothing is there yet.
  const low = real.toLowerCase();
  const folders = [d.dir, join(d.userHome, '.ssh')].map((p) => maybe(p).toLowerCase());
  const files = [...(d.identity !== undefined ? [d.identity] : []), ...(d.secrets ?? [])].map((p) => maybe(resolve(p)).toLowerCase());
  if (folders.some((f) => low === f || low.startsWith(f + sep)) || files.includes(low)) {
    throw new Error(`${asked} is where this machine's keys are kept: these tools never read or write there. Nothing was sent`);
  }
  if (d.confined && !agentMay(d, real)) {
    throw new Error(`${asked} is not a file these tools may use: it must be in the user's home folder, the folder this server runs in or a temporary folder, with no hidden file or folder (a name starting with a dot) on the way, and not in ~/Library. A person can copy it with \`charter-mcp put\` or \`get\` in a shell. Nothing was sent`);
  }
  return real;
}

function readLocal(file: string): { data: Buffer; executable: boolean } {
  const s = statSync(file, { throwIfNoEntry: false });
  if (!s) throw new Error(`there is no file at ${file}; nothing was sent`);
  // Before the open: opening a pipe would wait for ever.
  if (!s.isFile()) throw new Error(`${file} is not a regular file (pack a folder with tar first); nothing was sent`);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const now = fstatSync(fd);
    if (!now.isFile()) throw new Error(`${file} changed while it was read; nothing was sent`);
    if (now.size > MAX_FILE_BYTES) throw new Error(`${file} is over the 20 MiB one copy may hold; nothing was sent`);
    return { data: readFileSync(fd), executable: (now.mode & 0o100) !== 0 };
  } finally {
    closeSync(fd);
  }
}

export interface PutAsk {
  /** Where in the home. */
  path: string;
  /** The file here, or its text: one of the two. */
  localPath?: string;
  content?: string;
  executable?: boolean;
}

export interface PutResult {
  path: string;
  bytes: number;
  sha256: string;
  hostKey: HostKey;
}

/** Copies one file into the home, in place of one already there. */
export async function putFile(d: HomeSsh, at: HomeAt, a: PutAsk, o: UseOpts = {}): Promise<PutResult> {
  const path = remotePath(a.path);
  if ((a.localPath === undefined) === (a.content === undefined)) throw new Error('give localPath or content, one of the two; nothing was sent');
  const { data, executable } = a.localPath !== undefined ? readLocal(localPath(d, a.localPath)) : { data: Buffer.from(a.content!, 'utf8'), executable: false };
  if (data.length > MAX_FILE_BYTES) throw new Error('the content is over the 20 MiB one copy may hold; nothing was sent');
  // As the tool promises: an explicit executable wins; else a local file's own mode, runnable
  // or not; else (content) the mode of the file it replaces ('-' keeps it).
  const mode = a.executable !== undefined ? (a.executable ? 'x' : 'n') : a.localPath !== undefined ? (executable ? 'x' : 'n') : '-';
  const r = await use(d, at, o, { script: PUT, args: [path, String(data.length), mode], limitS: COPY_TIMEOUT_S, stdin: data });
  if (r.code !== 0) throw refused(r, 'the file was not copied');
  return { path: r.out.bytes().toString('utf8'), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), hostKey: r.hostKey };
}

export interface GetAsk {
  path: string;
  /** Where to save it here. Without it the text comes back. */
  localPath?: string;
  /** Replace a file already at localPath. */
  overwrite?: boolean;
}

export interface GetResult {
  bytes: number;
  sha256: string;
  savedTo?: string;
  text?: string;
  cut?: true;
  hostKey: HostKey;
}

/** Copies one file out of the home: to a file here, or as text. */
export async function getFile(d: HomeSsh, at: HomeAt, a: GetAsk, o: UseOpts = {}): Promise<GetResult> {
  const path = remotePath(a.path);
  const to = a.localPath === undefined ? undefined : localPath(d, a.localPath);
  if (to !== undefined) {
    const there = statSync(to, { throwIfNoEntry: false });
    if (there?.isDirectory()) throw new Error(`${to} is a folder: name the file to save; nothing was copied`);
    if (there && a.overwrite !== true) throw new Error(`${to} exists already. Name another file, or say overwrite to replace it; nothing was copied`);
  }
  const r = await use(d, at, o, { script: GET, args: [path, String(MAX_FILE_BYTES)], limitS: COPY_TIMEOUT_S, half: MAX_FILE_BYTES + 100, most: MAX_FILE_BYTES + 100 });
  if (r.code !== 0) throw refused(r, 'the file was not copied');
  const all = r.out.bytes();
  const nl = all.indexOf(10);
  const data = all.subarray(nl + 1);
  if (nl < 1 || r.out.total !== all.length || all.subarray(0, nl).toString('latin1') !== String(data.length)) throw new Error('the file did not arrive whole (it may be changing); nothing was saved. Try again');
  const facts = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), hostKey: r.hostKey };
  if (to === undefined) {
    try {
      if (data.includes(0)) throw new Error('binary');
      new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw new Error(`the file (${data.length} bytes) is not text: give localPath to save it as a file`);
    }
    const ends = new Ends(MAX_STREAM_BYTES / 2);
    ends.add(data);
    const t = textOf(ends.bytes(), ends.total);
    return { ...facts, text: t.text, ...(t.cut ? { cut: true as const } : {}) };
  }
  const tmp = `${to}.${randomBytes(6).toString('hex')}.part`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    if (a.overwrite === true) renameSync(tmp, to);
    // A link never replaces a file made since the check.
    else linkSync(tmp, to);
  } catch (e) {
    throw new Error((e as NodeJS.ErrnoException).code === 'EEXIST' ? `${to} exists already; nothing was saved` : `the file could not be saved to ${to} (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { ...facts, savedTo: to };
}

// ---- A home that cannot be used right now

/** What a lease says of its home, as each command line reads it. */
export interface HomeState {
  state: string;
  asleep?: { wakeAt: string | null };
  /** The kind of address the lease shows, when it is one of the shapes a host publishes. */
  ssh?: 'plain' | 'onion';
}

/** How the caller says "wake it", "read the lease", "rent a home" and "pay more time". */
export interface Words {
  wake: string;
  lease: string;
  rent: string;
  extend: string;
}

/** Why the home cannot be used now and what to do about it, or undefined when it can. */
export function homeProblem(l: HomeState, w: Words): string | undefined {
  if (l.state === 'closed') return `the lease is closed, so the home is off. Its disk is kept for a while (7 days once the home has paid 24 hours in all, 1 day before that): ${w.rent} with the same SSH keys opens it again, as a new lease. Nothing was sent.`;
  if (l.state === 'done') return 'the lease is over: it was a job, not a home. Nothing was sent.';
  if (l.state !== 'running') return `the lease is ${clean(l.state).slice(0, 40)}, not running: its first hour must be paid first (${w.extend}). Nothing was sent.`;
  if (l.asleep) return `the home is asleep ${l.asleep.wakeAt ? `until ${l.asleep.wakeAt}` : 'until it is woken'}. To use it now, wake it with ${w.wake} (free; this ends its sleep schedule), then read ${w.lease} until it no longer says asleep. Nothing was sent.`;
  if (l.ssh === undefined) return `the lease shows no usable ssh address yet. A home that just opened needs about a minute: read ${w.lease} and try again. A job lease never has one. Nothing was sent.`;
  if (l.ssh === 'onion') return 'this home is reached only at an onion address on the Anyone network, which these tools cannot use: it needs an SSH client and an Anyone client. Nothing was sent.';
  return undefined;
}
