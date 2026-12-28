import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobModes, takesRattle } from './job-modes.js';

test('prove without the rattle image is not a Rattle job the form offers', () => {
  const o = { images: ['charter-job-python'], rattle: ['prove' as const] };
  assert.equal(takesRattle(o), false);
  assert.deepEqual(jobModes(o), ['python']);
});

test('the rattle image without prove starts nothing, not a fetch the door would refuse', () => {
  for (const o of [{ images: ['charter-job-rattle'] }, { images: ['charter-job-rattle'], rattle: ['run' as const] }]) {
    assert.equal(takesRattle(o), false);
    assert.deepEqual(jobModes(o), []);
  }
});

test('the rattle image with prove is a Rattle job, and a v1 offer with no images is fetch only', () => {
  const o = { images: ['charter-job-rattle'], rattle: ['prove' as const] };
  assert.equal(takesRattle(o), true);
  assert.deepEqual(jobModes(o), ['rattle']);
  assert.deepEqual(jobModes({ images: [] }), ['fetch']);
});
