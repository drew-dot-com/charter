import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { FETCH_IMAGE, HOME_IMAGES, JOB_IMAGES, MAX_SCRIPT_BYTES, MAX_URLS, PYTHON_IMAGE, fetchJob, homeIdOf, homeJob, isScript, jobFromBody, normalizeSshKeys, pythonJob } from './jobs.js';

/** Build an `ecdsa-sha2-*` authorized_keys line from a raw uncompressed point. */
function ecdsaLine(type: string, curve: string, point: Buffer): string {
  const str = (s: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(s.length);
    return Buffer.concat([len, s]);
  };
  const blob = Buffer.concat([str(Buffer.from(type, 'utf8')), str(Buffer.from(curve, 'utf8')), str(point)]);
  return `${type} ${blob.toString('base64')}`;
}

/** The point at infinity for a curve: 0x04 followed by zeroes. OpenSSH refuses it as a public key. */
function infinityPoint(coordBytes: number): Buffer {
  return Buffer.concat([Buffer.from([4]), Buffer.alloc(coordBytes * 2)]);
}

test('the job images are the only ones a renter can ask for', () => {
  assert.deepEqual(JOB_IMAGES, ['charter-job-fetch', 'charter-job-python', 'charter-home', 'charter-hermes']);
  assert.deepEqual(fetchJob(['https://a.com', 'http://b.com/x?y=1']), { image: FETCH_IMAGE, args: { URLS: 'https://a.com,http://b.com/x?y=1' } });
  assert.deepEqual(pythonJob('print(1)'), { image: PYTHON_IMAGE, args: { SCRIPT: 'print(1)' } });
});

test('jobFromBody: { urls } is a fetch job of 1 to 5 http(s) URLs with no comma', () => {
  assert.deepEqual(jobFromBody({ urls: ['https://a.com'] }), fetchJob(['https://a.com']));
  const five = Array.from({ length: MAX_URLS }, (_, i) => `https://e${i}.com/`);
  assert.deepEqual(jobFromBody({ urls: five }), fetchJob(five));
  for (const [why, urls] of [
    ['empty', []],
    ['six', [...five, 'https://f.com']],
    ['not an array', 'https://a.com'],
    ['an object', { 0: 'https://a.com' }],
    ['ftp', ['ftp://a.com']],
    ['no scheme', ['a.com']],
    ['not a url', ['not a url']],
    ['a comma, which would split the job arg', ['https://a.com/x,y']],
    ['over 2000 chars', ['https://a.com/' + 'x'.repeat(2000)]],
    ['a number among them', ['https://a.com', 5]],
    ['null among them', ['https://a.com', null]],
    ['javascript', ['javascript:alert(1)']],
    ['data', ['data:text/html,hi']],
  ] as const) {
    assert.equal(jobFromBody({ urls }), null, why);
  }
});

test('jobFromBody: { python: { script } } is a python job of a non-blank script up to 8 KiB with no NUL', () => {
  assert.deepEqual(jobFromBody({ python: { script: 'print("hi")' } }), pythonJob('print("hi")'));
  const max = 'x'.repeat(MAX_SCRIPT_BYTES);
  assert.deepEqual(jobFromBody({ python: { script: max } }), pythonJob(max));
  for (const [why, python] of [
    ['blank', { script: '   \n' }],
    ['empty', { script: '' }],
    ['one byte over, counted in UTF-8', { script: 'é' + 'x'.repeat(MAX_SCRIPT_BYTES - 1) }],
    ['a NUL', { script: 'print(1)\0' }],
    ['not a string', { script: 5 }],
    ['no script', {}],
    ['python not an object', 'print(1)'],
    ['python null', null],
    ['python an array', [{ script: 'print(1)' }]],
  ] as const) {
    assert.equal(jobFromBody({ python: python as never }), null, why);
  }
  assert.equal(isScript('x'.repeat(MAX_SCRIPT_BYTES + 1)), false);
  assert.equal(isScript('ok'), true);
});

test('jobFromBody: neither or both job shapes is null, and other keys are ignored', () => {
  assert.equal(jobFromBody({}), null);
  assert.equal(jobFromBody({ urls: ['https://a.com'], python: { script: 'print(1)' } }), null, 'exactly one of the two');
  assert.equal(jobFromBody({ urls: undefined, python: undefined }), null);
  assert.deepEqual(jobFromBody({ urls: ['https://a.com'], python: undefined }), fetchJob(['https://a.com']));
  assert.deepEqual(jobFromBody({ offerId: 'x', urls: ['https://a.com'] } as { urls: string[] }), fetchJob(['https://a.com']));
  // A prototype-less or odd object is read by its own keys only.
  assert.equal(jobFromBody(Object.create(null) as Record<string, never>), null);
});

test('normalizeSshKeys: comment, order, CRLF and duplicates do not change the key set', () => {
  const a = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 edison@air\r\n';
  const b = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDCtBVyOV46sjBPKDsZiMKs2WR0L0rGeNmepwDNVTg7RgxGEf8SiPWAwf70LIDlKv3SQvaLu7qHLwldz706r6OKlAfuy7QkU5L29e2yx6gANxOWMadL6sX09CjOiinBurKi2x9D1BUlbwtvqbWBIT0Dp0rx7IZaUwpT/5Ix49ekdlxEc3rZy3VsaLuhHq00PPzZWwOdneen7qE2ukgxfINKPCYOgbtxytuMSM8+vBJmuSnzCuhpPN7I9vhdYnn79XMwWW+hJSvVlVYG9YaZIt3oumDHeC6BWb503Vq9psfeEKfTGMl/NPoMTcNn2UIESBlOWuue9IF/xhflpV3LA7lt x';
  const n1 = normalizeSshKeys([a, b, b]);
  const n2 = normalizeSshKeys([b.replace(' x', ''), a.trim()]);
  assert.deepEqual(n1, n2);
  assert.equal(n1!.length, 2);
  assert.equal(homeIdOf(n1!), homeIdOf(n2!));
  assert.match(homeIdOf(n1!), /^[0-9a-f]{16}$/);
});

test('normalizeSshKeys refuses what the box must not take', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1';
  const okBlob = Buffer.from(ok.split(' ')[1], 'base64');
  for (const [why, v] of [
    ['empty', []], ['nine', Array.from({ length: 9 }, (_, i) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ${i}`)],
    ['not an array', ok], ['a number', [5]], ['unknown type', ['ssh-dss AAAA']], ['a security-key type', ['sk-ssh-ed25519@openssh.com AAAAGnNr']],
    ['bad base64', ['ssh-ed25519 not*base64']], ['over 1024 bytes', ['ssh-rsa ' + 'A'.repeat(1100)]],
    ['a NUL', [ok + '\0']], ['a newline inside', ['ssh-ed25519 AAAA\nssh-ed25519 BBBB']],
    ['a payload that is not a key', ['ssh-ed25519 AAAA']],
    ['an ed25519 blob labelled ssh-rsa', ['ssh-rsa ' + ok.split(' ')[1]]],
    ['an ed25519 key field of 31 bytes', ['ssh-ed25519 ' + okBlob.subarray(0, -1).toString('base64')]],
    ['trailing bytes after a valid blob', ['ssh-ed25519 ' + Buffer.concat([okBlob, Buffer.alloc(4)]).toString('base64')]],
    ['an ecdsa key without its point', ['ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY=']],
    ['an ecdsa point at infinity (nistp256)', [ecdsaLine('ecdsa-sha2-nistp256', 'nistp256', infinityPoint(32))]],
    ['an ecdsa point at infinity (nistp384)', [ecdsaLine('ecdsa-sha2-nistp384', 'nistp384', infinityPoint(48))]],
    ['an ecdsa point at infinity (nistp521)', [ecdsaLine('ecdsa-sha2-nistp521', 'nistp521', infinityPoint(66))]],
    ['an ecdsa point off its curve (nistp256, x=1 y=1)', [ecdsaLine('ecdsa-sha2-nistp256', 'nistp256', Buffer.concat([Buffer.from([4]), Buffer.from([...Array(31).fill(0), 1]), Buffer.from([...Array(31).fill(0), 1])]))]],
    ['an rsa key whose modulus overruns the blob', ['ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC0' + 'A'.repeat(300) + '=']],
    ['non-canonical base64', ['ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBF+CAy9Z6QJzu5RqzP9Y4hhFh4cby6MD6swGe2ZQr4E5UIipp5grixWtBmUVGD52C+zDUZ/6daXiRMfpQU5KZ+B=']],
  ] as const) assert.equal(normalizeSshKeys(v as unknown), null, why);
});

test('normalizeSshKeys takes ecdsa-sha2-nistp256', () => {
  const k = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBF+CAy9Z6QJzu5RqzP9Y4hhFh4cby6MD6swGe2ZQr4E5UIipp5grixWtBmUVGD52C+zDUZ/6daXiRMfpQU5KZ+A=';
  assert.deepEqual(normalizeSshKeys([k + ' me']), [k]);
});

test('normalizeSshKeys takes real rsa, ecdsa-sha2-nistp384 and ecdsa-sha2-nistp521 keys', () => {
  const rsa = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDCtBVyOV46sjBPKDsZiMKs2WR0L0rGeNmepwDNVTg7RgxGEf8SiPWAwf70LIDlKv3SQvaLu7qHLwldz706r6OKlAfuy7QkU5L29e2yx6gANxOWMadL6sX09CjOiinBurKi2x9D1BUlbwtvqbWBIT0Dp0rx7IZaUwpT/5Ix49ekdlxEc3rZy3VsaLuhHq00PPzZWwOdneen7qE2ukgxfINKPCYOgbtxytuMSM8+vBJmuSnzCuhpPN7I9vhdYnn79XMwWW+hJSvVlVYG9YaZIt3oumDHeC6BWb503Vq9psfeEKfTGMl/NPoMTcNn2UIESBlOWuue9IF/xhflpV3LA7lt';
  const p384 = 'ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBE0cUiGKe/IOR7K0Tff0pA8AbOTG1xVataElpNj3rIx2lzw2u438vRYcOh+fF5jZOp7oqkuyJONwf7LEQCfpoW0icmqZmDm89A6G+z8aeMoQqwPlA5hVcJXJkvkYfoE5lw==';
  const p521 = 'ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBAAd3wdnuRmtUS5tbmScTzRdgb4+wHlkTW4CQNw9DThuBO6RsCdRSAVHh0Wh8vaUdDjlcOIUHQ5PPcXjQQoHfR2ijAHln8mxd0xb5rczMKsYseMmhtMKHiZ93iMT13zbCtN04FrcZe5+l4V0pBJ7i6xOcYJuw83aBGtJdnAy3b/u8vdM9g==';
  assert.deepEqual(normalizeSshKeys([rsa]), [rsa]);
  assert.deepEqual(normalizeSshKeys([p384]), [p384]);
  assert.deepEqual(normalizeSshKeys([p521]), [p521]);
});

test('jobFromBody: { home: { sshKeys } } is a home job and excludes the other two', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 c';
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok] } }), homeJob(normalizeSshKeys([ok])!));
  assert.equal(jobFromBody({ home: { sshKeys: [ok] }, urls: ['https://a.com'] }), null);
  assert.equal(jobFromBody({ home: { sshKeys: [] } }), null);
  assert.equal(jobFromBody({ home: 'x' }), null);
});

test('jobFromBody: home.image picks the hermes image, defaults to the home, and refuses anything else', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 c';
  const keys = normalizeSshKeys([ok])!;
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok], image: 'charter-hermes' } }), { image: 'charter-hermes', args: { SSH_KEYS: keys.join('\n') } });
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok] } }), homeJob(keys));
  assert.equal(jobFromBody({ home: { sshKeys: [ok] } })!.image, 'charter-home');
  for (const image of ['charter-job-python', '', 5, null, 'charter-hermes ']) {
    assert.equal(jobFromBody({ home: { sshKeys: [ok], image } }), null, String(image));
  }
  assert.deepEqual(HOME_IMAGES, ['charter-home', 'charter-hermes']);
});
