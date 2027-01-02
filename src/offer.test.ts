import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Offer } from './types.js';
import { offerFromJson, offerToJson } from './offer.js';

const NOW = 1_800_000_000_000;

function offer(over: Partial<Offer> = {}): Offer {
  return {
    id: 'offer-1',
    hostId: 'ab'.repeat(32),
    url: 'https://host.example',
    payTo: `0x${'3'.repeat(40)}`,
    cpu: 1,
    memoryMiB: 1024,
    intervalSeconds: 30,
    firstTickGraceSeconds: 90,
    tickPrice: 5000n,
    openPrice: 0n,
    statusPrice: 0n,
    images: ['alpine:3.20'],
    hiddenHost: true,
    hiddenEgress: false,
    expiresAt: NOW + 30 * 60 * 1000,
    ...over,
  };
}

/** The offer's JSON with fields replaced (or removed, as undefined). */
function json(over: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(offerToJson(offer())), ...over });
}

test('round trip deep-equals and the prices stay bigints', () => {
  const o = offer();
  const text = offerToJson(o);
  assert.equal(JSON.parse(text).tickPrice, '5000');
  const back = offerFromJson(text)!;
  assert.deepEqual(back, o);
  assert.equal(typeof back.tickPrice, 'bigint');
  assert.deepEqual(offerFromJson(offerToJson({ ...o, expiresAt: 0 })), { ...o, expiresAt: 0 }, 'a host offer may carry expiresAt 0');
});

test('the tick price must be above 0; an open or status price may be 0', () => {
  assert.equal(offerFromJson(json({ tickPrice: '0' })), null);
  assert.equal(offerFromJson(offerToJson(offer({ openPrice: 1000n, statusPrice: 100n })))!.openPrice, 1000n);
  for (const bad of ['-1', '1.5', 5, 'x']) {
    for (const field of ['tickPrice', 'openPrice', 'statusPrice']) assert.equal(offerFromJson(json({ [field]: bad })), null, `${field} ${bad}`);
  }
});

test('hostId is 64 lowercase hex, url an http(s) URL, payTo an address', () => {
  for (const bad of ['AB'.repeat(32), 'ab'.repeat(31), undefined, 5]) assert.equal(offerFromJson(json({ hostId: bad })), null, String(bad));
  for (const bad of ['ftp://x', 'not a url', `https://${'a'.repeat(2048)}.example`, undefined]) assert.equal(offerFromJson(json({ url: bad })), null, String(bad));
  for (const bad of ['0x123', '3'.repeat(40), undefined]) assert.equal(offerFromJson(json({ payTo: bad })), null, String(bad));
});

test('cpu, memoryMiB, intervalSeconds and firstTickGraceSeconds must be positive safe integers', () => {
  for (const field of ['cpu', 'memoryMiB', 'intervalSeconds', 'firstTickGraceSeconds']) {
    for (const bad of [0, -1, 1.5, 2 ** 60, '1', null]) {
      assert.equal(offerFromJson(json({ [field]: bad })), null, `${field} = ${String(bad)}`);
    }
  }
});

test('intervalSeconds is at most a day: 86400 parses, 86401 does not', () => {
  assert.equal(offerFromJson(json({ intervalSeconds: 86_400 }))!.intervalSeconds, 86_400);
  assert.equal(offerFromJson(json({ intervalSeconds: 86_401 })), null);
  assert.equal(offerFromJson(json({ intervalSeconds: 1_000_000_000 })), null);
});

test('missing fields, a bad expiresAt and junk all return null', () => {
  for (const field of ['id', 'images', 'hiddenHost', 'hiddenEgress', 'expiresAt']) assert.equal(offerFromJson(json({ [field]: undefined })), null, field);
  for (const bad of [-1, 1.5, 2 ** 60, '0']) assert.equal(offerFromJson(json({ expiresAt: bad })), null, String(bad));
  for (const text of ['not json', '[]', 'null', '5']) assert.equal(offerFromJson(text), null, text);
});

test('the id is a bounded token starting alphanumeric', () => {
  for (const good of ['small', 'host:one', 'offer-1', 'main', 'a.b_c:d-e', 'A9']) {
    assert.equal(offerFromJson(json({ id: good }))!.id, good, good);
  }
  for (const bad of ['', 'my offer/1', 'a b', 'a/b', 'a\nb', 'a\tb', '-lead', '.lead', '_lead', ':lead', 'a;rm', 'é', 'a'.repeat(129)]) {
    assert.equal(offerFromJson(json({ id: bad })), null, JSON.stringify(bad));
  }
});

test('each image is a bounded image token', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  for (const good of ['alpine:3.20', 'ghcr.io/acme/home:1.2', 'charter-home', 'charter-job-python', 'localhost:5000/x/y:Tag_1.2', 'localhost:65535/x', 'reg--1:5000/acme/worker:v2', 'reg-1.example.com:5000/acme/worker', 'my_team/job', `alpine@${digest}`, `alpine:3.20@${digest}`, 'docker.io/library/alpine']) {
    assert.deepEqual(offerFromJson(json({ images: [good] }))!.images, [good], good);
  }
  for (const bad of ['', 'alpine latest; rm', 'alpine latest', 'UPPER', 'a//b', '/a', 'a/', '-bad', 'img:', 'localhost:0/x', 'localhost:65536/x', 'localhost:99999/x', 'reg_1:5000/acme/worker:v2', '-reg:5000/x', 'reg-:5000/x', 'reg..example.com:5000/x', 'img@sha256:xyz', `img@sha256:${'a'.repeat(63)}`, 'img@sha512:' + 'a'.repeat(64), 'a b/c', 'img\n', 'a'.repeat(257)]) {
    assert.equal(offerFromJson(json({ images: [bad] })), null, JSON.stringify(bad));
  }
  assert.equal(offerFromJson(json({ images: ['alpine:3.20', 'bad image'] })), null, 'one bad image refuses the offer');
});

test('an offer carries its home terms; home.root only as true; home.free within 0..slots', () => {
  const o = offer({ home: { diskGiB: 2, retentionDays: 7, slots: 2, free: 1, root: true } });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  assert.equal(offerFromJson(offerToJson(offer()))!.home, undefined);
  const home = offerFromJson(offerToJson(offer({ home: { diskGiB: 2, retentionDays: 7, slots: 2 } })))!.home!;
  assert.equal('free' in home, false);
  assert.equal('root' in home, false);
  for (const bad of [
    { diskGiB: 0, retentionDays: 7, slots: 1 },
    { diskGiB: 2, retentionDays: 7, slots: 2, root: false },
    { diskGiB: 2, retentionDays: 7, slots: 2, root: 'yes' },
    { diskGiB: 2, retentionDays: 7, slots: 2, free: -1 },
    { diskGiB: 2, retentionDays: 7, slots: 2, free: 0.5 },
    { diskGiB: 2, retentionDays: 7, slots: 2, free: 3 },
    [],
  ]) assert.equal(offerFromJson(json({ home: bad })), null, JSON.stringify(bad));
});

test('an offer carries home.shortRetentionDays, only as a whole number of days no longer than retentionDays', () => {
  const o = offer({ home: { diskGiB: 10, retentionDays: 7, shortRetentionDays: 1, slots: 6 } });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  for (const bad of [0, -1, 1.5, 8, '1']) {
    assert.equal(offerFromJson(json({ home: { diskGiB: 10, retentionDays: 7, shortRetentionDays: bad, slots: 6 } })), null, String(bad));
  }
});

test('xHandle is optional: a valid handle is kept, a malformed one is not an offer', () => {
  assert.equal(offerFromJson(offerToJson(offer()))!.xHandle, undefined);
  assert.equal(offerFromJson(offerToJson(offer({ xHandle: 'host_op1' })))!.xHandle, 'host_op1');
  for (const bad of ['@host_op1', 'has space', '', 'a'.repeat(16)]) assert.equal(offerFromJson(offerToJson(offer({ xHandle: bad }))), null, bad);
  assert.equal(offerFromJson(JSON.stringify({ ...JSON.parse(offerToJson(offer())), xHandle: 7 })), null);
});

test('an offer carries home.http, only as true: homes on that host have a public https name', () => {
  const o = offer({ home: { diskGiB: 10, retentionDays: 7, slots: 6, root: true, http: true } });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  const plain = offerFromJson(offerToJson(offer({ home: { diskGiB: 10, retentionDays: 7, slots: 6 } })))!.home!;
  assert.equal('http' in plain, false);
  for (const bad of [false, 'yes', 1]) {
    assert.equal(offerFromJson(json({ home: { diskGiB: 10, retentionDays: 7, slots: 6, http: bad } })), null, String(bad));
  }
});

test('an offer carries home.sleep whole, or is not an offer', () => {
  const o = offer({ home: { diskGiB: 10, retentionDays: 7, slots: 6, sleep: { hoursPerPaidHour: 12, places: 4 } } });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  for (const bad of [null, true, {}, { hoursPerPaidHour: 12 }, { hoursPerPaidHour: 0, places: 4 }, { hoursPerPaidHour: 12, places: 1.5 }]) {
    assert.equal(offerFromJson(json({ home: { diskGiB: 10, retentionDays: 7, slots: 6, sleep: bad } })), null, JSON.stringify(bad));
  }
});

test('an offer carries home.staticWeb, only as true', () => {
  const home = { diskGiB: 10, retentionDays: 7, slots: 6, http: true as const };
  const o = offer({ home: { ...home, staticWeb: true } });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  assert.equal('staticWeb' in offerFromJson(offerToJson(offer({ home })))!.home!, false);
  assert.equal(offerFromJson(json({ home: { ...home, staticWeb: 'yes' } })), null);
});

test('rattle round-trips, is absent when unset, and an unknown or repeated word is not an offer', () => {
  const o = offer({ rattle: ['run', 'prove'] });
  assert.deepEqual(offerFromJson(offerToJson(o)), o);
  assert.equal('rattle' in offerFromJson(json({}))!, false);
  for (const rattle of [[], ['certified'], ['run', 'run'], 'run', [1], null]) assert.equal(offerFromJson(json({ rattle })), null, JSON.stringify(rattle));
});

test('a job size round-trips, is absent when unset, and a malformed one is not an offer', () => {
  const o = offer({ job: { cpu: 4, memoryMiB: 4096 } });
  assert.deepEqual(offerFromJson(offerToJson(o))!.job, { cpu: 4, memoryMiB: 4096 });
  assert.equal('job' in offerFromJson(json({}))!, false);
  for (const job of [null, [], 4096, {}, { cpu: 4 }, { cpu: 0, memoryMiB: 4096 }, { cpu: 4, memoryMiB: 1.5 }]) assert.equal(offerFromJson(json({ job })), null, JSON.stringify(job));
});
