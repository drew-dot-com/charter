// The door's calls to hosts, facilitators and the RPC (rattle/door/src/way_out.rt), through Caddy with deploy/door-rattle/Caddyfile.out: which addresses may be called, that the one that was
// looked at is the one that is called, and what is said when it is not known whether the other side acted.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer, isIP, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer as createTlsServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { normalizeHostUrl } from '../door/hosts.js';
import { blockAddresses, blockedAddress } from '../door/safe-fetch.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { caddy, freePort, SLACK } from '../rattle-base/serve.js';
import { askDoor, askJson } from './ask.js';
import { quickly } from './in-time.js';
import { answer, nameServer, type Asked, type Said } from './names-server.js';
import { DOOR_PROGRAM, folder, ran, stopFirst } from './programs.js';

const skip = coreRunsHere();
/** The Rattle server has it. Another machine may not. */
const noStrace = skip || (process.env.PATH?.split(':').some((at) => existsSync(join(at, 'strace'))) ? false : 'there is no strace in PATH');
const noCaddy = skip || (caddy() ? false : 'there is no caddy in PATH or CADDY');
const CONFIG = fileURLToPath(new URL('../../deploy/door-rattle/Caddyfile.out', import.meta.url));
const SECRET = 'KEY-0a1b2c3d';

// ---- Which addresses, and which URLs

const LISTED = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4',
  '240.0.0.0/4', '::/96', '::ffff:0:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/32', '2001:db8::/32', '2002::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
];
const OWN = ['203.0.114.7', ' 2a01:4f9:c010::/48 ', '8.8.4.0/23', '::ffff:9.9.9.0/120', '2620:fe::9'];

const bits = (ip: string): bigint => {
  if (!ip.includes(':')) return ip.split('.').reduce((sum, it) => sum * 256n + BigInt(it), 0n);
  const [first = '', last] = ip.split('::');
  const words = (part?: string): string[] => (part ? part.split(':') : []);
  const [a, b] = [words(first), words(last)];
  return [...a, ...Array<string>(8 - a.length - b.length).fill('0'), ...b].reduce((sum, it) => sum * 65536n + BigInt(`0x${it}`), 0n);
};
const v4 = (n: bigint): string => [24n, 16n, 8n, 0n].map((at) => (n >> at) & 255n).join('.');
const v6 = (n: bigint): string => Array.from({ length: 8 }, (_, i) => ((n >> BigInt(112 - 16 * i)) & 65535n).toString(16)).join(':');

/** The first and the last address of each net, those beside it, and for IPv4 the same inside IPv6, in each way that there is. */
function edges(): string[] {
  const out: string[] = [];
  for (const net of [...LISTED, '203.0.114.7/32', '2a01:4f9:c010::/48', '8.8.4.0/23', '9.9.9.0/24', '2620:fe::9/128']) {
    const [ip, length] = net.split('/') as [string, string];
    const [size, write] = ip.includes(':') ? [128n, v6] as const : [32n, v4] as const;
    const first = bits(ip);
    const last = first + (1n << (size - BigInt(length))) - 1n;
    for (const it of [first - 1n, first, first + 1n, last - 1n, last, last + 1n]) {
      if (it < 0n || it >= 1n << size) continue;
      out.push(write(it));
      if (size === 32n) out.push(`::ffff:${v4(it)}`, v6(it + 0xffff_0000_0000n), v6(it), v6(it + 0xffff_0000_0000_0000n), v6((0x64ff9bn << 96n) + it), v6((0x2002n << 112n) + (it << 80n)));
    }
  }
  return out;
}

test('is_allowed says of an address what blockedAddress does, at the edges of each net and for 20,000 others', { skip }, async () => {
  const below = seeded(20261227);
  const word = (): bigint => BigInt(below(65536));
  const ips = edges();
  const nets = [...LISTED, '203.0.114.0/24', '8.8.4.0/23', '2a01:4f9:c010::/48', '::ffff:0:0/96'].map((it) => it.split('/') as [string, string]);
  while (ips.length < 20_000 + 700) {
    const kind = below(4);
    if (kind === 0) ips.push(v4(word() * 65536n + word()));
    else if (kind === 1) ips.push(v6(Array.from({ length: 8 }, word).reduce((sum, it) => sum * 65536n + it, 0n)));
    else {
      // One bit away from a net, or in it.
      const [ip, length] = nets[below(nets.length)]!;
      const [size, write] = ip.includes(':') ? [128, v6] as const : [32, v4] as const;
      const tail = Array.from({ length: 8 }, word).reduce((sum, it) => sum * 65536n + it, 0n) & ((1n << BigInt(size - Number(length))) - 1n);
      ips.push(write((bits(ip) + tail) ^ (kind === 2 ? 0n : 1n << BigInt(size - 1 - below(Math.min(size, Number(length) + 4))))));
    }
  }
  const odd = ['', 'not-an-ip', '1.2.3', '1.2.3.4.5', '01.2.3.4', '256.1.1.1', ' 8.8.8.8', '8.8.8.8:1', '[2606:4700::1111]', '1::2::3', ':::', '8.8.8.8/32', '0x8.8.8.8'];
  const compare = async (own: string[]): Promise<number> => {
    const all = [...ips, ...odd];
    const got = await askDoor(all.map((ip) => ({ op: 'n', bytes: Buffer.from(JSON.stringify([ip, own])) })));
    all.forEach((ip, i) => assert.deepEqual([ip, got[i]!.ok, got[i]!.bytes.toString()], [ip, true, String(!blockedAddress(ip))]));
    return all.filter((ip) => !blockedAddress(ip)).length;
  };
  const allowed = await compare([]);
  assert.ok(allowed > 5_000 && allowed < ips.length - 5_000, String(allowed));
  // From here on in this process: `blockAddresses` can't be undone.
  blockAddresses(OWN);
  assert.ok((await compare(OWN)) < allowed);
  // What `blockAddresses` throws for is refused.
  for (const entry of ['nonsense', '', '203.0.114.0/33', '2a01:4f9::/129', '203.0.114.0/24/1', '203.0.114.0/', '203.0.114.0/+8', '203.0.114.0/0008', '1.2.3/8', '/8']) {
    assert.throws(() => blockAddresses([entry]), entry);
    assert.deepEqual(await askJson('n', ['8.8.8.8', [entry]]), { bad: 'own' }, entry);
  }
});

const URLS = [
  'http://host.example', 'https://user:pw@host.example', 'https://user@host.example', 'https://host.example/?a=1', 'https://host.example/#top', 'https://host.example?', 'https://host.example#', 'https://127.0.0.1', 'https://127.8.9.10:8443',
  'https://localhost', 'https://localhost.', 'https://localhost..', 'https://foo.localhost', 'https://foo.localhost.', 'https://foo.localhost..', 'https://FOO.LocalHost', 'https://intranet', 'https://10.1.2.3', 'https://172.18.0.2',
  'https://192.168.1.1', 'https://169.254.169.254', 'https://0.0.0.0', 'https://2130706433', 'https://[::1]', 'https://[::]', 'https://[fc00::1]', 'https://[fe80::1]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:ac12:2]', 'not a url', '',
  'https://host.example.com/charter', 'https://host.example.com/v1/offer', 'https://Host.Example.COM/', 'https://host.example.com:8443//', 'https://host.example.com:443', 'https://8.8.8.8', 'https://172.32.0.1',
  // Addresses in other forms.
  'https://134744072', 'https://0x08080808', 'https://0x8.0x8.0x8.0x8', 'https://010.8.8.8', 'https://8.8.2056', 'https://8.526344', 'https://8.8.8.8.', 'https://8.8.8.8..', 'https://8.8.8.256', 'https://256.8.8.8', 'https://8.8.8.8.8', 'https://4294967295',
  'https://4294967296', 'https://99999999999999999999999999', 'https://0x', 'https://0x.8.8.8', 'https://8.8.8.0x', 'https://8.8.8.08', 'https://a.8', 'https://a.b.0x1f', 'https://a.b.0xg', 'https://1.2.3.4a', 'https://8..8.8', 'https://.8.8.8', 'https://8.8.8.%38',
  'https://[2606:4700:4700::1111]', 'https://[2606:4700:4700:0:0:0:0:1111]:8443', 'https://[2606:0:0:1:0:0:0:1]', 'https://[2606:0:1:0:1:0:1:0]', 'https://[2606:1:2:3:4:5:6::]', 'https://[2606:0:0:0:1::]', 'https://[2606::8.8.8.8]', 'https://[::ffff:8.8.8.8]', 'https://[::FFFF:808:808]',
  'https://[2606:4700::1111', 'https://2606:4700::1111', 'https://[2606:4700::1111]a', 'https://[2606:4700::1111%25eth0]', 'https://[8.8.8.8]', 'https://[]', 'https://[2606::08.8.8.8]', 'https://[2606:00001::1]', 'https://[1:2:3:4:5:6:7:8:9]', 'https://[1:2:3:4:5:6:7::8]', 'https://[1::2:3:4:5:6:7:8]',
  // What a URL may have around and in it.
  ' https://a.example ', '\u0000https://a.example\u001f', 'ht\ntps://a.ex\tample\r', 'HTTPS://a.example', 'https:a.example', 'https:/a.example', 'https:///a.example', 'https:\\\\a.example\\', 'https:/\\/a.example/\\/', '//a.example', 'https//a.example', 'https :a.example', 'https:', 'https://', 'https:///',
  'https://@a.example', 'https://:@a.example', 'https://@@a.example', 'https://::@a.example', 'https://a@b@c.example', 'https://@', 'https://a.example@', 'https://a.example\\@b.example', 'https://a.example/@b',
  'https://a.example:', 'https://a.example:/', 'https://a.example:0', 'https://a.example:0443', 'https://a.example:00000000000000008443', 'https://a.example:65535', 'https://a.example:65536', 'https://a.example:99999999999999999999', 'https://a.example:-1', 'https://a.example:8 ', 'https://a.example:8x', 'https://a.example:1:2', 'https://:8443',
  'https://a.example/.', 'https://a.example/..', 'https://a.example/x/..', 'https://a.example/x/../', 'https://a.example/x/%2e%2E/', 'https://a.example/%2e', 'https://a.example/.%2e/x/..', 'https://a.example/x/y/../..', 'https://a.example/x/y/..', 'https://a.example//x/..', 'https://a.example/...', 'https://a.example/%2f', 'https://a.example/ ', 'https://a.example/ /',
  'https://%61.example', 'https://a%2Eexample', 'https://a%2f.example', 'https://a%.example', 'https://a%4.example', 'https://a%00.example', 'https://a b.example', 'https://a_b.example', 'https://-a-.example', "https://a!$&'()*+,;=b.example", 'https://a"b.example', 'https://a`b{c}~.example', 'https://a|b.example', 'https://a^b.example', 'https://a<b.example',
  'https://a..example', 'https://.a.example', 'https://a.example.', 'https://a.example..', 'https://.', 'https://..', `https://${'a'.repeat(64)}.example`, `https://${'a.'.repeat(200)}example`, `https://${'a'.repeat(2032)}.example`, `https://${'a'.repeat(2033)}.example`, `https://a.example${'/'.repeat(2031)}`, `https://a.example${'/'.repeat(2032)}`,
  // An address of the operator.
  'https://203.0.114.7', 'https://203.0.114.8', 'https://[2a01:4f9:c010:1::5]',
];

test('host_url gives what normalizeHostUrl does, for every known case and 20,000 made of the same parts', { skip }, async () => {
  blockAddresses(OWN);
  const below = seeded(4);
  const pick = <T>(all: readonly T[]): T => all[below(all.length)]!;
  const SCHEMES = ['https://', 'https://', 'https://', 'https://', 'https://', 'HTTPS://', 'https:', 'https:/', 'https:\\\\', ' https://', 'http://', 'ftp://', 'https:///'];
  const USERS = ['', '', '', '', '', '', '', '@', ':@', 'a@', 'a:b@', '@@', ':a@'];
  const LABELS = ['a', 'B', 'host', 'example', 'com', 'localhost', '', '8', '08', '0x8', '0X1f', '0x', '255', '256', '65535', '%61', '%2e', '%38', '%', '%zz', '-', '_', 'a b', '\t', '*', '9a', 'xn--a', '1e3'];
  const SIXES = ['::1', '2606::1', '2606:4700:4700::1111', '1:0:0:2:0:0:0:3', '2606:1:2:3:4:5:6:0', '2606::1.2.3.4', '::ffff:8.8.8.8', '2606::00ab', '2606:AB::', '::', '1:2:3', '2606::g', '2606::1:', '12345::'];
  const PORTS = ['', '', '', '', ':', ':443', ':8443', ':0', ':00080', ':65535', ':65536', ':a', ':8a', ':4 3'];
  const PATHS = ['', '', '', '/', '//', '\\', '/.', '/..', '/a/..', '/a', '/a/../b', '/%2e/', '/%2E%2e/', '/./', '/a/b/../../', '?', '#', '/?a', '/ ', '\n', ' '];
  const name = (): string => {
    const it = Array.from({ length: 1 + below(5) }, () => pick(LABELS)).join('.');
    return below(4) === 0 ? it : `${it}.${pick(['example', 'com', '8', '8.8'])}`;
  };
  const urls = [...URLS];
  while (urls.length < 20_000 + URLS.length) urls.push(`${pick(SCHEMES)}${pick(USERS)}${below(5) === 0 ? `[${pick(SIXES)}]` : name()}${pick(PORTS)}${pick(PATHS)}`);
  const got = await askDoor(urls.map((url) => ({ op: 'h', bytes: Buffer.from(JSON.stringify([url, OWN])) })));
  let taken = 0;
  urls.forEach((url, i) => {
    const [here, there] = [JSON.parse(got[i]!.bytes.toString()) as string | null, normalizeHostUrl(url)];
    // Below.
    if (/xn--/i.test(url) && there === null) return;
    assert.deepEqual([url, here], [url, there]);
    if (there !== null) taken++;
  });
  assert.ok(taken > 1_500, String(taken));
});

// rattle/README.md, "Where a host's URL differs".
test('host_url refuses what is not ASCII, and takes a name in xn-- that stands for nothing', { skip }, async () => {
  for (const [url, there, here] of [
    ['https://b\u00fccher.example', 'https://xn--bcher-kva.example', null],
    ['https://a\u3002example', 'https://a.example', null],
    ['https://xn--bcher-kva.example', 'https://xn--bcher-kva.example', 'https://xn--bcher-kva.example'],
    ['https://xn--a.example', null, 'https://xn--a.example'],
  ] as const) {
    assert.deepEqual([url, normalizeHostUrl(url), await askJson('h', [url, []])], [url, there, here]);
  }
});

// ---- Looking a name up

const TEST_HOSTS = ['--test-hosts', '127.0.0.0/8'];
/** No Caddy is there: these are for questions that go to nobody else. */
const NO_PORTS = ['1,1,1,1', ''];
const lookUp = (at: string, name: string, ms = 3_000): Promise<unknown> => askJson('r', [name, ms], [...NO_PORTS, '--test-names', at]);

test('a name gives every A and AAAA address that it has, also through aliases, and over TCP when the answer was cut', { skip }, async (t) => {
  const many = Array.from({ length: 200 }, (_, i) => `9.9.${i >> 8}.${i & 255}`);
  const names: Record<string, (asked: Asked) => Said> = {
    'both.example': () => ({ addresses: ['1.2.3.4', '5.6.7.8', '2606:4700::1', '2606:4700::2'] }),
    'four.example': () => ({ addresses: ['1.2.3.4'] }),
    'six.example': () => ({ addresses: ['2606:4700::1'] }),
    'alias.example': () => ({ aliases: [['alias.example', 'b.example'], ['b.example', 'c.example']], owner: 'c.example', addresses: ['1.1.1.1'] }),
    // Records of a name that nobody asked for, and that no alias leads to.
    'other.example': () => ({ owner: 'evil.example', addresses: ['6.6.6.6'] }),
    'many.example': ({ isTcp }) => (isTcp ? { addresses: many } : { isCut: true }),
    'none.example': () => ({ code: 3 }),
    'empty.example': () => ({}),
    'broken.example': () => ({ code: 2 }),
    // Some servers can't say anything of AAAA.
    'half.example': ({ type }) => (type === 'A' ? { addresses: ['1.2.3.4'] } : { code: 2 }),
  };
  const { at, asked } = await nameServer(t, (it) => names[it.name]!(it));
  const want: Record<string, unknown> = {
    'both.example': ['1.2.3.4', '5.6.7.8', '2606:4700::1', '2606:4700::2'], 'four.example': ['1.2.3.4'], 'six.example': ['2606:4700::1'], 'alias.example': ['1.1.1.1'], 'other.example': { bad: 'NoAddress' },
    'many.example': many, 'none.example': { bad: 'NoAddress' }, 'empty.example': { bad: 'NoAddress' }, 'broken.example': { bad: 'NoAddress' }, 'half.example': ['1.2.3.4'],
  };
  for (const [name, addresses] of Object.entries(want)) assert.deepEqual([name, await lookUp(at, name)], [name, addresses]);
  // What a server knows for sure is asked once, for each kind. Where it can't tell, it is asked again.
  assert.deepEqual(['none.example', 'empty.example', 'broken.example'].map((name) => asked.filter((it) => it.name === name).length), [2, 2, 6]);
  for (const name of ['', '.', 'a..example', `${'a'.repeat(64)}.example`, 'a.'.repeat(130)]) assert.deepEqual([name, await lookUp(at, name)], [name, { bad: 'NoAddress' }]);
});

test('an answer to another question is passed over, and one that is not in form gives no address and does not hang', { skip }, async (t) => {
  const right = (asked: Asked): Buffer => answer(asked, { addresses: ['1.2.3.4'] });
  const changed = (asked: Asked, change: (it: Buffer) => void): Buffer => {
    const it = answer(asked, { addresses: ['6.6.6.6'] });
    change(it);
    return it;
  };
  const pointer = (asked: Asked, to: number): Buffer => {
    const head = Buffer.from(asked.message);
    head.writeUInt16BE(0x8180, 2);
    head.writeUInt16BE(1, 6);
    return Buffer.concat([head, Buffer.from([0xc0 | (to >> 8), to & 255, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 6, 6, 6, 6])]);
  };
  const names: Record<string, (asked: Asked) => Said> = {
    'id.example': (asked) => ({ raw: [changed(asked, (it) => it.writeUInt16BE(asked.id ^ 1, 0)), right(asked)] }),
    'name.example': (asked) => ({ raw: [changed(asked, (it) => { it[13] = 0x7a; }), right(asked)] }),
    'question.example': (asked) => ({ raw: [changed(asked, (it) => it.writeUInt16BE(0x100, 2)), right(asked)] }),
    // To itself, to the end, and back and forth.
    'loop.example': (asked) => ({ raw: [pointer(asked, asked.message.length)] }),
    'far.example': (asked) => ({ raw: [pointer(asked, 16_383)] }),
    'circle.example': (asked) => ({ aliases: [[asked.name, 'b.example'], ['b.example', asked.name]] }),
    // The other kind is answered in full, with none: it has no record to cut.
    'short.example': (asked) => (asked.type === 'A' ? { raw: [right(asked).subarray(0, -2)] } : {}),
    'counts.example': (asked) => ({ raw: [changed(asked, (it) => it.writeUInt16BE(65_535, 6))] }),
  };
  const { at } = await nameServer(t, (asked) => names[asked.name]!(asked));
  for (const name of ['id.example', 'name.example', 'question.example']) assert.deepEqual([name, await lookUp(at, name)], [name, ['1.2.3.4']]);
  for (const name of ['loop.example', 'far.example', 'circle.example', 'short.example', 'counts.example']) {
    const { ms } = await quickly(2_000, async () => {
      const from = performance.now();
      assert.deepEqual([name, await lookUp(at, name)], [name, { bad: 'NoAddress' }]);
      return { ms: performance.now() - from };
    });
    assert.ok(ms < 2_000, `${name}: ${ms} ms`);
  }
});

test('a question that got lost is asked again within the time, and one that nobody answers ends with it', { skip }, async (t) => {
  let lost = 0;
  const { at, asked } = await nameServer(t, ({ name }) => (name === 'lost.example' && lost++ >= 2 ? { addresses: ['1.2.3.4'] } : 'silent'));
  assert.deepEqual(await lookUp(at, 'lost.example', 3_000), ['1.2.3.4']);
  const from = performance.now();
  assert.deepEqual(await lookUp(at, 'silent.example', 900), { bad: 'Late' });
  const took = performance.now() - from;
  assert.ok(took >= 890 && took < 900 + SLACK, String(took));
  assert.equal(asked.filter((it) => it.name === 'silent.example').length, 6);
  // A TCP connection that says nothing is in the same time.
  const cut = await nameServer(t, ({ isTcp }) => (isTcp ? 'silent' : { isCut: true }));
  const start = performance.now();
  assert.deepEqual(await lookUp(cut.at, 'cut.example', 900), { bad: 'Late' });
  assert.ok(performance.now() - start < 900 + SLACK);
});

test('each question has an id and a port that the last one does not tell', { skip }, async (t) => {
  const { at, asked } = await nameServer(t, () => ({ addresses: ['1.2.3.4'] }));
  await askDoor(Array.from({ length: 100 }, () => ({ op: 'r', bytes: Buffer.from('["a.example",3000]') })), [...NO_PORTS, '--test-names', at]);
  assert.equal(asked.length, 200);
  const steps = (all: number[]): Set<number> => new Set(all.slice(1).map((it, i) => it - all[i]!));
  assert.ok(new Set(asked.map((it) => it.id)).size > 190);
  assert.ok(steps(asked.map((it) => it.id)).size > 180);
  const ports = asked.filter((_, i) => i % 2 === 0).map((it) => it.from);
  assert.ok(new Set(ports).size > 80 && steps(ports).size > 80, String(new Set(ports).size));
});

test('with no option it asks the server that /etc/resolv.conf names', { skip: noStrace }, async (t) => {
  const server = /^nameserver\s+(\S+)/m.exec(readFileSync('/etc/resolv.conf', 'utf8'))?.[1];
  assert.ok(server && isIP(server), 'this machine has a name service');
  const log = join(folder(t), 'log');
  // The name is one that no server knows (RFC 6761).
  const child = spawn('strace', ['-f', '-e', 'trace=openat,open,connect', '-o', log, DOOR_PROGRAM, 'ask', ...NO_PORTS], { stdio: ['pipe', 'ignore', 'inherit'] });
  const question = Buffer.from('["charter.invalid",500]');
  child.stdin.end(Buffer.concat([Buffer.from('r'), Buffer.from(Uint32Array.of(question.length).buffer), question]));
  const [status] = (await once(child, 'close')) as [number];
  assert.equal(status, 0);
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, /"\/etc\/resolv\.conf"/);
  assert.ok(calls.split('\n').some((it) => it.includes('connect(') && it.includes('htons(53)') && it.includes(`"${server}"`)), calls);
});

// ---- Through Caddy

interface Heard {
  line: string;
  headers: string[];
  body: string;
}
type Act = (req: IncomingMessage, res: ServerResponse, body: string) => void;

/** One certificate for all of these names, which signed itself. */
function certificate(t: TestContext, names: string[]): { key: Buffer; cert: Buffer; file: string } {
  const at = folder(t);
  const [key, cert] = [join(at, 'key.pem'), join(at, 'certificate.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=${names.map((it) => `${isIP(it) ? 'IP' : 'DNS'}:${it}`).join(',')}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert), file: cert };
}

/** A host with this certificate. */
async function host(t: TestContext, { key, cert }: { key: Buffer; cert: Buffer }, act: Act, at = '127.0.0.1', port = 0): Promise<{ port: number; heard: Heard[]; connections: () => number }> {
  const heard: Heard[] = [];
  let connections = 0;
  const server = createHttpsServer({ key, cert }, (req, res) => {
    const parts: Buffer[] = [];
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('data', (part: Buffer) => parts.push(part)).on('end', () => {
      const body = Buffer.concat(parts).toString();
      heard.push({ line: `${req.method} ${req.url}`, headers: req.rawHeaders, body });
      act(req, res, body);
    });
  });
  server.on('connection', () => { connections++; });
  server.on('tlsClientError', () => {});
  server.listen(port, at);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, heard, connections: () => connections };
}

interface Out {
  /** The first arguments of `charter-door ask`. */
  ports: string;
  log: () => string;
  home: string;
  stop: () => Promise<void>;
}

/** Caddy with the committed file, or another, on free ports. */
async function wayOut(t: TestContext, env: Record<string, string>, config = CONFIG): Promise<Out> {
  const ports = [await freePort(), await freePort(), await freePort(), await freePort()];
  const home = folder(t);
  const [hosts, payai, coinbase, rpc] = ports.map(String) as [string, string, string, string];
  const child = spawn(caddy()!, ['run', '--adapter', 'caddyfile', '--config', config], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, CHARTER_OUT_HOSTS_PORT: hosts, CHARTER_OUT_PAYAI_PORT: payai, CHARTER_OUT_COINBASE_PORT: coinbase, CHARTER_OUT_RPC_PORT: rpc, ...env },
  });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part: string) => { text += part; });
  const ended = once(child, 'close');
  const stop = async (): Promise<void> => {
    child.kill('SIGTERM');
    // It waits for a call that is still under way, without an end.
    const late = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await ended;
    clearTimeout(late);
  };
  stopFirst(t, stop);
  for (const until = performance.now() + 30_000; !text.includes('serving initial configuration'); await sleep(50)) assert.ok(performance.now() < until && child.exitCode === null, text);
  return { ports: ports.join(','), log: () => text, home, stop };
}

interface Call {
  url: string;
  method?: string;
  path?: string;
  headers?: [string, string][];
  body?: string;
  ms?: number;
  limit?: number;
  /** For one who pays nothing. */
  free?: boolean;
}
const asQuestion = ({ url, method = 'POST', path = '/v1/x', headers = [], body = '', ms = 10_000, limit = 65_536, free = false }: Call): unknown[] => [url, method, path, headers, Buffer.from(body).toString('base64'), ms, limit, ...(free ? ['free'] : [])];
interface Got {
  status: number;
  headers: Record<string, string>;
  body: string;
}
/** An answer, or the name of the error. */
function read(it: unknown): Got | string {
  if (!Array.isArray(it)) return (it as { bad: string }).bad;
  const [status, headers, body] = it as [number, [string, string][], string];
  return { status, headers: Object.fromEntries(headers), body: Buffer.from(body, 'base64').toString('latin1') };
}

interface Town {
  out: Out;
  args: string[];
  names: Awaited<ReturnType<typeof nameServer>>;
  ask: (call: Call) => Promise<Got | string>;
  /** All at once in one program, each with its time. */
  atOnce: (calls: Call[]) => Promise<{ got: Got | string; ms: number }[]>;
}

/** The way out, with a name service that says this. */
async function town(t: TestContext, trusted: { file: string }, say: (asked: Asked) => Said, own = '', config?: string, env: Record<string, string> = {}): Promise<Town> {
  const [out, names] = await Promise.all([wayOut(t, { SSL_CERT_FILE: trusted.file, ...env }, config), nameServer(t, say)]);
  const args = [out.ports, own, '--test-names', names.at, ...TEST_HOSTS];
  return {
    out,
    args,
    names,
    ask: async (call) => read(await askJson('o', asQuestion(call), args)),
    atOnce: async (calls) => ((await askJson('O', calls.map(asQuestion), args)) as [number, unknown][]).map(([ms, it]) => ({ ms, got: read(typeof it === 'string' ? { bad: it } : it) })),
  };
}

const LOCAL: Said = { addresses: ['127.0.0.1'] };

test('a host gets the call as the door wrote it, from an address of any kind, with its own name and nothing of the way', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example', '127.0.0.1']);
  const h = await host(t, it, (_req, res) => res.writeHead(201, { 'X-One': 'a', 'X-Charter-Answered': 'forged' }).end('the answer'));
  const { ask } = await town(t, it, () => LOCAL);
  const path = '/v1/leases/a%2Fb/output?part=1&x=%2F..&y=//';
  for (const [name, call] of [['h1.example', `https://H1.example:${h.port}/`], ['127.0.0.1', `https://127.0.0.1:${h.port}`]] as const) {
    const got = await ask({ url: call, path, headers: [['Content-Type', 'application/json'], ['X-Charter-Door-Ts', '17']], body: '{"a":1}' });
    assert.ok(typeof got !== 'string', String(got));
    assert.deepEqual([got.status, got.body, got.headers['x-one'], got.headers['x-charter-answered']], [201, 'the answer', 'a', undefined]);
    const { line, headers, body } = h.heard.at(-1)!;
    assert.deepEqual([line, body], [`POST ${path}`, '{"a":1}']);
    const pairs = Object.fromEntries(headers.flatMap((key, i) => (i % 2 ? [] : [[key.toLowerCase(), headers[i + 1]]])));
    assert.deepEqual(pairs, { host: `${name}:${h.port}`, 'content-type': 'application/json', 'content-length': '7', 'x-charter-door-ts': '17', connection: 'close', ...('user-agent' in pairs ? { 'user-agent': pairs['user-agent'] } : {}) });
  }
  const got = await ask({ url: `https://h1.example:${h.port}`, method: 'GET', path: '/' });
  assert.ok(typeof got !== 'string');
  assert.deepEqual([h.heard.at(-1)!.line, h.heard.length], ['GET /', 3]);
});

test('a host with an address of IPv6 is called there, by its name and by the address', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example', '::1']);
  const h = await host(t, it, (_req, res) => res.end('six'), '::1');
  const { args } = await town(t, it, () => ({ addresses: ['::1'] }));
  const six = [...args.slice(0, 4), '--test-hosts', '::1'];
  for (const [url, name] of [[`https://h1.example:${h.port}`, 'h1.example'], [`https://[0::0:1]:${h.port}`, '[::1]']] as const) {
    const got = read(await askJson('o', asQuestion({ url }), six));
    assert.ok(typeof got !== 'string', `${url}: ${String(got)}`);
    assert.equal(got.body, 'six');
    assert.ok(h.heard.at(-1)!.headers.includes(`${name}:${h.port}`), String(h.heard.at(-1)!.headers));
  }
});

test('one address of three is private: NotAllowed, no address: NoName, and nothing is sent', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example', 'h2.example', 'h3.example', 'h4.example', 'h5.example', 'h6.example', 'ok.example']);
  const h = await host(t, it, (_req, res) => res.end('ok'));
  const says: Record<string, Said> = {
    'h1.example': { addresses: ['127.0.0.1', '10.0.0.1', '127.0.0.2'] },
    'h2.example': { addresses: ['127.0.0.1', 'fd00::1'] },
    'h3.example': { addresses: ['127.0.0.1', '::ffff:7f00:1', '::7f00:1'] },
    // One of the operator's own.
    'h4.example': { addresses: ['127.0.0.1', '203.0.114.9'] },
    'h5.example': { code: 3 },
    'h6.example': {},
    'ok.example': LOCAL,
  };
  const { ask } = await town(t, it, ({ name }) => says[name]!, '203.0.114.0/24');
  for (const name of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) assert.equal(await ask({ url: `https://${name}.example:${h.port}` }), name === 'h5' || name === 'h6' ? 'NoName' : 'NotAllowed', name);
  assert.equal(h.connections(), 0);
  assert.notEqual(await ask({ url: `https://ok.example:${h.port}` }), 'NotAllowed');
  assert.equal(h.connections(), 1);
});

test('without the option for tests an address of this machine is private too', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const h = await host(t, it, (_req, res) => res.end('ok'));
  const { args } = await town(t, it, () => LOCAL);
  const strict = args.slice(0, 4);
  assert.deepEqual(await askJson('o', asQuestion({ url: `https://h1.example:${h.port}` }), strict), { bad: 'NotAllowed' });
  assert.deepEqual(await askJson('o', asQuestion({ url: `https://127.0.0.1:${h.port}` }), strict), { bad: 'url' });
  assert.equal(h.connections(), 0);
});

test('the name changes its address after the check: the checked one is called', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const first = await host(t, it, (_req, res) => res.end('first'), '127.0.0.2');
  const second = await host(t, it, (_req, res) => res.end('second'), '127.0.0.3', first.port);
  let asked = 0;
  const { ask, names } = await town(t, it, ({ type }) => ({ addresses: type === 'A' && asked++ > 0 ? ['127.0.0.3'] : ['127.0.0.2'] }));
  const got = await ask({ url: `https://h1.example:${first.port}` });
  assert.ok(typeof got !== 'string', String(got));
  assert.equal(got.body, 'first');
  assert.deepEqual([first.heard.length, second.connections(), names.asked.length], [1, 0, 2]);
  // The next call looks again.
  const next = await ask({ url: `https://h1.example:${first.port}` });
  assert.ok(typeof next !== 'string');
  assert.equal(next.body, 'second');
});

test('no answer, and an answer that looks like none, are told apart', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const stranger = certificate(t, ['h1.example']);
  const raw = (text: string, isEnd = true): Act => (req) => { req.socket.write(text); if (isEnd) req.socket.end(); };
  const acts: Record<string, Act> = {
    '/forged': (_req, res) => res.writeHead(502, { 'X-Charter-Answered': '0', 'X-One': 'a' }).end('mine'),
    '/connection': raw('HTTP/1.1 502 Bad Gateway\r\nConnection: X-Charter-Answered, close\r\nX-Charter-Answered: 1\r\nContent-Length: 4\r\n\r\nmine'),
    '/leaves': (req) => req.socket.destroy(),
    // It says a word before it leaves, with the header in it, so that Caddy's own 502 might have it.
    '/early': raw('HTTP/1.1 103 Early Hints\r\nX-Charter-Answered: 1\r\n\r\n'),
    '/half': raw('HTTP/1.1 200 OK\r\nX-Charter-Answered: 1\r\nContent-Le'),
    '/cut': raw('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf'),
    '/upgrade': raw('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: a\r\nX-Charter-Answered: 1\r\n\r\n'),
    '/long': (_req, res) => res.writeHead(200, { 'X-Long': 'a'.repeat(40_000) }).end('ok'),
    '/junk': raw('hello\r\n\r\n'),
  };
  const act: Act = (req, res) => acts[req.url!]!(req, res, '');
  const h = await host(t, it, act);
  const { ask, args } = await town(t, it, () => LOCAL);
  for (const path of ['/forged', '/connection']) {
    const got = await ask({ url: `https://h1.example:${h.port}`, path });
    assert.ok(typeof got !== 'string', `${path}: ${String(got)}`);
    assert.deepEqual([path, got.status, got.body], [path, 502, 'mine']);
  }
  for (const path of ['/leaves', '/early', '/half', '/cut', '/upgrade', '/long', '/junk']) {
    const before = h.heard.length;
    assert.deepEqual([path, await ask({ url: `https://h1.example:${h.port}`, path })], [path, 'NoAnswer']);
    assert.deepEqual([path, h.heard.length], [path, before + 1]);
  }
  // Another name than the certificate's, a certificate that nobody vouches for, and nobody there.
  const heard = h.heard.length;
  assert.equal(await ask({ url: `https://h2.example:${h.port}`, path: '/forged' }), 'NoAnswer');
  assert.equal(await ask({ url: `https://127.0.0.1:${h.port}`, path: '/forged' }), 'NoAnswer');
  assert.equal(h.heard.length, heard);
  const false_ = await host(t, stranger, act);
  assert.equal(await ask({ url: `https://h1.example:${false_.port}`, path: '/forged' }), 'NoAnswer');
  assert.equal(false_.heard.length, 0);
  assert.equal(await ask({ url: `https://h1.example:${await freePort()}` }), 'NoAnswer');
  // Caddy itself is not there.
  const nobody = [[await freePort(), 1, 1, 1].join(','), ...args.slice(1)];
  assert.deepEqual(await askJson('o', asQuestion({ url: `https://h1.example:${h.port}`, path: '/forged' }), nobody), { bad: 'NotSent' });
  assert.equal(h.heard.length, heard);
});

test('a redirect, one byte too many, and an answer that is slower than the limit', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const h = await host(t, it, (req, res) => {
    const [, what, size] = req.url!.split('/') as [string, string, string];
    if (what === 'status') res.writeHead(Number(size), { Location: 'https://127.0.0.1:1/' }).end();
    else if (what === 'moved') res.writeHead(302, { Location: 'https://127.0.0.1:1/' }).end(Buffer.alloc(Number(size), 97));
    else if (what === 'said') res.writeHead(200, { 'Content-Length': size }).end(Buffer.alloc(Number(size), 97));
    else if (what === 'chunks') { res.write('a'); res.end(Buffer.alloc(Number(size) - 1, 97)); }
    else if (what === 'slow') setTimeout(() => res.end('late'), Number(size));
    else if (what === 'drip') { res.write('a'); }
  });
  const { ask } = await town(t, it, () => LOCAL);
  const url = `https://h1.example:${h.port}`;
  for (const status of [301, 302, 303, 307, 308]) assert.deepEqual([status, await ask({ url, path: `/status/${status}` })], [status, 'Redirect']);
  // Its body is read first (rattle/README.md, "Where a host's URL differs").
  assert.deepEqual([await ask({ url, path: '/moved/65536' }), await ask({ url, path: '/moved/65537' })], ['Redirect', 'TooLong']);
  for (const status of [204, 300, 304, 305, 402, 404, 500, 503]) {
    const got = await ask({ url, path: `/status/${status}` });
    assert.deepEqual([status, typeof got === 'string' ? got : got.status], [status, status]);
  }
  for (const what of ['said', 'chunks']) {
    const fits = await ask({ url, path: `/${what}/65536` });
    assert.ok(typeof fits !== 'string', String(fits));
    assert.equal(fits.body.length, 65_536);
    assert.equal(await ask({ url, path: `/${what}/65537` }), 'TooLong');
  }
  const before = h.heard.length;
  for (const path of ['/slow/20000', '/drip/0']) {
    const from = performance.now();
    assert.equal(await ask({ url, path, ms: 600 }), 'NoAnswer');
    const took = performance.now() - from;
    assert.ok(took >= 590 && took < 600 + SLACK, `${path}: ${took}`);
  }
  const slow = await ask({ url, path: '/slow/4000' });
  assert.ok(typeof slow !== 'string', String(slow));
  assert.equal(slow.body, 'late');
  assert.equal(h.heard.length, before + 3);
});

/** How many connections to this port somebody on this machine has open and has not closed. */
const held = (port: number): number => readFileSync('/proc/net/tcp', 'utf8').split('\n').map((line) => line.trim().split(/\s+/)).filter((it) => it[2]?.endsWith(`:${port.toString(16).toUpperCase().padStart(4, '0')}`) && it[3] === '01').length;

test('a host that goes silent, wherever it does, has no connection of Caddy once the times of Caddyfile.out are over', { skip: noCaddy, timeout: 60_000 }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const open = new Set<Socket>();
  t.after(() => { for (const socket of open) socket.destroy(); });
  const keep = (socket: Socket): void => { open.add(socket.on('error', () => {})); };
  const drips = new Set<NodeJS.Timeout>();
  t.after(() => { for (const drip of drips) clearInterval(drip); });
  const says = (text: string, drip = false) => createTlsServer({ key: it.key, cert: it.cert }, (socket) => {
    keep(socket);
    socket.once('data', () => {
      socket.write(text);
      if (drip) drips.add(setInterval(() => socket.write('a'), 200));
    });
  });
  const servers = {
    'before the handshake': createServer(keep),
    'after the handshake': says(''),
    'in the head': says('HTTP/1.1 200 OK\r\nX-A: '),
    'in the body': says('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf'),
    'never, but without an end': says('HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nhalf', true),
    // It never takes any of the body, so Caddy can't get rid of it.
    'while it is sent the body': createTlsServer({ key: it.key, cert: it.cert }, (socket) => { keep(socket); socket.pause(); }),
  };
  const { atOnce, out } = await town(t, it, () => LOCAL, '', undefined, { CHARTER_OUT_HANDSHAKE_TIME: '3s', CHARTER_OUT_WRITE_TIME: '3s' });
  const calls = [{ method: 'GET' }, { method: 'POST' }, { method: 'POST', body: '{"a":1}' }];
  const all = await Promise.all(Object.entries(servers).map(async ([where, server]) => {
    server.on('connection', keep).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    return { where, port: (server.address() as AddressInfo).port };
  }));
  const from = performance.now();
  const left = async (what: string): Promise<string[]> => {
    const still = all.map(({ where, port }) => [where, held(port)] as const).filter(([, count]) => count > 0).map(([where, count]) => `${where}: ${count}`);
    t.diagnostic(`${what}, ${Math.round((performance.now() - from) / 1_000)} s: ${still.join(', ') || 'none'}`);
    return still;
  };
  await Promise.all([
    ...calls.map(async (call) => {
      const got = await atOnce(all.map(({ port }) => ({ url: `https://h1.example:${port}`, ms: 1_500, ...call })));
      assert.deepEqual(got.map((answer) => answer.got), all.map(() => 'NoAnswer'));
    }),
    // More than the buffers of Linux take, and than a question may have. So the test calls Caddy itself, and leaves as the door does.
    ...all.map(async ({ port }) => {
      const req = request({ host: '127.0.0.1', port: Number(out.ports.split(',')[0]), method: 'POST', agent: false, headers: { 'X-Charter-Address': `127.0.0.1:${port}`, 'X-Charter-Name': 'h1.example' } });
      req.on('error', () => {}).on('response', (res) => res.on('error', () => {}).resume());
      req.end(Buffer.alloc(20_000_000, 97));
      await sleep(1_000);
      assert.ok(held(port) > 0);
      await sleep(500);
      req.destroy();
    }),
  ]);
  await left('the door has left');
  while ((performance.now() - from) < 20_000 && all.some(({ port }) => held(port) > 0)) await sleep(500);
  assert.deepEqual(await left('at the end'), []);
});

test('a host that answers with another protocol, and stays, has no connection of Caddy after that', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const open = new Set<Socket>();
  t.after(() => { for (const socket of open) socket.destroy(); });
  const server = createTlsServer({ key: it.key, cert: it.cert }, (socket) => {
    open.add(socket.on('error', () => {}));
    socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Charter-Answered: 1\r\n\r\nhello'));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const { ask, out } = await town(t, it, () => LOCAL);
  // Caddy says so itself, also to one who asks for the other protocol.
  for (const headers of [{}, { Connection: 'Upgrade', Upgrade: 'websocket' }]) {
    const req = request({ host: '127.0.0.1', port: Number(out.ports.split(',')[0]), agent: false, headers: { 'X-Charter-Address': `127.0.0.1:${port}`, 'X-Charter-Name': 'h1.example', ...headers } });
    req.on('error', () => {}).end();
    const [res] = (await Promise.race([once(req, 'response'), once(req, 'upgrade')])) as [IncomingMessage];
    assert.deepEqual([res.statusCode, res.headers['x-charter-answered']], [502, undefined]);
    res.on('error', () => {}).resume();
  }
  assert.equal(await ask({ url: `https://h1.example:${port}`, method: 'GET' }), 'NoAnswer');
  assert.equal(open.size, 3);
  const from = performance.now();
  while (held(port) > 0 && performance.now() - from < 10_000) await sleep(50);
  assert.equal(held(port), 0);
  t.diagnostic(`gone after ${Math.round(performance.now() - from)} ms`);
});

test('a call that can\'t be written, or that brings a header of the way out, is not sent', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const h = await host(t, it, (_req, res) => res.end('ok'));
  const { ask, names } = await town(t, it, () => LOCAL);
  const url = `https://h1.example:${h.port}`;
  const bad: Partial<Call>[] = [
    ...['X-Charter-Address', 'x-charter-name', 'X-CHARTER-ANSWERED', 'Host', 'Content-Length', 'Transfer-Encoding', 'Connection'].map((name) => ({ headers: [[name, '1']] as [string, string][] })),
    { headers: [['X-A', 'a\r\nX-Charter-Name: b']] }, { path: 'v1' }, { path: '/a b' }, { path: '' }, { path: 'https://other.example/' }, { method: 'GET /' }, { ms: 0 },
  ];
  for (const [i, call] of bad.entries()) {
    assert.deepEqual([call, await ask({ url, ...call })], [call, 'NotSent']);
    // For the first three, which are Caddy's, the name is not even looked up.
    if (i === 2) assert.equal(names.asked.length, 0);
  }
  assert.equal(h.connections(), 0);
});

test('no call is sent twice, and no path or name is in any log', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  let isGone = false;
  const h = await host(t, it, (req, res) => (isGone ? req.socket.destroy() : res.end('ok')));
  const files = (at: string): string => (readdirSync(at, { recursive: true }) as string[]).map((file) => join(at, file)).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, 'latin1')).join('\n');
  const written = async (config?: string): Promise<string> => {
    const { ask, out } = await town(t, it, () => LOCAL, '', config);
    const before = [h.heard.length, h.connections()] as const;
    isGone = false;
    assert.ok(typeof (await ask({ url: `https://h1.example:${h.port}`, path: `/${SECRET}`, method: 'GET' })) !== 'string');
    isGone = true;
    // A GET is one that Go would send again by itself, on a connection that it had kept.
    for (const method of ['GET', 'POST']) assert.equal(await ask({ url: `https://h1.example:${h.port}`, path: `/${SECRET}`, method }), 'NoAnswer');
    assert.equal(await ask({ url: `https://h2.example:${h.port}`, path: `/${SECRET}` }), 'NoAnswer');
    assert.deepEqual([h.heard.length - before[0], h.connections() - before[1]], [3, 4]);
    await out.stop();
    return `${out.log()}\n${files(out.home)}`;
  };
  const ours = await written();
  assert.ok(ours.includes('shutdown complete'));
  for (const word of [SECRET, 'h1.example', 'h2.example']) assert.ok(!ours.includes(word), ours);
  // The same search finds them once Caddy logs all that it can.
  const text = readFileSync(CONFIG, 'utf8');
  assert.ok(text.includes('\t\texclude http\n'));
  const loud = join(folder(t), 'Caddyfile');
  writeFileSync(loud, text.replace('\t\texclude http\n', '\t\tlevel DEBUG\n'));
  assert.ok((await written(loud)).includes(SECRET));
});

test('the name service hangs for some: other hosts are not slower, and no more wait for it than may', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example', 'h2.example']);
  const h = await host(t, it, (_req, res) => res.end('ok'));
  const { atOnce } = await town(t, it, ({ name }) => (name.startsWith('slow') ? 'silent' : LOCAL));
  const quick = [1, 2, 1, 2, 1].map((n) => ({ url: `https://h${n}.example:${h.port}` }));
  // Whoever waits does so for 9 seconds, and all others are far from that, also on a machine that stands still for some.
  const [ms, soon] = [9_000, 5_000];
  // 3 names, of which each may be waited for by 32 at once.
  const slow = Array.from({ length: 102 }, (_, i) => ({ url: `https://slow${i % 3}.example`, ms }));
  const some = await atOnce([...slow, ...quick]);
  const [waited, others] = [some.slice(0, 102), some.slice(102)];
  assert.deepEqual(waited.map((one) => one.got), waited.map(() => 'NameLate'));
  assert.deepEqual([waited.filter((one) => one.ms >= ms - 10).length, waited.filter((one) => one.ms < soon).length], [96, 6]);
  for (const one of others) {
    assert.ok(typeof one.got !== 'string', String(one.got));
    assert.ok(one.ms < soon, `${one.ms} ms`);
  }
  t.diagnostic(`beside 96 that wait, a call takes at most ${Math.max(...others.map((one) => one.ms))} ms`);
  // More than may wait at once are refused at once, and nothing of them is sent. An address needs no name.
  const all = await atOnce([...Array.from({ length: 270 }, (_, i) => ({ url: `https://slow${i}.example`, ms })), { url: `https://127.0.0.1:${h.port}`, ms }]);
  assert.deepEqual(all.map((one) => one.got), [...Array.from({ length: 270 }, () => 'NameLate'), 'NoAnswer']);
  assert.equal(all.slice(0, 270).filter((one) => one.ms >= ms - 10).length, 256);
  assert.ok(all[270]!.ms < soon, `${all[270]!.ms} ms`);
});

test('free reads that hang never take the place of a call that is paid for', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['h1.example']);
  const h = await host(t, it, (_req, res) => res.end('ok'));
  const { atOnce } = await town(t, it, ({ name }) => (name.startsWith('slow') ? 'silent' : LOCAL));
  const ms = 9_000;
  const good = { url: `https://h1.example:${h.port}`, ms };
  // Of the free ones 32 for a name may wait, and 128 in all. The first name is that of a host that is paid too.
  const free = Array.from({ length: 200 }, (_, i) => ({ url: `https://slow${i % 10}.example`, ms, free: true }));
  const paid = Array.from({ length: 32 }, () => ({ url: 'https://slow0.example', ms }));
  const all = await atOnce([...free, ...paid, good]);
  const waited = (some: typeof all): number => some.filter((one) => one.ms >= ms - 10).length;
  assert.deepEqual(all.slice(0, -1).map((one) => one.got), Array.from({ length: 232 }, () => 'NameLate'));
  assert.deepEqual([waited(all.slice(0, 200)), waited(all.slice(200, 232))], [128, 32]);
  const last = all.at(-1)!;
  assert.ok(typeof last.got !== 'string', String(last.got));
  // As above.
  assert.ok(last.ms < 5_000, `${last.ms} ms`);
  // For one name as many of each kind as there are renters who may ask of one host in the same moment.
  const one = await atOnce([...Array.from({ length: 40 }, () => ({ url: 'https://slow1.example', ms, free: true })), ...Array.from({ length: 40 }, () => ({ url: 'https://slow1.example', ms }))]);
  assert.deepEqual([waited(one.slice(0, 40)), waited(one.slice(40))], [32, 32]);
});

// ---- The facilitators and the RPC

test('the facilitators and the RPC are called at the addresses that Caddy has, and only a real answer of theirs is one', { skip: noCaddy }, async (t) => {
  const it = certificate(t, ['localhost']);
  const h = await host(t, it, (req, res) => (req.url!.includes('leaves') ? req.socket.destroy() : res.writeHead(req.url!.includes('moved') ? 302 : 200, { Location: '/a' }).end(req.url)));
  const at = `localhost:${h.port}`;
  const env = { CHARTER_OUT_PAYAI: `https://${at}`, CHARTER_OUT_COINBASE: `https://${at}`, CHARTER_OUT_RPC: at, CHARTER_OUT_RPC_PATH: `/v2/${SECRET}` };
  const out = await wayOut(t, { ...env, SSL_CERT_FILE: it.file });
  const service = async (ports: string, name: string, path: string, headers: [string, string][] = []): Promise<Got | string> => read(await askJson('s', [name, 'POST', path, headers, Buffer.from('{}').toString('base64'), 10_000, 65_536], [ports, '']));
  for (const [name, path, there] of [['payai', '/verify?a=b', '/verify?a=b'], ['coinbase', '/platform/v2/x402/settle', '/platform/v2/x402/settle'], ['rpc', '/', `/v2/${SECRET}`], ['rpc', '/leaves?a=b', `/v2/${SECRET}`]] as const) {
    const got = await service(out.ports, name, path, [['Content-Type', 'application/json']]);
    assert.ok(typeof got !== 'string', `${name}: ${String(got)}`);
    assert.deepEqual([name, got.status, got.body, got.headers['x-charter-answered']], [name, 200, there, undefined]);
    const { headers } = h.heard.at(-1)!;
    assert.ok(headers.includes('localhost') && !headers.some((word) => /x-charter|x-forwarded|^via$/i.test(word)), String(headers));
  }
  for (const name of ['payai', 'coinbase']) {
    assert.equal(await service(out.ports, name, '/leaves'), 'NoAnswer');
    assert.equal(await service(out.ports, name, '/moved'), 'Redirect');
    assert.equal(await service(out.ports, name, '/', [['X-Charter-Name', 'a']]), 'NotSent');
  }
  assert.equal(h.heard.length, 8);
  await out.stop();
  for (const name of ['payai', 'coinbase', 'rpc']) assert.equal(await service(out.ports, name, '/'), 'NotSent');
  assert.ok(!out.log().includes(SECRET));
  // One that the machine does not trust, and an RPC with no path or with one that Caddy would change.
  const untrusted = await wayOut(t, env);
  for (const name of ['payai', 'coinbase', 'rpc']) assert.equal(await service(untrusted.ports, name, '/'), 'NoAnswer');
  for (const path of [undefined, '', `/v2?key=${SECRET}`, `/v2/${SECRET}/{env.HOME}`]) {
    const { CHARTER_OUT_RPC_PATH: _, ...rest } = env;
    const odd = await wayOut(t, { ...rest, SSL_CERT_FILE: it.file, ...(path === undefined ? {} : { CHARTER_OUT_RPC_PATH: path }) });
    assert.equal(await service(odd.ports, 'rpc', '/'), 'NoAnswer', String(path));
    await odd.stop();
    assert.ok(!odd.log().includes(SECRET));
  }
  assert.equal(h.heard.length, 8);
});

test('Caddyfile.out listens on 127.0.0.1 only, uses no proxy, logs nothing of a call, and with nothing set goes to the two facilitators', { skip: noCaddy }, async (t) => {
  const adapted = execFileSync(caddy()!, ['adapt', '--adapter', 'caddyfile', '--config', CONFIG], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: folder(t) } });
  const config = JSON.parse(adapted) as { admin: { disabled: boolean }; apps: { http: { servers: Record<string, { listen: string[]; logs?: unknown }> } } };
  const servers = Object.values(config.apps.http.servers);
  assert.deepEqual(servers.flatMap((it) => it.listen).sort(), ['127.0.0.1:3791', '127.0.0.1:3792', '127.0.0.1:3793', '127.0.0.1:3794']);
  assert.deepEqual([...adapted.matchAll(/"dial":"([^"]*)"/g)].map((it) => it[1]).sort(), ['api.cdp.coinbase.com:443', 'facilitator.payai.network:443', '{env.CHARTER_OUT_RPC}', '{http.request.header.X-Charter-Address}']);
  assert.ok(config.admin.disabled && servers.every((it) => it.logs === undefined) && !adapted.includes('insecure_skip_verify'));
  // In nanoseconds, for each of the four.
  const times = (name: string): number[] => [...adapted.matchAll(new RegExp(`"${name}":(\\d+)`, 'g'))].map((it) => Number(it[1]) / 1e9);
  assert.deepEqual([times('dial_timeout'), times('handshake_timeout'), times('write_timeout')], [[10, 10, 10, 10], [30, 30, 30, 30], [30, 30, 30, 30]]);
  // Go uses no proxy for 127.0.0.1, but does for 0.0.0.0, which is this machine too. The door never gives that address.
  let heard = 0;
  const it = certificate(t, ['h1.example']);
  const proxy = await host(t, it, () => {});
  const url = `http://127.0.0.1:${proxy.port}`;
  const out = await wayOut(t, { HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url });
  const [port] = out.ports.split(',');
  for (const [address, name] of [['0.0.0.0:1', 'h1.example'], ['', 'h1.example'], ['0.0.0.0:1', '']]) {
    const got = await fetch(`http://127.0.0.1:${port}/`, { headers: { ...(address ? { 'X-Charter-Address': address } : {}), ...(name ? { 'X-Charter-Name': name } : {}) } });
    heard += got.headers.has('x-charter-answered') ? 1 : 0;
    assert.equal(got.status, 502);
  }
  assert.deepEqual([heard, proxy.connections()], [0, 0]);
});

// ---- The options for tests

test('the options for tests take only addresses of this machine, and `pages` takes none of them', { skip }, async () => {
  for (const args of [
    ['--test-names', '8.8.8.8:53'], ['--test-names', '0.0.0.0:53'], ['--test-names', '[2606:4700::1]:53'], ['--test-hosts', '10.0.0.0/8'], ['--test-hosts', '0.0.0.0/0'], ['--test-hosts', '126.0.0.0/7'], ['--test-hosts', '8.8.8.8'], ['--test-hosts', '::/0'], ['--test-hosts', '::/96'],
  ]) {
    const it = await ran(['ask', ...NO_PORTS, ...args], {});
    assert.deepEqual([args, it.status, it.output], [args, 1, '']);
    assert.match(it.error, /this machine/);
  }
  for (const args of [['ask', '1,1,1'], ['ask', '1,1,1,1'], ['ask', '1,1,1,99999', ''], ['ask', '1,1,1,1', 'nonsense'], ['ask', ...NO_PORTS, '--test-names'], ['ask', ...NO_PORTS, '--other', 'a'], ['pages', '--test-names', '127.0.0.1:53'], ['pages', '--test-hosts', '127.0.0.0/8']]) {
    assert.deepEqual([args, (await ran(args, {})).status], [args, 2]);
  }
  for (const args of [['--test-names', '127.0.0.1:53'], ['--test-names', '[::1]:53'], TEST_HOSTS, ['--test-hosts', '::1'], ['--test-hosts', '127.0.0.1']]) assert.equal((await ran(['ask', ...NO_PORTS, ...args], {})).status, 0);
});
