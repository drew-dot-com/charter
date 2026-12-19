import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSocialConfig } from './config.js';

const good: NodeJS.ProcessEnv = {
  X_CONSUMER_KEY: 'ck',
  X_CONSUMER_SECRET: 'cs',
  X_ACCESS_TOKEN: 'at',
  X_ACCESS_SECRET: 'as',
  X_USER_ID: '123',
  GEMINI_API_KEY: 'gk',
  GEMINI_MODEL_WRITE: 'w-model',
  GEMINI_MODEL_CHECK: 'c-model',
  TELEGRAM_BOT_TOKEN_FILE: '/secrets/telegram.token',
  TELEGRAM_CHAT_ID: '42',
  CHARTER_SITE_URL: 'https://charter.example',
  FIRST_PARTY_PAYERS: '0x' + 'ab'.repeat(20),
};
const read = (p: string): string => (p === '/secrets/telegram.token' ? 'tok\n' : '');

test('a spend or call cap written in a non-decimal spelling is reported, not read as a larger cap', () => {
  for (const bad of ['0x10', '1e2', '+5', '.5', '5.']) {
    assert.ok(parseSocialConfig({ ...good, SPEND_CAP_USD_DAY: bad }, read).missing.includes('SPEND_CAP_USD_DAY must be a positive number'), bad);
  }
  for (const bad of ['0x10', '1e2', '0.5', '+50']) {
    assert.ok(parseSocialConfig({ ...good, GEMINI_CALLS_CAP_DAY: bad }, read).missing.includes('GEMINI_CALLS_CAP_DAY must be a positive number'), bad);
  }
  assert.equal(parseSocialConfig({ ...good, SPEND_CAP_USD_DAY: '0.5' }, read).config?.spendCapUsdDay, 0.5);
  assert.equal(parseSocialConfig({ ...good, GEMINI_CALLS_CAP_DAY: '50' }, read).config?.geminiCallsCapDay, 50);
});
