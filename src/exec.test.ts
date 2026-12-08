import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileExec } from './exec.js';

test('execFileExec runs a command to completion when no timeout is set', async () => {
  const node = execFileExec(process.execPath);
  const r = await node(['-e', 'process.stdout.write(process.env.CHARTER_TEST_ECHO ?? "")'], { CHARTER_TEST_ECHO: 'ok' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'ok');
});

test('execFileExec kills a wedged child when timeoutMs expires and resolves non-zero', async () => {
  const node = execFileExec(process.execPath);
  const started = Date.now();
  const r = await node(['-e', 'setTimeout(() => process.stdout.write("late"), 5000)'], {}, { timeoutMs: 150 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `expected child to be killed promptly, took ${elapsed}ms`);
  assert.equal(r.code, 124);
  assert.match(r.stderr, /timed out after 150ms/);
  assert.equal(r.stdout, '');
});

test('execFileExec returns code 127 when the binary is missing', async () => {
  const missing = execFileExec('charter-definitely-nonexistent-binary-xyz');
  const r = await missing([], {});
  assert.equal(r.code, 127);
  assert.ok(r.stderr.length > 0);
});
