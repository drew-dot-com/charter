// What the Rattle door does by the clock (rattle/door/src/timers.rt). The probes are in probes.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROBE_RETRY_MS, REAP_EVERY_MS } from '../door/hosts.js';
import { PROBE_BUSY_MS, PROBE_MAX_WAIT_MS, PROBE_POLL_MS, PROBE_ROUND_MS } from '../door/probe.js';
import { askJson } from './ask.js';
import { skip } from './made.js';
import { folder, ran, texts, website } from './programs.js';
import { least } from './whole.js';

const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];

test('without the option for tests the door has the times of the TypeScript door', { skip }, async () => {
  assert.deepEqual(await askJson('y', []), {
    events: 1000, look: 5000, again: MINUTE,
    probes: PROBE_ROUND_MS, poll: PROBE_POLL_MS, wait: PROBE_MAX_WAIT_MS, busy: PROBE_BUSY_MS, retry: PROBE_RETRY_MS, day: DAY,
    reaper: REAP_EVERY_MS, sweep: DAY, webFirst: MINUTE, web: MINUTE, residentsFirst: MINUTE, residents: HOUR, pitches: HOUR,
  });
});

test('--test-times is taken only by a door on this machine, and only with times that are known and no longer than the real ones', { skip }, async (t) => {
  const start = async (option: string[], host = '127.0.0.1'): Promise<string> => {
    const { status, output, error } = await ran(['door', await website(t), await texts(), '1,1,1,1', ...option], { ...least(1, folder(t)), CHARTER_DOOR_HOST: host });
    return `${status} ${output}${error}`;
  };
  const wrong = '1 charter-door: --test-times: it takes some of the names of rattle/door/src/timers.rt, each with a time from 1 to the real one\n';
  assert.equal(await start(['--test-times', '{"web":100}'], '0.0.0.0'), '1 charter-door: CHARTER_DOOR_HOST must be an address of this machine with an option for tests\n');
  for (const it of ['{"web":60001}', '{"web":0}', '{"webs":1}', '{"web":"1"}', '{"web":1.5}', '[1]', 'x']) assert.equal(await start(['--test-times', it]), wrong, it);
  for (const it of [['--test-times'], ['--test-times', '{}', '--test-times', '{}']]) assert.match(await start(it), /^2 usage: /, it.join(' '));
});
