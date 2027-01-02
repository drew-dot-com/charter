import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { homeIdOf, HOME_IMAGES, isHomeImage, jobFromBody, MAX_RATTLE_BYTES } from '../jobs.js';
import { askDoor, askJson } from './ask.js';

/** The jobs that bodies ask for (jobs.rt, web_url.rt), beside src/jobs.ts. */

const skip = coreRunsHere();
const MANY = 50_000;

type Below = (n: number) => number;
const field = (it: Buffer | string): Buffer => { const b = Buffer.from(it as string); const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
const bytes = (below: Below, n: number): Buffer => Buffer.from(Array.from({ length: n }, () => below(256)));
/** A number of so many bits, as SSH writes it. */
function mpint(below: Below, bits: number, isOdd = true, zeros?: number): Buffer {
  const b = bytes(below, Math.ceil(bits / 8));
  const top = (bits - 1) % 8;
  b[0] = (b[0]! & ((1 << top) - 1)) | (1 << top);
  b[b.length - 1] = isOdd ? b.at(-1)! | 1 : b.at(-1)! & 0xfe;
  return Buffer.concat([Buffer.alloc(zeros ?? (top === 7 ? 1 : 0)), b]);
}
const line = (type: string, ...fields: Array<Buffer | string>): string => `${type} ${Buffer.concat([field(type), ...fields.map(field)]).toString('base64')}`;
const ed = (below: Below, n = 32): string => line('ssh-ed25519', bytes(below, n));
const rsa = (below: Below, e: Buffer = Buffer.from([1, 0, 1]), n: Buffer = mpint(below, 2048)): string => line('ssh-rsa', e, n);
const CURVES = [['256', 65], ['384', 97], ['521', 133]] as const;
const point = (below: Below, n: number, first = 4): Buffer => Buffer.concat([Buffer.from([first]), bytes(below, n - 1)]);
function ec(below: Below, k = below(3)): string {
  const [name, n] = CURVES[k]!;
  return line(`ecdsa-sha2-nistp${name}`, `nistp${name}`, point(below, n));
}
const SPACES = ['\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2000', '\u2005', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff'];
/** Those that Unicode or Rattle has for spaces, or nearly, and JavaScript's `trim` leaves. */
const NO_SPACES = ['\u0085', '\u200b', '\u180e', '\u001c', '\0'];

const HOSTS = [
  'a.example', 'a', 'A.Example', 'a..b', '.', '.a', 'a.', '1.2.3.4', '1.2.3.256', '256.1.1.1', '1.2.3', '1.2.3.4.5', '0x7f.1', '0x', '0xg', '09', '010', '1.2.3.08', '4294967295', '4294967296', 'a.1', 'a.1x', '1.2.3.4.', '..1',
  '[::1]', '[::]', '[1:2:3:4:5:6:7:8]', '[1:2:3:4:5:6:7::]', '[::1', '[::1]a', '[g::]', '[::ffff:1.2.3.4]', '[::1.2.3]', '[::1.2.3.04]', '[1::2::3]', '[]', '[fe80::1%25a]', '::1', '', 'a b', 'a%20b', 'a%2eb', 'a%zz', 'a%', '%41', '%00', '%31.2.3.4', 'a_b', '-a-',
  'a<b', 'a>b', 'a^b', 'a|b', 'a[b', 'a]b', 'a%5bb', 'a!$&\'()*+;=~`{}"b', 'a\x7fb', 'a\x01b', 'm\u00fcnchen.example', '%c3%bc.example', '%ff.example', '\u65e5\u672c.example', '\ud83d\ude00.example', '\ufffd.example', 'a\u0085.example', 'a\u3000b.example', '\ue000.example',
];
const pick = <T>(below: Below, all: readonly T[]): T => all[below(all.length)]!;
function url(below: Below): string {
  const place = pick(below, ['', '', '', '', 'u@', 'u:p@', '@', ':@', 'a@b@', '[@']) + pick(below, HOSTS) + pick(below, ['', '', '', '', ':', ':80', ':0', ':65535', ':65536', ':00080', ':8a', ':-1', ':99999999999999999999']);
  let out = pick(below, ['http', 'https', 'https', 'https', 'HTTPS', 'hTtP', 'ftp', 'file', 'data', 'javascript', 'httpss', '', ' http', '1http']) + pick(below, ['://', '://', '://', '://', '://', ':', ':/', ':///', ':\\\\', '//', '']) + place + pick(below, ['', '/', '/a/b', '?a=b', '#a', '\\a', '/a b', '/%', '/a@b:c', '/\u00fc', '?@', '#:x']);
  if (below(6) === 0) out = pick(below, [' ', '\t', '\x01', '\n', '\u00a0', '\0']) + out;
  if (below(6) === 0) out += pick(below, [' ', '\r\n', '\x1f', '\u2003']);
  if (below(8) === 0) { const all = [...out]; all.splice(below(all.length + 1), 0, pick(below, ['\t', '\n', '\r', ' '])); out = all.join(''); }
  return out;
}

const PATHS = ['src/a.rt', 'src/a.rs', 'src/a/b_1/C.rt', 'src/a/b/c/d/e/f/g.rt', 'specs/A.antt', 'proofs/B/C.antt', 'lemmas/d.antt'];
const BAD_PATHS = [
  'a.rt', 'src/a', 'src/a.antt', 'src/.rt', 'src//a.rt', '/src/a.rt', 'src/a.rt/', 'src/a/b/c/d/e/f/g/h.rt', 'src/../a.rt', 'src/a-b.rt', 'src/a.b.rt', 'specs/A.rt', 'Src/a.rt', 'src/a.RT', 'src/\u00e4.rt', 'src/a.rt\n', ' src/a.rt', 'build.rs', 'src\\a.rt',
  'lemmas/.antt', 'src/a b.rt', '__proto__', 'constructor', '', '1', 'src/', 'src',
];
const TEXTS = ['fn main() {}', '', '"\\\b\f\n\r\t\x01\x1f\x7f', '\u00e9\u2028\ud83d\ude00\ufeff', '</script>'];
type Files = Record<string, unknown>;
function files(below: Below): Files {
  const all: Files = {};
  const names = [pick(below, ['src/main.rt', 'src/main.rs']), ...Array.from({ length: below(5) }, () => pick(below, PATHS)), ...Array.from({ length: below(5) }, () => `src/${pick(below, ['Z', 'a', '_', '0'])}${below(99)}.rt`)];
  for (const name of names.sort(() => below(3) - 1)) all[name] = pick(below, TEXTS);
  return [...new Set(Object.keys(all).map((it) => it.toLowerCase()))].length === Object.keys(all).length ? all : { 'src/main.rt': 'x' };
}
/** A crate of so many bytes as JSON. */
function sized(below: Below, size: number): Files {
  const all: Files = { 'src/main.rt': '', 'src/a.rt': pick(below, TEXTS) };
  const left = size - Buffer.byteLength(JSON.stringify(all));
  const wide = below(3);
  all['src/main.rt'] = wide === 0 ? 'x'.repeat(left) : wide === 1 ? '\n'.repeat(left >> 1) + 'x'.repeat(left & 1) : '\u20ac'.repeat(Math.floor(left / 3)) + 'x'.repeat(left % 3);
  return all;
}

const home = (sshKeys: unknown, more: object = {}): object => ({ home: { sshKeys, ...more } });
const key = (below: Below): string => [ed, rsa, ec][below(3)]!(below);
/** What a body has wrong or right, and whether a job comes of it. `either`: the text says. */
const KINDS: Record<string, [is: boolean | 'either', make: (below: Below) => unknown]> = {
  'a fetch': [true, (b) => ({ urls: Array.from({ length: 1 + b(5) }, () => pick(b, ['https://a.example/x', 'http://b.example', 'HTTPS://a.example:8443/?q=1'])) })],
  'a fetch of any URL': ['either', (b) => ({ urls: [url(b)] })],
  'a fetch of no URL': [false, (b) => ({ urls: pick(b, [[], {}, 'https://a.example', null, 5, false]) })],
  'a fetch of six': [false, (b) => ({ urls: Array.from({ length: 6 + b(3) }, () => 'https://a.example') })],
  'a fetch with a comma': [false, (b) => ({ urls: ['https://a.example', `https://b.example/${b(99)},`] })],
  'a fetch of something else': [false, (b) => ({ urls: ['https://a.example', pick(b, [null, 5, ['https://a.example'], {}, true])] })],
  'a URL as long as it may be': [true, (b) => { const u = `https://a.example/${b(99)}`; return { urls: [u + pick(b, ['x', '\u20ac']).repeat(2000 - u.length)] }; }],
  'a URL as long, with pairs': ['either', (b) => { const u = `https://a.example/${b(2) ? 'xy' : 'x'}`; return { urls: [u + '\ud83d\ude00'.repeat(Math.ceil((2000 - u.length) / 2))] }; }],
  'a URL too long': [false, (b) => { const u = `https://a.example/${b(99)}`; return { urls: [u + 'x'.repeat(2001 - u.length)] }; }],
  'a script': [true, (b) => ({ python: { script: `print(${b(999)})${pick(b, TEXTS)}`, ...(b(4) ? {} : { more: 1 }) } })],
  'a blank script': [false, (b) => ({ python: { script: Array.from({ length: b(6) }, () => pick(b, SPACES)).join('') } })],
  'a script that is nearly blank': ['either', (b) => ({ python: { script: pick(b, SPACES) + pick(b, NO_SPACES) + pick(b, SPACES) } })],
  'a script with a NUL': [false, (b) => ({ python: { script: `x${'y'.repeat(b(9))}\0` } })],
  'the longest script': [true, (b) => { const c = pick(b, ['x', '\u00e9', '\u20ac', '\ud83d\ude00']); const n = Buffer.byteLength(c); return { python: { script: c.repeat(Math.floor(8192 / n)) + 'x'.repeat(8192 % n) } }; }],
  'a script too long': [false, (b) => { const c = pick(b, ['x', '\u00e9', '\u20ac', '\ud83d\ude00']); return { python: { script: c.repeat(Math.floor(8192 / Buffer.byteLength(c)) + 1) } }; }],
  'no script': [false, (b) => ({ python: pick(b, [null, [], 'print()', {}, { script: null }, { script: 5 }, { script: ['x'] }]) })],
  'a crate': [true, (b) => ({ rattle: { files: files(b), ...(b(2) ? { prove: b(2) === 1 } : {}) } })],
  'a crate of 64 files': [true, (b) => ({ rattle: { files: Object.fromEntries([['src/main.rs', ''], ...Array.from({ length: 63 }, (_, n) => [`src/f${(n * 7 + b(63) * 0) % 63}_.rt`, String(n)])]) } })],
  'a crate of 65 files': [false, () => ({ rattle: { files: Object.fromEntries([['src/main.rs', ''], ...Array.from({ length: 64 }, (_, n) => [`src/f${n}.rt`, ''])]) } })],
  'the largest crate': [true, (b) => ({ rattle: { files: sized(b, MAX_RATTLE_BYTES) } })],
  'a crate too large': [false, (b) => ({ rattle: { files: sized(b, MAX_RATTLE_BYTES + 1) } })],
  'a crate with another path': [false, (b) => ({ rattle: { files: { 'src/main.rt': 'x', [pick(b, BAD_PATHS)]: 'x' } } })],
  'a crate with no text': [false, (b) => ({ rattle: { files: { 'src/main.rt': pick(b, [null, 5, ['x'], {}, true]) } } })],
  'a crate with a NUL': [false, (b) => ({ rattle: { files: { 'src/main.rt': 'x', 'src/a.rt': `${b(9)}\0` } } })],
  'a crate with names that differ by capitals': [false, (b) => ({ rattle: { files: { 'src/main.rt': 'x', [pick(b, ['src/a.rt', 'src/B/a.rt'])]: 'x', 'src/A.rt': '', 'src/b/A.rt': '' } } })],
  'a crate with no root': [false, (b) => ({ rattle: { files: { [pick(b, ['src/a.rt', 'src/a/main.rt', 'src/Main.rt', 'specs/main.antt'])]: 'x' } } })],
  'a crate with two roots': [false, (b) => ({ rattle: { files: { ...files(b), 'src/main.rt': 'x', 'src/main.rs': 'y' } } })],
  'a crate of no files': [false, (b) => ({ rattle: pick(b, [null, [], {}, { files: {} }, { files: [] }, { files: 'x' }, { files: null }, { prove: true }]) })],
  'a crate with another member': [false, (b) => ({ rattle: { files: files(b), [pick(b, ['toml', 'args', 'Prove', '__proto__x', ''])]: 1 } })],
  'a crate with no yes or no': [false, (b) => ({ rattle: { files: files(b), prove: pick(b, [null, 1, 'true', [], {}]) } })],
  'a home': [true, (b) => home(Array.from({ length: 1 + b(8) }, () => key(b)), b(3) ? { image: pick(b, HOME_IMAGES) } : {})],
  'a home with one key in many forms': [true, (b) => {
    const [one, two] = [key(b), key(b)];
    const around = (it: string): string => Array.from({ length: b(4) }, () => pick(b, SPACES)).join('') + it + pick(b, ['', ' ', ' me@here', '  a  b', ` ${'~'.repeat(20)}`]) + Array.from({ length: b(4) }, () => pick(b, SPACES)).join('');
    return home([two, one, one, two, one].map(around));
  }],
  'a key with something that is no space': [false, (b) => home([b(2) ? pick(b, NO_SPACES) + ed(b) : ed(b) + pick(b, NO_SPACES)])],
  'a comment that is not plain': [false, (b) => home([`${ed(b)} a${pick(b, ['\u00e9', '\t', '\n', '\x7f', '\u2028', '\ud83d\ude00'])}b`])],
  'a key between other spaces': [false, (b) => home([ed(b).replace(' ', pick(b, ['  ', '\t', '', '\u00a0']))])],
  'the longest key': [true, (b) => { const k = ed(b); return home([`${k} ${'x'.repeat(1023 - k.length)}${' '.repeat(b(3))}`]); }],
  'a key too long': [false, (b) => { const k = ed(b); return home([`${k} ${'x'.repeat(1024 - k.length)}`]); }],
  'no keys, or nine': [false, (b) => home(b(2) ? [] : Array.from({ length: 9 }, () => ed(b)))],
  'keys that are no texts': [false, (b) => home(pick(b, [undefined, null, 'x', {}, [5], [null], [ed(b), {}], [[ed(b)]]]))],
  'a home of another image': [false, (b) => home([ed(b)], { image: pick(b, ['charter-job-fetch', 'charter-home ', '', null, 5, 'Charter-home']) })],
  'no home': [false, (b) => ({ home: pick(b, [null, [], 'x', 5, [ed(b)]]) })],
  'a key of another kind': [false, (b) => home([ed(b).replace('ssh-ed25519', pick(b, ['ssh-dss', 'ssh-rsa', 'SSH-ED25519', 'sk-ssh-ed25519@openssh.com', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp512']))])],
  'an ed25519 key of another length': [false, (b) => home([ed(b, pick(b, [0, 31, 33, 64]))])],
  'a key with more or less in it': [false, (b) => {
    const [type, blob] = key(b).split(' ') as [string, string];
    const raw = Buffer.from(blob, 'base64');
    return home([`${type} ${pick(b, [raw.subarray(0, raw.length - 1 - b(8)), Buffer.concat([raw, bytes(b, 1 + b(3))]), Buffer.concat([raw, field('x')]), Buffer.concat([raw, field('')]), raw.subarray(0, 4 + type.length)]).toString('base64')}`]);
  }],
  'base64 that is not as it is written': [false, (b) => {
    // Of 51 bytes there is no `=`, so one of 33 and 34 and 35 more is taken, which have two, one and none.
    const it = Buffer.concat([field('ssh-rsa'), field(Buffer.from([3])), field(mpint(b, 1024 + 8 * b(3)))]).toString('base64');
    const last = it.replace(/=+$/, '');
    const next = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const other = last.slice(0, -1) + next[(next.indexOf(last.at(-1)!) ^ 1)]!;
    return home([`ssh-rsa ${last === it ? `${it}=` : pick(b, [last, `${it}=`, other + it.slice(last.length), it.replaceAll('+', '-').replaceAll('/', '_').replace(/=$/, '')])}`]);
  }],
  'an RSA key at its limits': ['either', (b) => home([rsa(b, pick(b, [Buffer.from([]), Buffer.from([0]), Buffer.from([1]), Buffer.from([2]), Buffer.from([3]), Buffer.from([4]), Buffer.from([0, 1]), Buffer.from([0, 0, 3]), Buffer.from([0x83]), Buffer.from([0, 0x83])]), mpint(b, pick(b, [1023, 1024, 1025])))])],
  'an RSA key of 1023 bits': [false, (b) => home([rsa(b, undefined, mpint(b, 1023, true, b(3)))])],
  'an RSA key of 1024 bits': [true, (b) => home([rsa(b, Buffer.from([3]), mpint(b, 1024, true, 1))])],
  'an RSA key with padded mpints': [false, (b) => home([rsa(b, Buffer.concat([Buffer.alloc(1 + b(3)), Buffer.from([3])]), mpint(b, 1024, true, 1 + b(3)))])],
  'an RSA key below zero': [false, (b) => home([rsa(b, undefined, mpint(b, 1024 + 8 * b(9), true, 0))])],
  'an RSA key that is even': [false, (b) => home([rsa(b, undefined, mpint(b, 2048, false))])],
  'an RSA key with the exponent 1, 2 or 4': [false, (b) => home([rsa(b, Buffer.concat([Buffer.alloc(b(3)), Buffer.from([pick(b, [1, 2, 4])])]))])],
  'a point of another curve or form': [false, (b) => {
    const k = b(3);
    const [name, n] = CURVES[k]!;
    const [other, m] = CURVES[(k + 1) % 3]!;
    return home([pick(b, [line(`ecdsa-sha2-nistp${name}`, `nistp${other}`, point(b, n)), line(`ecdsa-sha2-nistp${name}`, `nistp${name}`, point(b, m)), line(`ecdsa-sha2-nistp${name}`, `nistp${name}`, point(b, n, 2 + b(2))), line(`ecdsa-sha2-nistp${name}`, `nistp${name}`, point(b, (n + 1) / 2, 2))])]);
  }],
  'two at once': [false, (b) => {
    const all: [string, unknown][] = [['urls', ['https://a.example']], ['python', { script: 'x' }], ['rattle', { files: { 'src/main.rt': 'x' } }], ['home', { sshKeys: [ed(b)] }]];
    const one = b(4);
    const two = (one + 1 + b(3)) % 4;
    return Object.fromEntries([all[one]!, [all[two]![0], b(2) ? all[two]![1] : null]]);
  }],
  'none': [false, (b) => pick(b, [{}, [], { offerId: 'x' }, { Urls: ['https://a.example'] }, { files: {} }, [{ urls: ['https://a.example'] }]])],
};

const jobOf = (body: any): unknown => {
  const job = jobFromBody(body);
  return job && [job.image, job.args, isHomeImage(job.image) ? homeIdOf(job.args.SSH_KEYS!.split('\n')) : null];
};

test('50,000 bodies, some right and some wrong in a known way: the same job, and the same home', { skip, timeout: 600_000 }, async (t) => {
  const below = seeded(9);
  const names = Object.keys(KINDS);
  const counts: Record<string, [yes: number, no: number]> = Object.fromEntries(names.map((name) => [name, [0, 0]]));
  const cases = Array.from({ length: MANY }, (_, n) => {
    const name = names[n % names.length]!;
    let text = JSON.stringify(KINDS[name]![1](below));
    // A member twice, of which the last counts.
    if (below(20) === 0 && text.startsWith('{"')) text = `{${/^\{("[^"]*":)/.exec(text)![1]}${pick(below, ['null', '5', '{}'])},${text.slice(1)}`;
    const theirs = jobOf(JSON.parse(text));
    counts[name]![theirs ? 0 : 1]++;
    if (KINDS[name]![0] !== 'either') assert.equal(theirs !== null, KINDS[name]![0], `${name}: ${text.slice(0, 300)}`);
    return { name, text, theirs };
  });
  const answers = (await askDoor(Array.from({ length: Math.ceil(MANY / 250) }, (_, k) => ({ op: 'j', bytes: Buffer.from(`[${cases.slice(k * 250, (k + 1) * 250).map(({ text }) => text).join(',')}]`) })), [], 300_000)).flatMap((it) => JSON.parse(it.bytes.toString()) as unknown[]);
  const faults = cases.flatMap(({ name, text, theirs }, n) => (JSON.stringify(answers[n]) === JSON.stringify(theirs) ? [] : [`${name}: ${text.slice(0, 300)}: ${JSON.stringify(answers[n])?.slice(0, 200)}, and there ${JSON.stringify(theirs).slice(0, 200)}`]));
  t.diagnostic(JSON.stringify(counts));
  assert.deepEqual([faults.length, [...new Set(faults)].slice(0, 25)], [0, []]);
  assert.equal(answers.length, MANY);
  for (const [name, [yes, no]] of Object.entries(counts)) assert.ok(yes + no >= 500 && (KINDS[name]![0] !== 'either' || (yes > 50 && no > 50)), name);
});

test('50,000 URLs, most of them odd: those that `new URL` takes', { skip }, async (t) => {
  const below = seeded(10);
  const all = Array.from({ length: MANY }, () => url(below)).filter((it) => !it.includes(','));
  const theirs = all.map((it) => jobFromBody({ urls: [it] }) !== null);
  const answers = (await askDoor(Array.from({ length: Math.ceil(all.length / 1000) }, (_, k) => ({ op: 'j', bytes: Buffer.from(JSON.stringify(all.slice(k * 1000, (k + 1) * 1000).map((it) => ({ urls: [it] })))) })))).flatMap((it) => JSON.parse(it.bytes.toString()) as unknown[]);
  const other = all.filter((_, n) => (answers[n] !== null) !== theirs[n]);
  t.diagnostic(`${theirs.filter((it) => it).length} are taken`);
  assert.deepEqual([other.length, [...new Set(other)].slice(0, 40)], [0, []]);
  assert.ok(theirs.filter((it) => it).length > 5000);
});

test('keys as people have them give one home, whatever their order and comment', { skip }, async () => {
  const below = seeded(3);
  const [one, two] = [ed(below), rsa(below)];
  const [first, second] = await askJson('j', [home([one, two]), home([`  ${two} laptop`, `${one} phone\n`, one])]) as [string, Record<string, string>, string][];
  assert.deepEqual(first, second);
  assert.equal(first![2], createHash('sha256').update([one, two].sort().join('\n')).digest('hex').slice(0, 16));
});

test('names in URLs that only the tables of Unicode can judge: the door takes them, and the host says no', { skip }, async () => {
  const taken = async (all: string[]): Promise<boolean[]> => (await askJson('j', all.map((it) => ({ urls: [it] }))) as unknown[]).map((it) => it !== null);
  const theirs = (all: string[]): boolean[] => all.map((it) => jobFromBody({ urls: [it] }) !== null);
  const real = ['http://xn--mnchen-3ya.example', 'https://m\u00fcnchen.example/a', 'http://a\u0301.example', 'http://\u65e5\u672c.example', 'http://a\u3002b', 'http://\ud83d\udca9.example'];
  assert.deepEqual([await taken(real), theirs(real)], [real.map(() => true), real.map(() => true)]);
  const odd = ['http://xn--a/', 'http://\u00ad/', 'http://a\u2024b', 'http://\u0378.example', 'http://\u0301a.example', 'http://a\uff0fb'];
  assert.deepEqual([await taken(odd), theirs(odd)], [odd.map(() => true), odd.map(() => false)]);
  // `new URL` makes each into an address. The door does so only with ASCII: it refuses one whose last part is a number and another part is not in ASCII, and takes the rest as names.
  const refused = ['http://\uff11\uff12\uff17.0.0.1', 'http://127\u30020.0.1', 'http://127.0.\u00ad0.1'];
  assert.deepEqual([await taken(refused), theirs(refused)], [refused.map(() => false), refused.map(() => true)]);
  const passed = ['http://8.8.8\uff0e8', 'http://127.0.0.\u00ad1', 'http://127.0.0.\uff11'];
  assert.deepEqual([await taken(passed), theirs(passed)], [passed.map(() => true), passed.map(() => true)]);
});
