import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askProgram } from './check.js';

/** A program that answers with exactly these bytes, whatever it was asked, and ends with status 0. */
const answering = (bytes: number[]): [string, string[]] => [
  process.execPath,
  ['-e', `process.stdout.write(Buffer.from(${JSON.stringify(bytes)}))`],
];

test('askProgram refuses a truncated answer frame as a wrong number of answers, not a RangeError', async () => {
  const question = [{ op: 'a', bytes: new Uint8Array(0) }];
  // A header cut short: fewer than the 5 bytes a frame starts with.
  await assert.rejects(askProgram(...answering([0, 5, 0]), question), /gave 0 answers to 1 questions/);
  // A length that runs past the output.
  await assert.rejects(askProgram(...answering([0, 10, 0, 0, 0, 65]), question), /gave 0 answers to 1 questions/);
  // A whole answer and a trailing byte.
  await assert.rejects(askProgram(...answering([0, 1, 0, 0, 0, 65, 0]), question), /gave 1 answers to 1 questions/);
  // The whole answer alone is taken.
  const [answer] = await askProgram(...answering([0, 1, 0, 0, 0, 65]), question);
  assert.equal(answer!.ok, true);
  assert.deepEqual([...answer!.bytes], [65]);
});
