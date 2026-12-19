import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResidentConfig } from './config.js';

const good: NodeJS.ProcessEnv = {
  MOLTBOOK_KEY_FILE: '/secrets/moltbook.key',
  GEMINI_API_KEY: 'gk',
  GEMINI_MODEL_WRITE: 'w-model',
  GEMINI_MODEL_CHECK: 'c-model',
  TELEGRAM_BOT_TOKEN_FILE: '/secrets/telegram.token',
  TELEGRAM_CHAT_ID: '42',
};
const read = (p: string): string => (p === '/secrets/telegram.token' ? 'tok\n' : 'mk\n');

test('a proactive-until date that does not exist is reported, not rolled forward', () => {
  for (const bad of ['2026-02-31', '2026-04-31', '2026-02-29']) {
    assert.ok(
      parseResidentConfig({ ...good, RESIDENT_PROACTIVE_UNTIL: bad }, read).missing.includes('RESIDENT_PROACTIVE_UNTIL must be a date like 2027-01-15'),
      bad,
    );
  }
  assert.equal(parseResidentConfig({ ...good, RESIDENT_PROACTIVE_UNTIL: '2028-02-29' }, read).config?.proactiveUntil?.text, '2028-02-29');
  assert.equal(parseResidentConfig({ ...good, RESIDENT_PROACTIVE_UNTIL: '2027-01-15' }, read).config?.proactiveUntil?.at, Date.UTC(2027, 0, 15));
});
