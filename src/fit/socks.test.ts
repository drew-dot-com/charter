import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectRequest, parseSocks, replyLength } from './socks.js';

test('parseSocks reads ALL_PROXY as a home sets it, and nothing else', () => {
  assert.deepEqual(parseSocks('socks5h://172.19.0.1:9050'), { host: '172.19.0.1', port: 9050 });
  assert.deepEqual(parseSocks('socks5://proxy:1080/'), { host: 'proxy', port: 1080 });
  for (const bad of [undefined, '', 'http://x:1', 'socks5h://x', 'socks5h://x:0', 'socks5h://x:70000', 'socks5h://u:p@x:1']) assert.equal(parseSocks(bad), undefined);
});

test('the connect request names the host and port for the proxy to resolve', () => {
  assert.deepEqual([...connectRequest('h.io', 22005)], [5, 1, 0, 3, 4, 104, 46, 105, 111, 0x55, 0xf5]);
  assert.throws(() => connectRequest('', 1));
  assert.deepEqual([...connectRequest('h.io', 65535)].slice(-2), [0xff, 0xff]);
  for (const bad of [0, 65536, 70000, -1, 1.5, Number.NaN]) assert.throws(() => connectRequest('h.io', bad), /port range/);
});

test('replyLength waits for enough bytes and knows the three address types', () => {
  assert.equal(replyLength(Buffer.from([5, 0, 0, 1])), undefined);
  assert.equal(replyLength(Buffer.from([5, 0, 0, 1, 0])), 10);
  assert.equal(replyLength(Buffer.from([5, 0, 0, 4, 0])), 22);
  assert.equal(replyLength(Buffer.from([5, 0, 0, 3, 7])), 14);
  assert.throws(() => replyLength(Buffer.from([5, 0, 0, 9, 0])));
});
