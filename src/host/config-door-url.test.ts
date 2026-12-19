import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDoorUrl } from './config.js';

test('a door URL carrying a query, fragment, credentials, path, or port 0 is refused, not concatenated onto', () => {
  for (const bad of [
    'https://door.example?x=1',
    'https://door.example#frag',
    'https://user:pass@door.example',
    'https://door.example:0',
    'https://door.example/some/path',
    'http://door.example',
    'door.example',
  ]) {
    assert.equal(normalizeDoorUrl(bad), null, bad);
  }
  assert.equal(normalizeDoorUrl('https://charterhome.dev'), 'https://charterhome.dev');
  assert.equal(normalizeDoorUrl('https://door.example:8443/'), 'https://door.example:8443');
});
