// charter-x402 backup and restore: a home's files, encrypted in the home by restic, kept in S3-compatible storage the
// renter chose. Charter holds neither the files, the storage keys nor the password. x402-rent.mjs hands both commands
// here. It lives in /opt/x402 beside restic: /opt comes from the image, so a home gets it when its box is next made.
//
//   charter-x402 backup [--every <30m|6h|1d>] [--keep <n>] [--take-over]
//   charter-x402 restore [--list] [--from <id>] [--overwrite]
//
// Exit codes: 0 done; 1 failed; 2 wrong use; 3 a partial backup, or a restore that kept files that differ.
// Design: docs/superpowers/specs/2026-12-23-home-backup-design.md
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, lchownSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync,
  renameSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const TENANT_HOME = '/home/tenant';
const TENANT_ID = 10001;
const RESTIC = '/opt/x402/restic';
const MIN_PASSWORD = 12;
const STAGING = '.charter-restore-';
const HOUR = 3_600_000;
const RETRY_MS = 10 * 60_000;
/** How often one backup goes over the home again because files went while it ran. */
const PASSES = 4;
const SHOWN = 50;
const NAMES = ['CHARTER_BACKUP_URL', 'CHARTER_BACKUP_KEY_ID', 'CHARTER_BACKUP_KEY_SECRET', 'CHARTER_BACKUP_PASSWORD'];
const REGION = 'CHARTER_BACKUP_REGION';

/** The settings file's text as restic's environment. An error names a line by its number or a value by its name, never what it holds. */
export function parseSettings(text) {
  const v = {};
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Z_]+)=(.*)$/.exec(line);
    if (!m || !(NAMES.includes(m[1]) || m[1] === REGION)) {
      throw new Error(`backup.env line ${i + 1} is not one of the settings (${NAMES.join(', ')}, ${REGION}), written NAME=value`);
    }
    const quoted = /^(["'])(.*)\1$/.exec(m[2].trim());
    v[m[1]] = quoted ? quoted[2] : m[2].trim();
  });
  for (const name of NAMES) if (!v[name]) throw new Error(`backup.env has no ${name}`);
  if (v.CHARTER_BACKUP_PASSWORD.length < MIN_PASSWORD) throw new Error(`CHARTER_BACKUP_PASSWORD must be at least ${MIN_PASSWORD} characters: it is all that keeps the storage's owner out`);
  let u;
  try {
    u = new URL(v.CHARTER_BACKUP_URL);
  } catch {
    throw new Error('CHARTER_BACKUP_URL is not an address: write https://<endpoint>/<bucket>/<folder>');
  }
  if (u.username || u.password || u.search || u.hash) throw new Error('CHARTER_BACKUP_URL takes no keys, query or fragment: write https://<endpoint>/<bucket>/<folder>');
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('CHARTER_BACKUP_URL must start with https://');
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) throw new Error('CHARTER_BACKUP_URL names no bucket: write https://<endpoint>/<bucket>/<folder>');
  const url = u.origin + path;
  return {
    url,
    secrets: [v.CHARTER_BACKUP_PASSWORD, v.CHARTER_BACKUP_KEY_SECRET, v.CHARTER_BACKUP_KEY_ID],
    env: {
      RESTIC_REPOSITORY: `s3:${url}`,
      RESTIC_PASSWORD: v.CHARTER_BACKUP_PASSWORD,
      AWS_ACCESS_KEY_ID: v.CHARTER_BACKUP_KEY_ID,
      AWS_SECRET_ACCESS_KEY: v.CHARTER_BACKUP_KEY_SECRET,
      ...(v[REGION] ? { AWS_DEFAULT_REGION: v[REGION] } : {}),
    },
  };
}

export function loadSettings(file) {
  let mode;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new Error(`no settings at ${file}. Write these four lines there, then chmod 600 it, and keep a copy of the password outside the home:\n${NAMES[0]}=https://<endpoint>/<bucket>/<folder>\n${NAMES.slice(1).map((n) => `${n}=...`).join('\n')}`);
  }
  if (mode & 0o077) throw new Error(`${file} can be read by others: chmod 600 ${file}`);
  return parseSettings(readFileSync(file, 'utf8'));
}

export function hideSecrets(text, secrets) {
  let out = String(text);
  for (const s of secrets) for (const form of [s, encodeURIComponent(s)]) out = out.replaceAll(form, '[hidden]');
  return out;
}

/** What restic runs with: the way out, its settings, and room it can live in. Nothing else of the box's environment. */
export function resticEnv(settings, { work }, env) {
  const passed = ['PATH', 'HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'RESTIC_CACERT'];
  return {
    ...Object.fromEntries(passed.filter((k) => env[k] !== undefined).map((k) => [k, env[k]])),
    ...settings.env,
    RESTIC_CACHE_DIR: join(work, 'cache'),
    // A home's /tmp is memory and counts against its 1 GiB.
    TMPDIR: join(work, 'tmp'),
    GOMEMLIMIT: '400MiB',
    GOMAXPROCS: '1',
  };
}

export function parseEvery(text) {
  const m = /^([1-9]\d{0,3})([mhd])$/.exec(text);
  const ms = m ? Number(m[1]) * { m: 60_000, h: HOUR, d: 24 * HOUR }[m[2]] : 0;
  if (ms < 15 * 60_000 || ms > 30 * 24 * HOUR) throw new Error('--every takes a time from 15m to 30d, such as 30m, 6h or 1d');
  return ms;
}

/** `folders`: what this user can save. `missing`: a folder of the renter's that only root can. */
export function homeFolders(uid, env) {
  if (!env.CHARTER_HOME_ROOT) return { folders: [TENANT_HOME] };
  return uid === 0 ? { folders: [TENANT_HOME, '/root'] } : { folders: [TENANT_HOME], missing: '/root' };
}

/**
 * Left out of every backup: the wallets (two homes must not spend from one, and an old address must not be paid), the settings with the password in them,
 * the SSH files home-user.sh writes for this home alone, caches, and ext4's own lost+found, which tenant cannot read.
 */
export function excludesFor(folders, env) {
  const own = ['.charter/x402.key', '.charter/payer.key', '.charter/payer.address', '.charter/backup.env', '.charter/backup', '.ssh/authorized_keys', '.ssh/environment', '.ssh/host', '.cache', '.npm/_cacache', 'lost+found'];
  const keys = [env.CHARTER_X402_KEY_FILE, env.CHARTER_KEY_FILE].map((f) => f?.trim()).filter((f) => f?.startsWith('/'));
  return [
    ...folders.flatMap((d) => [...own.map((f) => join(d, f)), join(d, `${STAGING}*`)]),
    ...keys.map((f) => f.replace(/[\\*?[\]]/g, '\\$&')),
  ];
}

// --- putting restored files in place

function sameFile(a, b, size) {
  const [fa, fb] = [openSync(a, 'r'), openSync(b, 'r')];
  try {
    const [ba, bb] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (let at = 0; at < size; ) {
      const na = readSync(fa, ba, 0, ba.length, at);
      const nb = readSync(fb, bb, 0, bb.length, at);
      if (na === 0 || na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false;
      at += na;
    }
    return true;
  } finally {
    closeSync(fa);
    closeSync(fb);
  }
}

function same(a, sa, b, sb) {
  if (sa.isSymbolicLink() && sb.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
  if (sa.isFile() && sb.isFile()) return sa.size === sb.size && sameFile(a, b, sa.size);
  return sa.isFIFO() && sb.isFIFO();
}

const lstatOr = (p) => lstatSync(p, { throwIfNoEntry: false });

/** Runs `fn` while the folder can be written to, and puts its mode back. */
function writable(dir, mode, fn) {
  const locked = (mode & 0o700) !== 0o700;
  if (locked) chmodSync(dir, (mode & 0o7777) | 0o700);
  try {
    fn();
  } finally {
    if (locked) chmodSync(dir, mode & 0o7777);
  }
}

/**
 * Moves the tree at `from` over the one at `to`, both on one disk, a rename at a time: no file is ever half there. What
 * exists and differs is kept, or replaced with `overwrite`; a folder never gives way to a file, and a link is never followed.
 */
export function mergeInto(from, to, { overwrite = false } = {}) {
  const r = { moved: 0, same: 0, kept: [], replaced: [] };
  const walk = (rel) => {
    for (const name of readdirSync(join(from, rel))) {
      const path = join(rel, name);
      const [src, dst] = [join(from, path), join(to, path)];
      const s = lstatSync(src);
      const d = lstatOr(dst);
      const move = () => {
        // Moving a folder rewrites its "..", which needs the right to write in it.
        if (!s.isDirectory()) return renameSync(src, dst);
        if ((s.mode & 0o700) !== 0o700) chmodSync(src, 0o700);
        renameSync(src, dst);
        if ((s.mode & 0o700) !== 0o700) chmodSync(dst, s.mode & 0o7777);
      };
      if (!d) {
        move();
        r.moved++;
      } else if (s.isDirectory() && d.isDirectory()) {
        if ((s.mode & 0o700) !== 0o700) chmodSync(src, 0o700);
        writable(dst, d.mode, () => walk(path));
      } else if (same(src, s, dst, d)) {
        r.same++;
      } else if (overwrite && !d.isDirectory()) {
        if (s.isDirectory()) unlinkSync(dst);
        move();
        r.replaced.push(path);
      } else {
        r.kept.push(path);
      }
    }
  };
  walk('');
  return r;
}

/** Removes a tree that may hold read-only folders. A link is removed itself, never followed. */
function removeTree(dir) {
  const open = (p) => {
    chmodSync(p, 0o700);
    for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) open(join(p, e.name));
  };
  if (lstatOr(dir)?.isDirectory()) open(dir);
  rmSync(dir, { recursive: true, force: true });
}

// --- restic

/**
 * One restic command. `messages` is what it printed: its JSON lines (an array is spread), any other line as
 * `{ message_type: 'text', message }`; `out` is its standard output as it came. `onChild` is handed the process, so a stop can be passed on.
 */
export function runRestic(args, { bin = RESTIC, env, onChild = () => {} }) {
  return new Promise((resolve) => {
    const messages = [];
    let out = '';
    const take = (line) => {
      if (!line.trim()) return;
      try {
        const j = JSON.parse(line);
        if (j !== null) messages.push(...(Array.isArray(j) ? j : [j]));
      } catch {
        messages.push({ message_type: 'text', message: line });
      }
    };
    const child = spawn(bin, [args[0], '--json', '--quiet', ...args.slice(1)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    onChild(child);
    child.stdout.on('data', (c) => (out += c));
    for (const s of [child.stdout, child.stderr]) createInterface({ input: s }).on('line', take);
    child.on('error', (e) => {
      onChild(undefined);
      resolve({ code: 1, messages: [{ message_type: 'text', message: `restic did not start: ${e.message}` }], out });
    });
    child.on('close', (code) => {
      onChild(undefined);
      resolve({ code: code ?? 1, messages, out });
    });
  });
}

/**
 * Whether every lock on the storage was made by a box this disk has run in. This run holds the box's own lock (takeLock),
 * so those are all left over. restic alone waits half an hour to say so of a box that was stopped or made again.
 */
async function locksAreOurs(deps) {
  const ids = await deps.restic(['list', 'locks', '--no-lock']);
  if (ids.code !== 0) return false;
  const { boxes = [] } = readState(deps);
  for (const id of ids.out.split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l))) {
    const lock = await deps.restic(['cat', 'lock', id, '--no-lock']);
    try {
      if (!boxes.includes(JSON.parse(lock.out).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Runs a command; when a lock is in the way, clears what was left behind and tries once more. */
async function run(deps, args) {
  const r = await deps.restic(args);
  if (r.code !== 11) return r;
  await deps.restic(['unlock', ...((await locksAreOurs(deps)) ? ['--remove-all'] : [])]);
  return deps.restic(args);
}

function why(r) {
  if (r.code === 11) return 'the storage is locked by another run. If none is running, try again in half an hour';
  const said = r.messages.filter((m) => m.message_type === 'exit_error' || m.message_type === 'text' || m.message_type === 'error').at(-1);
  const text = said?.message ?? said?.error?.message ?? `restic ended with code ${r.code}`;
  return text.replace(/^(Fatal: )+/, '').split('\n')[0].slice(0, 300);
}

const tagged = (s, name) => (s.tags ?? []).find((x) => x.startsWith(`${name}:`))?.slice(name.length + 1);
const diskOf = (s) => tagged(s, 'disk');
const at = (s) => Date.parse(s.time);
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil((n ?? 0) / 1e3)} kB`);
const named = (s) => `${s.id.slice(0, 8)} (${utc(at(s))})`;

const WRONG_PASSWORD = 'the password in backup.env does not open this storage. Without the right one the backups cannot be read by anyone, Charter included.';

/**
 * What is stored, oldest first. A backup is `complete` when a second, one-word snapshot names it (`mark:<id>`), made only once
 * restic ended cleanly. Changing the first one's tags would need the storage to itself, which a home that died keeps
 * from the next one for half an hour. `marks` are those second snapshots. `missing`: nothing is stored there yet. `bad`: why it could not be read. */
async function readStorage(deps) {
  // No lock: this only looks, and may run while another run in this box works.
  const r = await deps.restic(['snapshots', '--no-lock']);
  if (r.code === 10) return { missing: true, snaps: [], marks: [] };
  if (r.code === 12) return { bad: WRONG_PASSWORD, stop: true };
  if (r.code !== 0) return { bad: `the storage could not be read: ${why(r)}` };
  const all = r.messages.filter((m) => typeof m.id === 'string' && (m.tags ?? []).includes('charter')).sort((a, b) => at(a) - at(b));
  const marks = all.filter((s) => tagged(s, 'mark'));
  const done = new Set(marks.map((s) => tagged(s, 'mark')));
  const snaps = all.filter((s) => !tagged(s, 'mark')).map((s) => ({ ...s, complete: done.has(s.id) }));
  return { snaps, marks, last: snaps.filter((s) => s.complete).at(-1) };
}

/** What this disk knows of itself. Charter's home id will not do: the same keys on a fresh disk give the same one. */
function readState(deps) {
  const file = join(deps.stateDir, 'state.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  return saveState(deps, { disk: deps.newId() });
}

/** Root and tenant share the state. What root writes is tenant's from the start: a box can be removed at any moment. */
function toTenant(path) {
  if (process.getuid() === 0) lchownSync(path, TENANT_ID, TENANT_ID);
}

function saveState(deps, state) {
  const file = join(deps.stateDir, 'state.json');
  mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
  toTenant(deps.stateDir);
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  toTenant(`${file}.tmp`);
  renameSync(`${file}.tmp`, file);
  return state;
}

const isGone = (m) => /no such file or directory$/.test(m.error?.message ?? '');

/** The renter has said, or shown by restoring, that this home carries on from what is stored there now. */
function adopt(deps, store) {
  saveState(deps, { ...readState(deps), adopted: [...new Set(store.snaps.map(diskOf).filter(Boolean))] });
}

/** One backup. `stop`: trying again cannot help until the renter changes something. */
export async function backupOnce({ takeOver = false, keep } = {}, deps) {
  const { log } = deps;
  let state = readState(deps);
  if (!(state.boxes ?? []).includes(deps.hostname)) state = saveState(deps, { ...state, boxes: [...(state.boxes ?? []), deps.hostname].slice(-50) });
  const store = await readStorage(deps);
  const failed = (reason, stop) => {
    log(`backup FAILED: ${reason}`);
    if (store.last) log(`the last complete backup is still ${named(store.last)}`);
    return stop ? { code: 1, stop: true } : { code: 1 };
  };
  if (store.bad) return failed(store.bad, store.stop);
  if (store.missing) {
    const r = await deps.restic(['init']);
    if (r.code !== 0) return failed(`the storage could not be set up: ${why(r)}`);
    log(`new backup storage made at ${deps.url}. Keep the password somewhere outside this home: without it the backups are lost.`);
  }
  const newest = store.snaps.at(-1);
  if (newest && diskOf(newest) !== state.disk && !(state.adopted ?? []).includes(diskOf(newest))) {
    if (!takeOver) {
      return failed('the newest backup there is from another home, and this one has not restored it. Run charter-x402 restore first, use another folder in CHARTER_BACKUP_URL, or pass --take-over to back this home up there all the same.', true);
    }
    adopt(deps, store);
  }

  const began = deps.now();
  const tags = `charter,disk:${state.disk}`;
  const save = () => run(deps, [
    'backup', '--host', 'charter-home', '--tag', tags, '--read-concurrency', '1',
    ...excludesFor(deps.folders, deps.env).flatMap((x) => ['--exclude', x]), '--', ...deps.folders,
  ]);
  let r;
  let sum;
  let lost;
  let sent = 0;
  for (let pass = 1; ; pass++) {
    r = await save();
    sum = r.messages.find((m) => m.message_type === 'summary');
    if ((r.code !== 0 && r.code !== 3) || !sum?.snapshot_id) return failed(why(r));
    sent += sum.data_added_packed ?? 0;
    lost = r.messages.filter((m) => m.message_type === 'error');
    // A file that went between being listed and being read was deleted, or moved to a place already passed: go over it again.
    if (r.code === 0 || lost.length === 0 || !lost.every(isGone) || pass === PASSES) break;
  }
  if (r.code === 3) {
    log(`backup PARTIAL: ${lost.length || 'some'} file(s) could not be read. It is kept as ${sum.snapshot_id.slice(0, 8)}, marked partial, and restore will not choose it.`);
    for (const m of lost.slice(0, SHOWN)) log(`  not saved: ${m.item ?? ''} (${m.error?.message ?? 'unknown'})`);
    if (store.last) log(`the last complete backup is still ${named(store.last)}`);
    return { code: 3 };
  }
  const word = join(deps.work, 'complete');
  mkdirSync(deps.work, { recursive: true, mode: 0o700 });
  writeFileSync(word, 'complete\n', { mode: 0o600 });
  const marked = await run(deps, ['backup', '--host', 'charter-home', '--tag', `${tags},mark:${sum.snapshot_id}`, '--', word]);
  if (marked.code !== 0) return failed(`the files were sent, but the backup could not be marked complete: ${why(marked)}`);
  log(`backup complete: ${sum.total_files_processed} files, ${size(sum.total_bytes_processed)}, ${size(sent)} sent, ${Math.round((deps.now() - began) / 1000)} s`);
  if (deps.missing) log(`${deps.missing} is not in this backup: run charter-x402 backup as root to save both`);

  if (keep !== undefined) {
    // Of the same folders only: tenant's backups must not push out the one that has /root. This one is the newest; of those
    // before it, the newest keep - 1 complete ones stay, and no partial one of this disk.
    const like = store.snaps.filter((x) => x.paths.join() === deps.folders.join());
    const before = like.filter((x) => x.complete);
    const drop = new Set([...like.filter((x) => !x.complete && diskOf(x) === state.disk), ...before.slice(0, Math.max(0, before.length - keep + 1))].map((x) => x.id));
    const marks = store.marks.filter((m) => drop.has(tagged(m, 'mark'))).map((m) => m.id);
    for (const step of drop.size ? [['forget', ...drop, ...marks], ['prune']] : []) {
      const f = await run(deps, step);
      if (f.code === 0) continue;
      log(`old backups were not removed: ${why(f)}`);
      break;
    }
  }
  return { code: 0 };
}

/**
 * A backup every `every` ms, counted from the last complete one. `make` answers fresh deps each round, so new settings
 * count at once. Ends with 1 when trying again cannot help. `rounds` bounds it, for tests.
 */
export async function backupLoop({ every, keep, takeOver, rounds = Infinity }, make) {
  let deps = await make();
  const store = await readStorage(deps);
  if (store.stop) {
    deps.log(`backup FAILED: ${store.bad}`);
    return 1;
  }
  const own = store.last && existsSync(join(deps.stateDir, 'state.json')) && diskOf(store.last) === readState(deps).disk;
  let due = own ? at(store.last) + every : deps.now();
  let failures = 0;
  for (let n = 0; n < rounds; n++) {
    if (due > deps.now()) deps.log(`next backup at ${utc(due)}`);
    while (deps.now() < due) await deps.sleep(Math.min(due - deps.now(), HOUR));
    deps = await make();
    const began = deps.now();
    // The box is held for the run alone: a restore, or root, can work while this sleeps.
    const { locked = (fn) => fn() } = deps;
    const r = await locked(() => backupOnce({ keep, takeOver }, deps)).catch((e) => {
      deps.log(`backup FAILED: ${e.message}`);
      return { code: 1 };
    });
    if (r.stop || deps.stopped?.()) return 1;
    failures = r.code === 1 ? failures + 1 : 0;
    due = failures ? deps.now() + Math.min(RETRY_MS * 2 ** (failures - 1), HOUR, every) : began + every;
  }
  return 0;
}

/** Puts a backup's files back. Answers the exit code. */
export async function restoreHome({ list = false, from, overwrite = false } = {}, deps) {
  const { log } = deps;
  const failed = (reason) => {
    log(`restore FAILED: ${reason}`);
    return 1;
  };
  const store = await readStorage(deps);
  if (store.bad) return failed(store.bad);
  if (store.missing) return failed(`there is no backup storage at ${deps.url}`);
  if (list) {
    if (store.snaps.length === 0) log('no backups yet');
    for (const s of store.snaps) log(`${s.id.slice(0, 8)}  ${utc(at(s))}  ${s.complete ? 'complete' : 'partial '}  ${size(s.summary?.total_bytes_processed)}  ${s.paths.join(' ')}`);
    return 0;
  }
  const matches = from ? store.snaps.filter((s) => s.id.startsWith(from)) : [];
  if (from && matches.length !== 1) return failed(`there is no backup ${from}${matches.length ? ' by that short id alone' : ''}: charter-x402 restore --list shows them`);
  const snap = from ? matches[0] : store.last;
  if (!snap) return failed('there is no complete backup there. charter-x402 restore --list shows the partial ones; --from <id> restores one of them.');
  const newest = store.snaps.at(-1);
  if (!from && newest !== snap) log(`a newer backup, ${named(newest)}, is partial and was passed over`);
  if (from && !snap.complete) log('this backup is partial: some files are missing from it');

  const folders = deps.folders.filter((f) => snap.paths.includes(f));
  if (folders.length === 0) return failed(`that backup holds ${snap.paths.join(' and ')}, and none of it can be put back by this user`);
  for (const f of snap.paths) if (!folders.includes(f)) log(`${f} is in the backup but not restored: log in as root and run it there`);
  for (const f of deps.folders.filter((x) => !folders.includes(x))) {
    const holder = store.snaps.filter((s) => s.complete && s.paths.includes(f)).at(-1);
    log(`${f} is not in this backup${holder ? `; ${named(holder)} has it (--from ${holder.id.slice(0, 8)})` : ''}`);
  }
  // A folder of files unpacked and checked, but not all in place yet, is `-ready`: a restore that was cut short goes on from it.
  const stage = (f) => join(f, `${STAGING}${snap.id.slice(0, 16)}`);
  const ready = (f) => `${stage(f)}-ready`;
  const resumed = folders.every((f) => lstatOr(ready(f))?.isDirectory());
  try {
    for (const f of folders) for (const name of readdirSync(f)) if (name.startsWith(STAGING) && !(resumed && join(f, name) === ready(f))) removeTree(join(f, name));
  } catch (e) {
    return failed(`an earlier restore left a folder that cannot be removed: ${e.message}. Run charter-x402 restore as root.`);
  }
  if (resumed) {
    log(`going on with the restore of ${named(snap)} that was cut short`);
  } else {
    const need = snap.summary?.total_bytes_processed ?? 0;
    const free = deps.freeBytes(folders[0]);
    if (free < need) return failed(`there is not enough room on this disk: the backup unpacks to ${size(need)} and ${size(free)} is free`);
    log(`restoring ${named(snap)}, ${size(need)}`);
    // Everything is unpacked and checked before the first file is put in place.
    for (const f of folders) {
      mkdirSync(stage(f), { mode: 0o700 });
      const r = await run(deps, ['restore', `${snap.id}:${f}`, '--target', stage(f), '--verify']);
      if (r.code === 0) continue;
      for (const x of folders) removeTree(stage(x));
      return failed(`${why(r)}. No file of this home was changed.`);
    }
    for (const f of folders) renameSync(stage(f), ready(f));
  }
  const total = { put: 0, same: 0, kept: [] };
  let boot = false;
  try {
    for (const f of folders) {
      boot ||= existsSync(join(ready(f), '.charter', 'boot.sh')) || (resumed && existsSync(join(f, '.charter', 'boot.sh')));
      const m = mergeInto(ready(f), f, { overwrite });
      total.put += m.moved + m.replaced.length;
      total.same += m.same;
      total.kept.push(...m.kept.map((p) => join(f, p)));
    }
  } catch (e) {
    return failed(`${e.message}. What was put back is whole; run restore again for the rest.`);
  }
  // Last, and only once every folder is in place: until then a rerun needs them all.
  for (const f of folders) removeTree(ready(f));
  // Only now may this disk add to these backups.
  adopt(deps, store);
  log(`restore complete: ${total.put} put back, ${total.same} already the same`);
  if (boot) log('this backup has a ~/.charter/boot.sh, which runs when the home next starts. Stop the old home first: two homes must not run the same bot.');
  log('the wallet is not in a backup: charter-x402 address makes this home its own');
  if (total.kept.length === 0) return 0;
  log(`${total.kept.length} already here and different, left as they are (--overwrite puts the backup's in their place):`);
  for (const p of total.kept.slice(0, SHOWN)) log(`  kept: ${p}`);
  if (total.kept.length > SHOWN) log(`  and ${total.kept.length - SHOWN} more`);
  return 3;
}

/**
 * One run at a time in a box. Each run writes a claim of its own, `<file>.<random>`, and only then looks for others, so of two
 * that start together at least one sees the other; both may give way, never may both go on. No name is used twice, so clearing
 * a dead run's claim cannot remove a live one. /tmp is empty at each start of the box, so no claim outlives one.
 * `hold` adds the restic at work to the claim: were this script killed, it would still hold the box.
 * A claim names each process by pid and the time it started (`pid@start`, from /proc): a run killed
 * outright leaves its claim behind for the rest of the box's life, and the box hands its low pids out
 * again, so a pid alone would let an unrelated long-lived process refuse every later backup and
 * restore. A claim with no start recorded, or one that cannot be checked, still blocks, as before.
 */
export function takeLock(file) {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  };
  // When a process started, in clock ticks since the box booted (field 22 of /proc/<pid>/stat, after
  // the command name in parentheses), or undefined where /proc does not say.
  const startedAt = (pid) => {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[19];
    } catch {
      return undefined;
    }
  };
  const named = (pid) => {
    const start = startedAt(pid);
    return start === undefined ? `${pid}` : `${pid}@${start}`;
  };
  const id = randomBytes(8).toString('hex');
  const mine = `${file}.${id}`;
  const release = () => rmSync(mine, { force: true });
  // Renamed into place, so nobody reads half a claim.
  const hold = (pid) => {
    const draft = join(dirname(file), `.${id}.tmp`);
    writeFileSync(draft, [process.pid, pid].filter(Boolean).map(named).join(' '), { mode: 0o644 });
    renameSync(draft, mine);
  };
  hold();
  try {
    for (const name of readdirSync(dirname(file))) {
      const other = join(dirname(file), name);
      if (!name.startsWith(`${basename(file)}.`) || other === mine) continue;
      let claims;
      try {
        claims = readFileSync(other, 'utf8').trim().split(' ').filter(Boolean).map((token) => {
          const m = /^(\d+)(?:@(\d+))?$/.exec(token);
          return m ? { pid: Number(m[1]), start: m[2] } : { pid: 0 };
        });
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      if (claims.length === 0) claims.push({ pid: 0 });
      const held = ({ pid, start }) => !pid || (alive(pid) && (start === undefined || startedAt(pid) === undefined || startedAt(pid) === start));
      if (claims.some(held)) throw new Error(`a backup or restore is already running in this home (process ${claims.map((c) => c.pid).join(', ')})`);
      try {
        rmSync(other, { force: true });
      } catch (e) {
        // Root's, in /tmp: tenant cannot remove it, and it holds nothing.
        if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      }
    }
  } catch (e) {
    release();
    throw e;
  }
  return { hold, release };
}

export async function main(cmd, flags, env, { log: say = console.log, bin = RESTIC } = {}) {
  let secrets = [];
  const log = (line) => say(`${new Date().toISOString().slice(0, 19)}Z ${hideSecrets(line, secrets)}`);
  if (!existsSync(bin)) {
    log(`${cmd} runs inside a Charter home: there is no ${bin} here. A home opened before this was added gets it when it next wakes or is opened again.`);
    return 1;
  }
  const uid = process.getuid();
  const { folders, missing } = homeFolders(uid, env);
  const stateDir = join(TENANT_HOME, '.charter', 'backup');
  const every = flags.every === undefined ? undefined : parseEvery(flags.every);
  const keep = flags.keep === undefined ? undefined : Number(flags.keep);
  if (keep !== undefined && !(Number.isSafeInteger(keep) && keep > 0)) throw new Error('--keep must be a positive whole number');

  const lock = join(tmpdir(), 'charter-backup.lock');
  let child;
  let claim;
  let stopping = false;
  const onChild = (c) => {
    child = c;
    claim?.hold(c?.pid);
  };
  // Root's cache and temporary files are apart from tenant's, who could not write to them.
  const work = join(stateDir, uid === 0 ? 'root' : 'tenant');
  const locked = async (fn) => {
    claim = takeLock(lock);
    try {
      return await fn();
    } finally {
      claim.release();
      claim = undefined;
    }
  };
  const make = () => {
    const settings = loadSettings(join(TENANT_HOME, '.charter', 'backup.env'));
    secrets = settings.secrets;
    mkdirSync(join(work, 'tmp'), { recursive: true, mode: 0o700 });
    toTenant(stateDir);
    const childEnv = resticEnv(settings, { work }, env);
    return {
      url: settings.url, folders, missing, stateDir, work, env, log, locked,
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      hostname: hostname(),
      stopped: () => stopping,
      newId: () => randomBytes(8).toString('hex'),
      freeBytes: (dir) => {
        const s = statfsSync(dir);
        return s.bavail * s.bsize;
      },
      restic: (args) => (stopping ? { code: 1, messages: [{ message_type: 'text', message: 'stopped' }], out: '' } : runRestic(args, { bin, env: childEnv, onChild })),
    };
  };

  // Not SIGHUP: a handler would undo nohup, and a first backup can outlast the session it was started in.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stopping = true;
      if (child) return child.kill('SIGINT');
      claim?.release();
      process.exit(143);
    });
  }
  if (cmd === 'restore') {
    const act = () => restoreHome({ list: flags.list, from: flags.from, overwrite: flags.overwrite }, make());
    return flags.list ? act() : locked(act);
  }
  const opts = { keep, takeOver: flags['take-over'] };
  return every === undefined ? (await locked(() => backupOnce(opts, make()))).code : backupLoop({ ...opts, every }, make);
}
