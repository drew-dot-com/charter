import assert from 'node:assert/strict';
import test from 'node:test';
import { extraAccess } from './access.js';

test('extraAccess: an https address naming this machine or a private network is not repeated', () => {
  const ssh = { host: '37.27.86.235', port: 22003, user: 'tenant' };
  for (const url of ['https://127.0.0.1', 'https://192.168.1.1', 'https://127.1', 'https://0x7f.0.0.1', 'https://foo.local']) {
    assert.deepEqual(extraAccess({ ssh, http: { url, port: 8080 } }), {}, url);
  }
  assert.deepEqual(
    extraAccess({ ssh, http: { url: 'https://habc.homes.example.com', port: 8080 } }),
    { http: { url: 'https://habc.homes.example.com', port: 8080 } },
  );
  assert.deepEqual(
    extraAccess({ ssh, http: { url: 'https://37.27.86.235', port: 8080 } }),
    { http: { url: 'https://37.27.86.235', port: 8080 } },
  );
});
