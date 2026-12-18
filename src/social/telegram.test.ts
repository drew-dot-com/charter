import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMAND_MAX_AGE_MS, handleCommand, type CommandDeps } from './telegram.js';

const NOW = 1_800_000_000_000;

function deps(): { deps: CommandDeps; state: { paused: boolean }; deleted: string[] } {
  const state = { paused: true };
  const deleted: string[] = [];
  return {
    state,
    deleted,
    deps: {
      state: { update: (fn: (s: typeof state) => void) => fn(state) } as unknown as CommandDeps['state'],
      x: { delete: async (id: string) => void deleted.push(id) },
      chatId: '42',
      now: NOW,
      status: () => 'ok',
    },
  };
}

test('a command dated far in the future is stale, like one dated far in the past', async () => {
  const future = (NOW + COMMAND_MAX_AGE_MS + 60_000) / 1000;
  const a = deps();
  assert.equal(await handleCommand({ text: '/resume', chatId: '42', date: future }, a.deps), 'stale command, resend');
  assert.equal(a.state.paused, true);
  const b = deps();
  assert.equal(await handleCommand({ text: '/delete 123', chatId: '42', date: future }, b.deps), 'stale command, resend');
  assert.deepEqual(b.deleted, []);
});

test('a command inside the window either way still runs', async () => {
  const a = deps();
  assert.equal(await handleCommand({ text: '/resume', chatId: '42', date: (NOW + 60_000) / 1000 }, a.deps), 'Resumed.');
  assert.equal(a.state.paused, false);
});
