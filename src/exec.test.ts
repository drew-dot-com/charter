import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileExec } from './exec.js';

test('a process killed by a signal reports 128 + the signal number, not 127', async () => {
  const run = execFileExec(process.execPath);
  const killed = await run(['-e', 'process.kill(process.pid, "SIGTERM")'], {});
  assert.equal(killed.code, 143);
});

test('a missing binary still reports 127 and a clean exit reports 0', async () => {
  const missing = await execFileExec('charter-no-such-binary-r1536')([], {});
  assert.equal(missing.code, 127);
  const clean = await execFileExec(process.execPath)(['-e', 'process.stdout.write("ok")'], {});
  assert.deepEqual(clean, { code: 0, stdout: 'ok', stderr: '' });
});
