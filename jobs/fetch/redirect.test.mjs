import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLLOWED_REDIRECT_STATUSES,
  shouldFollowRedirect,
  downgradeForRedirect,
  stripContentHeaders,
} from './redirect.mjs';

test('only 301/302/303/307/308 are followed, like fetch', () => {
  for (const s of [301, 302, 303, 307, 308]) assert.equal(shouldFollowRedirect(s), true, String(s));
  for (const s of [200, 300, 304, 305, 306, 404, 500]) assert.equal(shouldFollowRedirect(s), false, String(s));
  assert.deepEqual([...FOLLOWED_REDIRECT_STATUSES].sort(), [301, 302, 303, 307, 308]);
});

test('301/302 answering a POST downgrade to GET; other methods replay', () => {
  assert.equal(downgradeForRedirect(301, 'POST'), true);
  assert.equal(downgradeForRedirect(302, 'POST'), true);
  assert.equal(downgradeForRedirect(302, 'post'), true);
  assert.equal(downgradeForRedirect(301, 'GET'), false);
  assert.equal(downgradeForRedirect(302, 'PUT'), false);
  assert.equal(downgradeForRedirect(301, 'DELETE'), false);
});

test('303 answering anything but GET/HEAD downgrades to GET', () => {
  for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(downgradeForRedirect(303, m), true, m);
  assert.equal(downgradeForRedirect(303, 'GET'), false);
  assert.equal(downgradeForRedirect(303, 'HEAD'), false);
});

test('307/308 always replay the request unchanged', () => {
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    assert.equal(downgradeForRedirect(307, m), false, `307 ${m}`);
    assert.equal(downgradeForRedirect(308, m), false, `308 ${m}`);
  }
});

test('stripContentHeaders drops the body headers and keeps the rest', () => {
  const headers = { 'content-length': '11', 'content-type': 'application/json', accept: '*/*' };
  assert.deepEqual(stripContentHeaders(headers), { accept: '*/*' });
  assert.deepEqual(headers, { 'content-length': '11', 'content-type': 'application/json', accept: '*/*' });
});

test('stripContentHeaders drops every header describing the dropped body, not just length and type', () => {
  const headers = {
    'content-length': '11',
    'content-type': 'application/json',
    'content-encoding': 'gzip',
    'content-language': 'en',
    'content-location': '/posted',
    'content-digest': 'sha-256=:abc:',
    'content-md5': 'abc',
    authorization: 'Bearer x',
    accept: '*/*',
  };
  assert.deepEqual(stripContentHeaders(headers), { authorization: 'Bearer x', accept: '*/*' });
});
