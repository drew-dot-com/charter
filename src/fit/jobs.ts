// The jobs the fit service has taken, in one file, and the limits that keep it small: one run at a time and a
// fixed number of measured homes a day, because each one holds a home slot for its paid hour and a port and a
// disk on the host for a week after.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FitReport } from './harness.js';

/** The longest script taken, in bytes. */
export const MAX_SCRIPT_BYTES = 16 * 1024;
/** Paid runs taken in one UTC day. */
export const MAX_RUNS_DAY = 5;
/** Homes opened in one UTC day, free retries included. */
export const MAX_HOMES_DAY = 8;
/** Free retries of one job whose home never came up. */
export const MAX_RETRIES = 2;
/** A finished job is kept this long. */
export const KEEP_MS = 7 * 24 * 3_600_000;

export type JobStatus = 'running' | 'done' | 'no_home';

export interface FitJob {
  id: string;
  status: JobStatus;
  as: 'tenant' | 'root';
  /** Epoch ms the job was paid for. */
  createdAt: number;
  finishedAt?: number;
  /** The script, kept only while a retry may still need it. */
  script?: string;
  retries: number;
  payer?: string;
  tx?: string;
  /** Seconds from asking the door for the home (its first hour's payment included) to an SSH login. */
  secondsToSsh?: number;
  report?: FitReport;
  /** Why no home came up (status no_home). */
  reason?: string;
}

export interface FitState {
  /** UTC day (YYYY-MM-DD) the two counts below are for. */
  day: string;
  runs: number;
  homes: number;
  jobs: FitJob[];
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export type Request = { ok: true; script: string; as: 'tenant' | 'root' } | { ok: false; error: string };

/** A request body: `{ "script": "<sh script>", "as": "tenant" | "root" }`, `as` optional. */
export function parseRequest(body: unknown): Request {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, error: 'the body must be a JSON object with a script' };
  const { script, as } = body as Record<string, unknown>;
  if (typeof script !== 'string' || script.trim() === '') return { ok: false, error: 'script must be a non-empty string: the sh script to run' };
  if (Buffer.byteLength(script, 'utf8') > MAX_SCRIPT_BYTES) return { ok: false, error: `script is over ${MAX_SCRIPT_BYTES} bytes` };
  if (script.includes('\0')) return { ok: false, error: 'script has a NUL byte' };
  if (as !== undefined && as !== 'tenant' && as !== 'root') return { ok: false, error: 'as must be "tenant" or "root"' };
  return { ok: true, script, as: as === 'root' ? 'root' : 'tenant' };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isCount = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isTime = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
const optString = (x: unknown) => x === undefined || typeof x === 'string';

/** Why a parsed state file is not the shape `save` writes, or undefined when it is. */
function check(s: unknown): string | undefined {
  if (!isObj(s)) return 'state';
  if (typeof s.day !== 'string') return 'day';
  if (!isCount(s.runs)) return 'runs';
  if (!isCount(s.homes)) return 'homes';
  if (!Array.isArray(s.jobs)) return 'jobs';
  for (const j of s.jobs as unknown[]) {
    if (!isObj(j) || typeof j.id !== 'string' || j.id === '') return 'job id';
    if (j.status !== 'running' && j.status !== 'done' && j.status !== 'no_home') return `job ${j.id} status`;
    if (j.as !== 'tenant' && j.as !== 'root') return `job ${j.id} as`;
    if (!isTime(j.createdAt)) return `job ${j.id} createdAt`;
    if (j.finishedAt !== undefined && !isTime(j.finishedAt)) return `job ${j.id} finishedAt`;
    if (!isCount(j.retries)) return `job ${j.id} retries`;
    if (![j.script, j.payer, j.tx, j.reason].every(optString)) return `job ${j.id} strings`;
    if (j.secondsToSsh !== undefined && !isTime(j.secondsToSsh)) return `job ${j.id} secondsToSsh`;
    if (j.report !== undefined && !(isObj(j.report) && typeof j.report.verdict === 'string' && typeof j.report.summary === 'string')) return `job ${j.id} report`;
  }
  return undefined;
}

/** The state file, read on every use and written whole. With no path it is memory only (tests). */
export class FitStore {
  private mem: FitState = { day: '', runs: 0, homes: 0, jobs: [] };

  constructor(private readonly file?: string) {}

  private load(now: number): FitState {
    let s = this.mem;
    const file = this.file;
    if (file) {
      let raw: string | undefined;
      try {
        raw = readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      if (raw === undefined) {
        s = { day: '', runs: 0, homes: 0, jobs: [] };
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(`fit state ${file} is not JSON; refusing to reset the daily caps`);
        }
        const bad = check(parsed);
        if (bad) throw new Error(`fit state ${file} is not valid (${bad}); refusing to reset the daily caps`);
        s = parsed as FitState;
      }
    }
    const day = utcDay(now);
    if (s.day !== day) s = { ...s, day, runs: 0, homes: 0 };
    s.jobs = s.jobs.filter((j) => j.status === 'running' || now - (j.finishedAt ?? j.createdAt) < KEEP_MS);
    return s;
  }

  private save(s: FitState): void {
    this.mem = s;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  get(id: string, now: number): FitJob | undefined {
    return this.load(now).jobs.find((j) => j.id === id);
  }

  /** Why a new paid run cannot start now, or undefined when it can. */
  blocked(now: number): 'busy' | 'daily_cap' | undefined {
    const s = this.load(now);
    if (s.jobs.some((j) => j.status === 'running')) return 'busy';
    if (s.runs >= MAX_RUNS_DAY || s.homes >= MAX_HOMES_DAY) return 'daily_cap';
    return undefined;
  }

  /** What is left today, for the free status read. */
  left(now: number): { runsLeftToday: number; busy: boolean } {
    const s = this.load(now);
    return { runsLeftToday: Math.max(0, Math.min(MAX_RUNS_DAY - s.runs, MAX_HOMES_DAY - s.homes)), busy: s.jobs.some((j) => j.status === 'running') };
  }

  /** A paid run begins. Throws when one is running or the day is full: the caller checked `blocked` first. */
  start(req: { script: string; as: 'tenant' | 'root' }, now: number): FitJob {
    const s = this.load(now);
    if (s.jobs.some((j) => j.status === 'running')) throw new Error('busy');
    if (s.runs >= MAX_RUNS_DAY || s.homes >= MAX_HOMES_DAY) throw new Error('daily_cap');
    const job: FitJob = { id: randomBytes(16).toString('hex'), status: 'running', as: req.as, createdAt: now, script: req.script, retries: 0 };
    s.runs += 1;
    s.homes += 1;
    s.jobs.push(job);
    this.save(s);
    return job;
  }

  /** The payment for a started job did not settle: the job is gone and its counts are given back. */
  drop(id: string, now: number): void {
    const s = this.load(now);
    const before = s.jobs.length;
    s.jobs = s.jobs.filter((j) => j.id !== id);
    if (s.jobs.length === before) return;
    s.runs = Math.max(0, s.runs - 1);
    s.homes = Math.max(0, s.homes - 1);
    this.save(s);
  }

  paid(id: string, payer: string | undefined, tx: string | undefined, now: number): void {
    const s = this.load(now);
    const j = s.jobs.find((x) => x.id === id);
    if (!j) return;
    if (payer) j.payer = payer;
    if (tx) j.tx = tx;
    this.save(s);
  }

  /** Why a free retry of job `id` cannot start now, or undefined when it can. */
  retryBlocked(id: string, now: number): 'not_found' | 'not_retryable' | 'busy' | 'daily_cap' | undefined {
    const s = this.load(now);
    const j = s.jobs.find((x) => x.id === id);
    if (!j) return 'not_found';
    if (j.status !== 'no_home' || j.retries >= MAX_RETRIES || j.script === undefined) return 'not_retryable';
    if (s.jobs.some((x) => x.status === 'running')) return 'busy';
    if (s.homes >= MAX_HOMES_DAY) return 'daily_cap';
    return undefined;
  }

  retry(id: string, now: number): FitJob {
    const why = this.retryBlocked(id, now);
    if (why) throw new Error(why);
    const s = this.load(now);
    const j = s.jobs.find((x) => x.id === id)!;
    j.status = 'running';
    j.retries += 1;
    delete j.reason;
    delete j.finishedAt;
    s.homes += 1;
    this.save(s);
    return j;
  }

  done(id: string, r: { report: FitReport; secondsToSsh?: number }, now: number): void {
    const s = this.load(now);
    const j = s.jobs.find((x) => x.id === id);
    if (!j) return;
    j.status = 'done';
    j.finishedAt = now;
    j.report = r.report;
    if (r.secondsToSsh !== undefined) j.secondsToSsh = r.secondsToSsh;
    delete j.script;
    this.save(s);
  }

  noHome(id: string, reason: string, now: number): void {
    const s = this.load(now);
    const j = s.jobs.find((x) => x.id === id);
    if (!j) return;
    j.status = 'no_home';
    j.finishedAt = now;
    j.reason = reason.slice(0, 300);
    if (j.retries >= MAX_RETRIES) delete j.script;
    this.save(s);
  }

  /** At a start: a job left running by a process that died never got its home measured. */
  recover(now: number): number {
    const s = this.load(now);
    let n = 0;
    for (const j of s.jobs) {
      if (j.status !== 'running') continue;
      j.status = 'no_home';
      j.finishedAt = now;
      j.reason = 'the service restarted during the run';
      n++;
    }
    if (n) this.save(s);
    return n;
  }
}

/** A job as its buyer reads it: no script. */
export function publicJob(j: FitJob): Record<string, unknown> {
  return {
    id: j.id,
    status: j.status,
    as: j.as,
    createdAt: j.createdAt,
    ...(j.finishedAt !== undefined ? { finishedAt: j.finishedAt } : {}),
    ...(j.secondsToSsh !== undefined ? { secondsToSsh: j.secondsToSsh } : {}),
    ...(j.report ? { report: j.report } : {}),
    ...(j.status === 'no_home'
      ? { reason: j.reason ?? 'no home came up', retry: j.retries < MAX_RETRIES && j.script !== undefined ? `POST /v1/fit/${j.id}/retry (free)` : 'no retries left' }
      : {}),
  };
}
