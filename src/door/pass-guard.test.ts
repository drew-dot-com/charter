import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardedPass } from './pass-guard.js';

/** A pass that stays in flight until released, recording the argument of every pass that starts. */
function hangingPass(): { pass: (skipLiveness?: boolean) => Promise<void>; started: Array<boolean | undefined>; release: () => void } {
  const started: Array<boolean | undefined> = [];
  let release!: () => void;
  const pass = (skipLiveness?: boolean): Promise<void> => {
    started.push(skipLiveness);
    return new Promise<void>((res) => (release = res));
  };
  return { pass, started, release: () => release() };
}

test('guardedPass: a call while a pass is still running starts no second pass; the next call after it settles runs', async () => {
  const h = hangingPass();
  const run = guardedPass(h.pass);
  const first = run(true);
  assert.deepEqual(h.started, [true]);
  // The timer fires again while the first pass hangs (a host call at its timeout, leases told one after another).
  const skipped = run();
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(h.started, [true], 'no second pass starts while the first is in flight');
  await skipped;
  h.release();
  await first;
  const second = run();
  assert.deepEqual(h.started, [true, undefined], 'the first call after the pass settles runs a fresh pass');
  h.release();
  await second;
});

test('guardedPass: a pass that throws clears the guard, so the next call still runs', async () => {
  let calls = 0;
  const run = guardedPass(async () => {
    calls++;
    if (calls === 1) throw new Error('host unreachable');
  });
  await assert.rejects(run(), /host unreachable/);
  await run();
  assert.equal(calls, 2);
});
