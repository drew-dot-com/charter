import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.js';

const good = {
  CHARTER_HOST_URL: 'https://host.example',
  CHARTER_HOST_PAY_TO: '0x00000000000000000000000000000000000000aa',
  CHARTER_ALLOW_IMAGES: 'charter-box',
  CHARTER_DATA_DIR: '/tmp/charter-host',
  CHARTER_CLAIM_KEY_FILE: '/tmp/charter-host/claim.key',
  CHARTER_OFFER_ID: 'offer-1',
};

test('a facilitator URL that is not https is refused at startup, not served with', () => {
  for (const bad of ['facilitator.payai.network', 'http://facilitator.example', 'https://user:pass@facilitator.example', 'https://facilitator.example?x=1', 'not a url']) {
    assert.throws(() => loadConfig({ ...good, X402_FACILITATOR_URL: bad }), /X402_FACILITATOR_URL/, bad);
  }
  assert.equal(loadConfig(good).facilitatorUrl, 'https://facilitator.payai.network');
  assert.equal(loadConfig({ ...good, X402_FACILITATOR_URL: 'https://facilitator.example/x402/' }).facilitatorUrl, 'https://facilitator.example/x402');
});
