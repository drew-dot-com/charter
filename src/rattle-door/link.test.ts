import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from 'node:punycode';
import { domainToUnicode } from 'node:url';
import { seeded } from '../door/test-core.js';
import { askJson } from './ask.js';
import { skip } from './made.js';

/** The link in a pitch as it is published (link.rt), beside `new URL`. */

/** What the TypeScript door makes of a text: the URL, 0 for none with `https`, or 1 for one with a user or a password. */
function theirs(text: string): string | number {
  let u: URL;
  try { u = new URL(text); } catch { return 0; }
  if (u.protocol !== 'https:') return 0;
  return u.username !== '' || u.password !== '' ? 1 : u.href;
}
async function compare(texts: string[]): Promise<Array<{ text: string; ours: string | number; theirs: string | number }>> {
  const ours: Array<string | number> = [];
  for (let at = 0; at < texts.length; at += 2000) {
    // A pitch with half of a pair is refused before its link is read (grants.test.ts), and a question can't have one: it goes as U+FFFD, which is what `new URL` makes of it.
    const got = await askJson('w', texts.slice(at, at + 2000).map((it) => Buffer.from(it).toString()));
    assert.ok(Array.isArray(got), `${at}: ${JSON.stringify(got)}`);
    ours.push(...got as Array<string | number>);
  }
  assert.equal(ours.length, texts.length);
  return texts.map((text, i) => ({ text, ours: ours[i]!, theirs: theirs(text) }));
}
const same = (all: Awaited<ReturnType<typeof compare>>): void => { const bad = all.filter((it) => it.ours !== it.theirs); assert.deepEqual(bad.slice(0, 30), [], `${bad.length} of ${all.length}`); };

const SCHEMES = ['https://', 'https:', 'https:/', 'https:///', 'https:\\\\', 'HTTPS://', 'hTtPs:\\/', 'ht\ntps://', ' https://', '\u0000\u001fhttps://', 'http://', '//', '', 'https', 'httpss://', 'https ://', 'file:', 'javascript:', '\u00a0https://'];
const USERS = ['', '@', ':@', 'a@', 'a:b@', ':b@', 'a@b@', '@@', '%@', '::@', ' @', '\t@', '\u00e9@'];
const PLACES = [
  'example.com', 'EXAMPLE.Com', 'a', 'a.', '.', '..', 'a..b', '', 'a b', 'a%20b', 'a%2eb', '%41.b', 'a%zz', 'a%', '1.2.3.4', '1.2.3', '0x7f.1', '010.1', '256.1.1.1', '1.2.3.4.5', '4294967295', '4294967296', 'a.1', 'a.0x', 'a.1x', '1.2.3.4.', '09', '[::1]', '[1::2]', '[::ffff:1.2.3.4]', '[1:2:3:4:5:6:7:8]', '[1:0:0:2:0:0:0:3]', '[::1', '::1', '[]', '[::1]a', '[g]',
  'a_b', '-a-', 'a!$&\'()*+;=~`{}"b', 'a<b', 'a>b', 'a^b', 'a|b', 'a[b', 'a]b', 'a\u007fb', 'a\u0001b', '%ff', '%00', 'a,b',
  'm\u00fcnchen.example', 'M\u00dcNCHEN.example', '%c3%bc.example', '\u65e5\u672c.example', '\u3042\u30a2.example', '\ud55c\uad6d.example', '\u0440\u0444.example', '\u0420\u0424.example', '\u03b1\u03b2\u03c2.example', 'stra\u00dfe.example', '\u0141\u00f3d\u017a.example', 'a\u4e00b-c.\u00e9',
  'xn--mnchen-3ya.example', 'XN--Mnchen-3ya.example', 'xn--a', 'xn--', 'xn--a.example', 'xn---', 'xn--abc-.example', 'xn----', 'xn--a-b-', 'xn--mnchen-3yaa.example', 'xn--\u00e9.example',
];
const PORTS = ['', ':', ':443', ':0443', ':80', ':0', ':65535', ':65536', ':99999999999', ':a', ':8 0', ':-1', ':8\t0', ':80:80'];
const RESTS = ['', '/', '\\', '?', '#', '?#', '/a/../b', '/a/./b/.', '/a/..', '/..', '/../../a', '/%2e%2E/a', '/a/%2e', '/.%2e/', '/...', '//a//', '/a\\b', '/a b', '/\u00e9\u{1f98a}', '/%zz%41%c3', '/"#<>?^`{}|', '/a?b?c#d#e', '/?"#<>\'`{} \u00e9', '/#"<>`{}\' \u00e9#', '/a\tb\nc\rd', '/a ', '/\u0001\u007f', '/;,&=+$!*\'()[]@:~', '/a?x\\y', '#a\\b', '/..a', '/a/..\\..\\b', '/a^b', '/.x/../b', '/a/.x/./b/.', '/a/.x/..\\b', '/.x/../\u00e9', '/.x/%2e', '/../.x/..', '/a/x./.y/../b'];

test('a link is kept as `new URL` writes it: each part beside the usual others, and 60,000 mixed ones', { skip }, async () => {
  const below = seeded(2026);
  const pick = <T>(all: readonly T[]): T => all[below(all.length)]!;
  const texts: string[] = [];
  for (const it of SCHEMES) for (const place of ['example.com', 'a@b', '']) texts.push(`${it}${place}/x`);
  for (const it of USERS) for (const place of ['example.com', '', '[::1']) texts.push(`https://${it}${place}`, `https://${it}${place}/@`);
  for (const it of PLACES) for (const port of ['', ':8', ':']) texts.push(`https://${it}${port}/`, `https://a@${it}${port}`);
  for (const it of PORTS) texts.push(`https://example.com${it}`, `https://[::1]${it}/a`, `https://1.2${it}?b`);
  for (const it of RESTS) texts.push(`https://example.com${it}`, `https://example.com:1${it} `);
  while (texts.length < 60_000) {
    let text = `${below(8) ? 'https://' : pick(SCHEMES)}${below(8) ? '' : pick(USERS)}${pick(PLACES)}${below(4) ? '' : pick(PORTS)}${pick(RESTS)}${below(3) ? '' : pick(RESTS)}`;
    // One character more, less or other.
    if (!below(3)) { const at = below(text.length + 1); text = text.slice(0, at) + pick(['', '/', '\\', ':', '@', '%', '.', '?', '#', ' ', '\u0000', '[', ']', '-', '\u00e9', '2e', 'x']) + text.slice(at + below(2)); }
    texts.push(text);
  }
  // A name into which a letter has come that this door doesn't know is refused, and nothing else differs.
  const known = new Set(PLACES.map((it) => { try { return domainToUnicode(new URL(`https://${it}`).hostname); } catch { return ''; } }).join(''));
  const isUnknown = ({ text, ours }: { text: string; ours: string | number }): boolean => {
    try { return ours === 0 && [...domainToUnicode(new URL(text).hostname)].some((c) => c > '\u007f' && !known.has(c)); } catch { return false; }
  };
  const all = await compare(texts);
  const others = all.filter((it) => !isUnknown(it));
  assert.ok(others.length > 59_950, String(others.length));
  same(others);
});

test('each letter that a name may have is written as `new URL` writes it, and any other is refused and never kept another way', { skip }, async (t) => {
  const texts: string[] = [];
  for (let n = 0x80; n < 0x30000; n++) if (n < 0xd800 || n > 0xdfff) texts.push(`https://a${String.fromCodePoint(n)}b.example/`);
  const all = await compare(texts);
  const differ = all.filter((it) => it.ours !== it.theirs);
  // Where the two differ this door says no. It never publishes a URL that the other would not.
  assert.deepEqual(differ.filter((it) => it.ours !== 0).slice(0, 20), []);
  t.diagnostic(`${all.filter((it) => it.theirs !== 0).length} letters are taken there, ${all.filter((it) => it.ours !== 0).length} here`);
  // The letters of the languages for which it was made.
  const words = ['münchen', 'ÉCOLE', 'łódź', 'ČESKÝ', 'россия', 'УКРАЇНА', 'ελλάδα', 'ΑΘΗΝΑ', '東京', 'ひらがな', 'カタカナ', '서울', 'tiếng'.normalize('NFC').replace('ế', 'e'), 'straße', 'mañana', 'şişli'];
  // Unicode says to leave these out of a name, and to write that ligature as two letters.
  for (const it of await compare(['https://a\u00adb.example/', 'https://a\u200bb.example/', 'https://\ufb01x.example/'])) assert.deepEqual([it.ours, typeof it.theirs], [0, 'string'], it.text);
  same(await compare([...words.map((it) => `https://${it}.example/`), ...words.map((it) => new URL(`https://${it}.example/`).href)]));
});

test('a name that is Punycode already is kept only if each of its letters is one that this door knows, as a control or a capital in it is no name', { skip }, async (t) => {
  const texts: string[] = [];
  for (let n = 0x80; n < 0x30000; n++) if (n < 0xd800 || n > 0xdfff) texts.push(`https://xn--${encode(`a${String.fromCodePoint(n)}b`)}.example/`);
  const all = await compare(texts);
  assert.deepEqual(all.filter((it) => it.ours !== it.theirs && it.ours !== 0).slice(0, 20), []);
  t.diagnostic(`${all.filter((it) => it.theirs !== 0).length} are taken there, ${all.filter((it) => it.ours !== 0).length} here`);
  same(await compare(['xn--a-ecp.ru', 'xn--e1afmkfd.xn--p1ai', 'xn--mnchen-3ya', 'xn--wgv71a119e.jp', 'xn--3e0b707e', 'xn--zca.example', 'xn--fa-hia.example'].map((it) => `https://${it}/`)));
});
