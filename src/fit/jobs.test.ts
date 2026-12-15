import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FitStore, KEEP_MS, MAX_HOMES_DAY, MAX_RETRIES, MAX_RUNS_DAY, MAX_SCRIPT_BYTES, parseRequest, publicJob } from './jobs.js';

const T0 = Date.UTC(2026, 11, 13, 12);
const REPORT = { verdict: 'fits' as const, summary: 's' };
const REQ = { script: 'echo hi', as: 'tenant' as const };

test('parseRequest takes a script and an optional as, and refuses the rest', () => {
  assert.deepEqual(parseRequest({ script: 'echo hi' }), { ok: true, script: 'echo hi', as: 'tenant' });
  assert.deepEqual(parseRequest({ script: 'apt-get install -y x', as: 'root' }), { ok: true, script: 'apt-get install -y x', as: 'root' });
  for (const bad of [null, [], 'x', {}, { script: '' }, { script: '  ' }, { script: 5 }, { script: 'a', as: 'admin' }, { script: 'a\0b' }, { script: 'a'.repeat(MAX_SCRIPT_BYTES + 1) }]) {
    assert.equal(parseRequest(bad).ok, false);
  }
  assert.equal(parseRequest({ script: 'a'.repeat(MAX_SCRIPT_BYTES) }).ok, true);
});

test('one run at a time: a second is busy until the first is done', () => {
  const s = new FitStore();
  const j = s.start(REQ, T0);
  assert.equal(s.blocked(T0), 'busy');
  assert.throws(() => s.start(REQ, T0), /busy/);
  s.done(j.id, { report: REPORT, secondsToSsh: 61 }, T0 + 1000);
  assert.equal(s.blocked(T0 + 1000), undefined);
  const got = s.get(j.id, T0 + 1000)!;
  assert.equal(got.status, 'done');
  assert.equal(got.script, undefined);
  assert.equal(got.secondsToSsh, 61);
});

test('the daily cap stops paid runs and lifts on the next UTC day', () => {
  const s = new FitStore();
  for (let i = 0; i < MAX_RUNS_DAY; i++) s.done(s.start(REQ, T0).id, { report: REPORT }, T0);
  assert.equal(s.blocked(T0), 'daily_cap');
  assert.deepEqual(s.left(T0), { runsLeftToday: 0, busy: false });
  assert.equal(s.blocked(T0 + 24 * 3_600_000), undefined);
});

test('a dropped job gives its counts back', () => {
  const s = new FitStore();
  const j = s.start(REQ, T0);
  s.drop(j.id, T0);
  assert.equal(s.get(j.id, T0), undefined);
  assert.deepEqual(s.left(T0), { runsLeftToday: MAX_RUNS_DAY, busy: false });
});

test('a job whose home never came up can be retried free, MAX_RETRIES times, and keeps its script until then', () => {
  const s = new FitStore();
  const j = s.start(REQ, T0);
  s.noHome(j.id, 'the door answered busy', T0);
  assert.equal(publicJob(s.get(j.id, T0)!).retry, `POST /v1/fit/${j.id}/retry (free)`);
  for (let i = 0; i < MAX_RETRIES; i++) {
    assert.equal(s.retryBlocked(j.id, T0), undefined);
    assert.equal(s.retry(j.id, T0).script, 'echo hi');
    s.noHome(j.id, 'again', T0);
  }
  assert.equal(s.retryBlocked(j.id, T0), 'not_retryable');
  assert.equal(s.get(j.id, T0)!.script, undefined);
  assert.equal(publicJob(s.get(j.id, T0)!).retry, 'no retries left');
  assert.equal(s.retryBlocked('00', T0), 'not_found');
});

test('retries count toward the homes cap, and a done job is not retryable', () => {
  const s = new FitStore();
  const ids: string[] = [];
  for (let i = 0; i < MAX_RUNS_DAY; i++) {
    const j = s.start(REQ, T0);
    ids.push(j.id);
    s.noHome(j.id, 'x', T0);
  }
  for (let i = 0; i < MAX_HOMES_DAY - MAX_RUNS_DAY; i++) {
    s.retry(ids[i]!, T0);
    s.done(ids[i]!, { report: REPORT }, T0);
  }
  assert.equal(s.retryBlocked(ids[4]!, T0), 'daily_cap');
  assert.equal(s.retryBlocked(ids[0]!, T0), 'not_retryable');
});

test('the public view of a job never carries the script', () => {
  const s = new FitStore();
  const j = s.start({ script: 'export SECRET=1', as: 'root' }, T0);
  assert.equal(JSON.stringify(publicJob(s.get(j.id, T0)!)).includes('SECRET'), false);
});

test('the file store survives a new process; recover turns a running job into a retryable one; old jobs are dropped', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fit-jobs-')), 'state.json');
  const a = new FitStore(file);
  const done = a.start(REQ, T0);
  a.done(done.id, { report: REPORT }, T0);
  const running = a.start(REQ, T0);
  const b = new FitStore(file);
  assert.equal(b.recover(T0 + 5), 1);
  assert.equal(b.get(running.id, T0 + 5)!.status, 'no_home');
  assert.equal(b.retryBlocked(running.id, T0 + 5), undefined);
  assert.equal(b.get(done.id, T0 + KEEP_MS + 1), undefined);
});

test('a state file that is not the shape save writes throws, instead of resetting the daily caps', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fit-jobs-')), 'state.json');
  const job = { id: 'a'.repeat(32), status: 'no_home', as: 'tenant', createdAt: T0, finishedAt: T0, script: 'echo hi', retries: 0, reason: 'x' };
  const state = { day: '2026-12-13', runs: MAX_RUNS_DAY, homes: MAX_HOMES_DAY, jobs: [job] };
  const write = (s: unknown) => writeFileSync(file, JSON.stringify(s));
  write(state);
  assert.equal(new FitStore(file).blocked(T0), 'daily_cap');
  // A negative or null count reads as room left today, so paid runs past the cap would start; a
  // negative retries count hands out free retries past MAX_RETRIES, each opening another home.
  for (const bad of [
    { ...state, runs: -100 },
    { ...state, homes: -100 },
    { ...state, runs: null },
    { ...state, homes: 1.5 },
    { ...state, day: 20261213 },
    { ...state, jobs: {} },
    { ...state, jobs: [{ ...job, retries: -5 }] },
    { ...state, jobs: [{ ...job, status: 'bogus' }] },
    { ...state, jobs: [{ ...job, createdAt: 'now' }] },
    { ...state, jobs: [{ ...job, script: 5 }] },
  ]) {
    write(bad);
    assert.throws(() => new FitStore(file).blocked(T0), /not valid/, JSON.stringify(bad));
  }
});
