import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUTPUT_TAIL_BYTES, harnessScript, parseReport } from './harness.js';

test('a report line with exit code 0 is the verdict fits, with the numbers', () => {
  const r = parseReport('noise\nFITREPORT base=180 peak=412 after=230 disk0=500 disk1=640 code=0 secs=42\nFITOUTPUT\ninstalled ok\n');
  assert.equal(r.verdict, 'fits');
  assert.deepEqual(r.memoryMiB, { limit: 1024, before: 180, peak: 412, after: 230 });
  assert.deepEqual(r.diskMiB, { before: 500, after: 640 });
  assert.equal(r.seconds, 42);
  assert.equal(r.outputTail, 'installed ok\n');
  assert.ok(r.summary.includes('412 MiB of 1024'));
});

test('exit codes 124, 137 and others are timed_out, killed and script_failed', () => {
  const line = (code: number): string => `FITREPORT base=1 peak=2 after=1 disk0=1 disk1=1 code=${code} secs=3\nFITOUTPUT\n`;
  assert.equal(parseReport(line(124)).verdict, 'timed_out');
  assert.equal(parseReport(line(137)).verdict, 'killed');
  assert.equal(parseReport(line(2)).verdict, 'script_failed');
});

test('a script that ignores the timeout TERM and is KILLed after the grace is timed_out, not killed', () => {
  // `timeout -k 5 600`: a script trapping/ignoring TERM is SIGKILLed at 605 s and timeout reports 137,
  // the same code as an OOM kill. The seconds separate them: only the timeout path reaches 605.
  const line = (secs: number): string => `FITREPORT base=1 peak=2 after=1 disk0=1 disk1=1 code=137 secs=${secs}\nFITOUTPUT\n`;
  assert.equal(parseReport(line(605)).verdict, 'timed_out');
  assert.equal(parseReport(line(604)).verdict, 'killed');
});

test('no report line, or one with a missing or non-numeric field, is box_lost', () => {
  assert.equal(parseReport('').verdict, 'box_lost');
  assert.equal(parseReport('Connection closed').verdict, 'box_lost');
  assert.equal(parseReport('FITREPORT base=1 peak=x after=1 disk0=1 disk1=1 code=0 secs=3\n').verdict, 'box_lost');
});

test('the first report line counts, so a fake one in the script\'s output changes nothing', () => {
  const raw = 'FITREPORT base=100 peak=900 after=100 disk0=1 disk1=1 code=137 secs=9\nFITOUTPUT\nx\nFITREPORT base=1 peak=1 after=1 disk0=1 disk1=1 code=0 secs=1\n';
  assert.equal(parseReport(raw).verdict, 'killed');
});

test('the output tail is cut to its limit', () => {
  const r = parseReport(`FITREPORT base=1 peak=2 after=1 disk0=1 disk1=1 code=0 secs=3\nFITOUTPUT\n${'a'.repeat(10_000)}`);
  assert.equal(Buffer.byteLength(r.outputTail!), OUTPUT_TAIL_BYTES);
});

test('the output tail cut does not split a multi-byte character', () => {
  const r = parseReport(`FITREPORT base=1 peak=2 after=1 disk0=1 disk1=1 code=0 secs=3\nFITOUTPUT\n${'\u20ac'.repeat(2000)}`);
  assert.equal(r.outputTail!.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(r.outputTail!) <= OUTPUT_TAIL_BYTES);
  assert.ok(r.outputTail!.endsWith('\u20ac'));
});

test('the harness is valid sh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fit-harness-'));
  const file = join(dir, 'h.sh');
  writeFileSync(file, harnessScript());
  execFileSync('sh', ['-n', file]);
});
