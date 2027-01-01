// The settings of the door in Rattle (rattle/door/src/config.rt), against those of the door in TypeScript: `main` in src/door/main.ts and what it calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAddress } from 'viem';
import { modeOf } from '../core/rules.js';
import { checkReferralFund, doorFunding, parseSweepKeep, parseTrustProxy, rattlePageOn, referralConfig } from '../door/config.js';
import { CAPITAL, coreMode, DEPOSIT, FLOOR, RANGES, REFERRAL, SWEEP, TIMEOUT } from '../door/core-shadow.js';
import { parseXHandle } from '../door/optin-codes.js';
import { baseRpcUrl, need } from '../door/pay/books.js';
import { parseRecurringStarts } from '../door/recurring.js';
import { blockAddresses } from '../door/safe-fetch.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { askDoor } from './ask.js';
import { folder } from './programs.js';

const skip = coreRunsHere();
type Env = Record<string, string>;
type Settings = Record<string, unknown>;
type Read = { settings: Settings } | { refusal: string };

const HOST = 'ab'.repeat(32);
const ADDRESS = `0x${'cd'.repeat(20)}`;
const SUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

/** What the door does not start without. */
const LEAST: Env = {
  CHARTER_DOOR_PORT: '3701',
  CHARTER_DATA_DIR: '/data',
  CHARTER_DOOR_PAYER_KEY_FILE: '/secrets/payer.key',
  CHARTER_CLAIM_KEY_FILE: '/secrets/claim.key',
  CHARTER_SWEEP_TO: ADDRESS,
};

/** The settings as `main` takes them, in its order. What it does with them in place is written again here, and the last test below starts `main` itself. */
function theirs(env: Env): Read {
  const said = (name: string): string | null => env[name]?.trim() || null;
  const address = (name: string): string | null => {
    const it = said(name);
    if (it && !/^0x[0-9a-fA-F]{40}$/.test(it)) throw new Error(`${name} must be a 0x address (40 hex characters)`);
    return it && it.toLowerCase();
  };
  try {
    const port = Number(need(env, 'CHARTER_DOOR_PORT'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CHARTER_DOOR_PORT must be a port number');
    const dataDir = need(env, 'CHARTER_DATA_DIR');
    const trust = parseTrustProxy(env.CHARTER_DOOR_TRUST_PROXY);
    const funding = doorFunding(env);
    try {
      blockAddresses(funding.selfAddrs);
    } catch {
      // This one says only what is wrong, and not where.
      throw new Error('CHARTER_DOOR_SELF_ADDRS');
    }
    const opens = said('CHARTER_BOUNTIES_OPEN_AT');
    const bountiesOpenAt = opens ? Date.parse(opens) : null;
    if (Number.isNaN(bountiesOpenAt)) throw new Error('CHARTER_BOUNTIES_OPEN_AT must be an ISO time');
    const recurring = [...parseRecurringStarts(env.CHARTER_RECURRING_BOUNTIES)];
    if (recurring.length > 0 && bountiesOpenAt === null) throw new Error('CHARTER_RECURRING_BOUNTIES needs CHARTER_BOUNTIES_OPEN_AT');
    const firstParty = [...new Set((env.CHARTER_FIRST_PARTY_PAYERS ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => a !== ''))];
    if (!firstParty.every((a) => /^0x[0-9a-f]{40}$/.test(a))) throw new Error('CHARTER_FIRST_PARTY_PAYERS must be addresses');
    const fundTokenFile = said('CHARTER_FUND_TOKEN_FILE');
    const fundAddress = address('CHARTER_FUND_ADDRESS');
    const referral = referralConfig(env);
    checkReferralFund(referral, fundTokenFile !== null, fundAddress ?? undefined);
    const allowTokenFile = said('CHARTER_ALLOW_TOKEN_FILE');
    const allowAddress = address('CHARTER_ALLOW_ADDRESS');
    need(env, 'CHARTER_DOOR_PAYER_KEY_FILE');
    const socialHandle = parseXHandle(env.CHARTER_SOCIAL_X_HANDLE, 'CHARTER_SOCIAL_X_HANDLE') ?? null;
    const core = [coreMode(env.CHARTER_CORE), ...[RANGES, DEPOSIT, TIMEOUT, REFERRAL, SWEEP, CAPITAL, FLOOR].map((rule) => modeOf(rule, env))];
    need(env, 'CHARTER_CLAIM_KEY_FILE');
    const sweepTo = need(env, 'CHARTER_SWEEP_TO');
    if (!isAddress(sweepTo)) throw new Error('CHARTER_SWEEP_TO must be a valid 0x address');
    const sweepKeep = parseSweepKeep(env.CHARTER_SWEEP_KEEP);
    const { selfAddrs, largeHosts, ...amounts } = funding;
    const { hosts, ...shares } = referral;
    return { settings: JSON.parse(JSON.stringify({
      port, host: said('CHARTER_DOOR_HOST') ?? '127.0.0.1', dataDir: dataDir.replace(/(?<=.)\/+$/, ''), trust: typeof trust === 'number' ? String(trust) : trust ?? null,
      ...amounts, largeHosts: [...new Set(largeHosts)], own: String(selfAddrs.length), bountiesOpenAt: bountiesOpenAt === null ? null : String(bountiesOpenAt),
      recurring: recurring.map(([id, start]) => [id, String(start)]), firstParty, fundTokenFile, allowTokenFile, fundAddress, allowAddress, allowPageUrl: said('CHARTER_ALLOW_PAGE_URL'),
      ...shares, referralHosts: [...hosts], socialHandle, core, hasCoinbase: said('CHARTER_CDP_KEY_FILE') !== null,
      facilitatorUrl: said('X402_FACILITATOR_URL') ?? 'https://facilitator.payai.network', rpcUrl: baseRpcUrl(env), canSleep: said('CHARTER_DOOR_SLEEP') === '1',
      contactEmail: said('CHARTER_CONTACT_EMAIL'), hasRequestLog: said('CHARTER_REQUEST_LOG') !== 'off', hasRattlePage: rattlePageOn(env),
      keysSocket: said('CHARTER_KEYS_SOCKET') ?? '/run/charter-keys/keys.sock', sweepTo, sweepKeep,
      probesPerDay: String(funding.probesPerDay), bps: String(referral.bps),
    }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as Settings };
  } catch (e) {
    return { refusal: (e as Error).message };
  }
}

async function ours(envs: Env[]): Promise<Read[]> {
  const got = await askDoor(envs.map((env) => ({ op: 'c', bytes: Buffer.from(JSON.stringify(Object.entries(env))) })));
  return got.map((it) => (it.ok ? { settings: JSON.parse(it.bytes.toString()) as Settings } : { refusal: it.bytes.toString() }));
}

// ---- Where the two differ

const trimmed = (env: Env, name: string): string => env[name]?.trim() ?? '';

/** A time in the one form that both take: `Date.parse` takes many more, and one without a zone as the time where the door runs. */
function isPlainTime(text: string): boolean {
  const m = /^(\d{4})-(\d\d)-(\d\d)(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/.exec(text);
  return m !== null && Date.parse(text) >= 0 && Number(m[1]) >= 1970 && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toISOString().slice(0, 10) === `${m[1]}-${m[2]}-${m[3]}`;
}

/** Whether a folder has a part `.` or `..`, or an empty one. Slashes at its end are no part. */
const isOddFolder = (path: string): boolean => /[^/]/.test(path) && path.replace(/\/+$/, '').replace(/^\//, '').split('/').some((part) => ['', '.', '..'].includes(part));

/** What the Rattle door refuses and the TypeScript door takes: the setting that it names, when, and why. rattle/README.md lists them too. */
const DIFFERENT: Array<{ setting: RegExp; when: (env: Env, name: string) => boolean; why: string }> = [
  { setting: /./, when: (env, name) => /[^ -~]/.test((env[name] ?? '').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')), why: 'JavaScript and Rattle trim, lower and match such characters in other ways' },
  { setting: /^CHARTER_DOOR_PORT$/, when: (env, name) => !/^\d+$/.test(trimmed(env, name)), why: 'Number takes 0x50, 1e3 and +80 too' },
  { setting: /^CHARTER_DATA_DIR$/, when: (env, name) => isOddFolder(trimmed(env, name)), why: 'path.join drops such parts, and after a link that can be another folder' },
  { setting: /^CHARTER_BOUNTIES_OPEN_AT$/, when: (env, name) => !isPlainTime(trimmed(env, name)), why: 'Date.parse takes more than ISO times, and some by the clock of the place' },
  { setting: /^CHARTER_RECURRING_BOUNTIES$/, when: (env, name) => trimmed(env, name).split(',').some((it) => it.trim() !== '' && !isPlainTime(it.trim().split('@')[1] ?? '')), why: 'the same' },
  { setting: /^CHARTER_SWEEP_KEEP$/, when: (env, name) => BigInt(trimmed(env, name)) >= 1n << 64n, why: 'money is 64 bits here' },
];

const nameIn = (refusal: string): string | undefined => /^((?:CHARTER|X402|BASE)_[A-Z0-9_]+)/.exec(refusal)?.[1];

/** That both read the same, or refuse the same setting, or the difference is one of those above. Gives which. */
function compare(env: Env, our: Read): 'same' | 'both refuse' | number {
  const their = theirs(env);
  const why = JSON.stringify({ env, their, our });
  if (!('refusal' in our)) {
    assert.ok('settings' in their, why);
    assert.deepEqual({ ...our.settings, probesPerDay: String(Number(our.settings.probesPerDay)) }, their.settings, why);
    return 'same';
  }
  const name = nameIn(our.refusal);
  assert.ok(name, why);
  if ('refusal' in their && nameIn(their.refusal) === name) return 'both refuse';
  const which = DIFFERENT.findIndex((d) => d.setting.test(name) && d.when(env, name));
  assert.ok(which >= 0, why);
  return which;
}

// ---- The values

const AMOUNT: [string[], string[]] = [['0', '1', '000', '0012', '400000', '9007199254740993', '999999999999999999'], ['-1', '+1', '1.5', '1e3', 'x', '1000000000000000000', '1 2']];
const SOME: [string[], string[]] = [['1', '0012', '399999', '400000', '999999999999999999'], ['0', '000', '-1', 'x', '1000000000000000000']];
const MODE: [string[], string[]] = [['off', 'shadow', 'on', ' on '], ['ON', '1', 'x', 'true']];
const FILE: [string[], string[]] = [['/secrets/a', 'a b'], []];
const ADDR: [string[], string[]] = [[ADDRESS, `0x${'CD'.repeat(20)}`, `0x${'cD'.repeat(20)}`], ['0x', `0X${'cd'.repeat(20)}`, `0x${'c'.repeat(39)}`, `0x${'cg'.repeat(20)}`, `${ADDRESS},${ADDRESS}`]];
const HOSTS: string[] = [HOST, ` ${HOST} ,,${'0'.repeat(64)}`, `${HOST},${HOST}`, ','];

/** For each setting some values that the door may take, and some that it should not. */
const VALUES: Record<string, [good: string[], bad: string[]]> = {
  CHARTER_DOOR_PORT: [['1', '3701', '65535', '0080'], ['0', '65536', '-1', '1.5', 'x', '0x50', '1e3', '+80', '80.0', '18446744073709551617']],
  CHARTER_DOOR_HOST: [['0.0.0.0', '127.0.0.1', '::1', 'localhost'], []],
  CHARTER_DOOR_TRUST_PROXY: [['true', 'TRUE', '1', '999'], ['0', '01', '1000', 'false', 'yes', '-1', '1.0']],
  CHARTER_DATA_DIR: [['/srv/data', '/srv/data/', '/srv/data//', 'data', '/', '//', '/srv/..data'], ['/srv//data', './data', '..', '/srv/x/../data', '/srv/data/.']],
  CHARTER_DOOR_PAYER_KEY_FILE: FILE,
  CHARTER_CLAIM_KEY_FILE: FILE,
  CHARTER_CDP_KEY_FILE: FILE,
  CHARTER_HOST_CHANNEL_DIR: [['/srv/channels', '../x'], []],
  BASE_RPC_URL: [['https://rpc.example/x', 'x'], []],
  X402_FACILITATOR_URL: [['https://facilitator.example', 'x'], []],
  CHARTER_PROBES_PER_DAY: AMOUNT,
  CHARTER_PROBE_MAX_TICK: SOME,
  CHARTER_LARGE_HOSTS: [HOSTS, [HOST.toUpperCase(), 'ab', `${HOST},x`, `${HOST} ${HOST}`]],
  CHARTER_PROBE_DEPOSIT: SOME,
  CHARTER_PROBE_CAPITAL_CAP: AMOUNT,
  CHARTER_HOST_DEPOSIT: SOME,
  CHARTER_HOST_CAPITAL_CAP: AMOUNT,
  CHARTER_SWEEP_TO: [[ADDRESS, SUMMED], [`0x${'CD'.repeat(20)}`, SUMMED.replace('aA', 'Aa'), '0x', ADDRESS.slice(0, -1), 'x']],
  CHARTER_SWEEP_KEEP: [['0', '15000000', '007', '18446744073709551615'], ['18446744073709551616', '-1', '1.0', 'x']],
  CHARTER_DOOR_SLEEP: [['1', '0', 'on', '11'], []],
  CHARTER_CORE: MODE,
  CHARTER_CORE_RANGES: MODE,
  CHARTER_CORE_DEPOSIT: MODE,
  CHARTER_CORE_TIMEOUT: MODE,
  CHARTER_CORE_REFERRAL: MODE,
  CHARTER_CORE_SWEEP: MODE,
  CHARTER_CORE_CAPITAL: MODE,
  CHARTER_CORE_FLOOR: MODE,
  CHARTER_RATTLE_PAGE: [['on', 'ON', 'off', '1'], []],
  CHARTER_DOOR_FEE: AMOUNT,
  CHARTER_HOST_DAILY_LOSS: AMOUNT,
  CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP: AMOUNT,
  CHARTER_DOOR_SELF_ADDRS: [['203.0.113.7', '203.0.113.0/24, 2a01:4f9::/48,', '::1', '1.2.3.4/0', '1.2.3.4/032', ','], ['x', '1.2.3', '1.2.3.4/33', '::/129', '1.2.3.4/', '1.2.3.4/8/8', '01.2.3.4', '1.2.3.4/x', '1.2.3.4 5.6.7.8']],
  CHARTER_SOCIAL_X_HANDLE: [['charterhomedev', '@a', '@@A_1', '@', 'a'.repeat(15)], ['a'.repeat(16), 'a-b', '@ a', 'a@b']],
  CHARTER_REFERRAL_BPS: [['0', '1000', '5000', '005000'], ['5001', '-1', 'x', '1000000000000000000']],
  CHARTER_REFERRAL_MIN_PAYOUT: AMOUNT,
  CHARTER_REFERRAL_DAILY_CAP: AMOUNT,
  CHARTER_REFERRAL_KEEP: AMOUNT,
  CHARTER_REFERRAL_HOSTS: [[...HOSTS, HOST.toUpperCase(), `${HOST.toUpperCase()},${HOST}`], ['ab', `${HOST},x`]],
  CHARTER_BOUNTIES_OPEN_AT: [
    ['2026-10-01T00:00:00Z', '2026-10-01', '2026-10-01T12:30Z', '2026-10-01T12:30:15.5Z', '2026-10-01T12:30:15.123456Z', '2026-10-01T00:30:00+01:00', '2026-10-01T23:30:00-01:30', '2024-02-29', '1970-01-01', '9999-12-31T23:59:59.999Z', '2000-02-29T00:00:00Z'],
    ['x', '2026-13-01', '2026-00-01', '2026-10-00', '2026-10-32', '2026-10-01T25:00Z', '2026-10-01T00:60Z', '2026-10-01T00:00:60Z', '2026-10-01TZ', '2026-10-01T00:00:00.Z', '2026-10-01T',
      // Those that only Date.parse takes, or that are on another day there.
      '2026', '2026-10', '1 Oct 2026', '2026-10-01 00:00Z', '2026-10-01T00:00:00', '2026-10-01T24:00Z', '2026-02-30', '2025-02-29T00:00:00Z', '1969-12-31', '1970-01-01T00:00:00+01:00', '+002026-10-01', '1790812800000']],
  CHARTER_RECURRING_BOUNTIES: [
    ['network-week@2026-10-05T00:00:00Z', 'weekly-fault@2026-10-05', ' weekly-fault@2026-10-05 ,, network-week@2026-10-05T01:00:00+01:00', 'network-week@2026-10-05@x', ','],
    ['network-week', 'network-week@', '@2026-10-05', 'x@2026-10-05', 'network-week@2026-10-05T01:00:00Z', 'network-week@2026-10-05,network-week@2026-10-05', 'network-week@x', 'network-week@5 Oct 2026 UTC', 'weekly-fault@2026-10-05 00:00Z', 'weekly-fault@Oct 5 2026 UTC', 'network-week@2026-10', 'Network-week@2026-10-05', 'network-week @2026-10-05']],
  CHARTER_KEYS_SOCKET: [['/tmp/keys.sock'], []],
  CHARTER_FIRST_PARTY_PAYERS: [[ADDRESS, `${ADDRESS}, 0x${'CD'.repeat(20)},`, `0x${'01'.repeat(20)},${ADDRESS}`, ','], ['x', `${ADDRESS},0x`, `${ADDRESS} ${ADDRESS}`]],
  CHARTER_FUND_TOKEN_FILE: FILE,
  CHARTER_FUND_ADDRESS: ADDR,
  CHARTER_ALLOW_TOKEN_FILE: FILE,
  CHARTER_ALLOW_ADDRESS: ADDR,
  CHARTER_ALLOW_PAGE_URL: [['https://a.example/allow'], []],
  CHARTER_CONTACT_EMAIL: [['a@b.example'], []],
  CHARTER_REQUEST_LOG: [['off', 'OFF', 'on'], []],
};
const NAMES = Object.keys(VALUES);

/** The names in some files of the repo. */
const namesIn = (file: string, from = '', to = '\0'): Set<string> => {
  const text = readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), 'utf8');
  const part = text.slice(Math.max(0, text.indexOf(from)), text.includes(to) ? text.indexOf(to) : undefined);
  return new Set(part.match(/\b(CHARTER|X402|BASE)_[A-Z0-9_]*[A-Z0-9]\b/g));
};

test('every setting of docs/env.md is taken as the TypeScript door takes it', { skip }, async () => {
  // Those of the table, and those that the door's files read. A new setting of the door fails here until it has values above.
  const known = new Set(NAMES);
  const rows = readFileSync(fileURLToPath(new URL('../../docs/env.md', import.meta.url)), 'utf8');
  const table = rows.slice(rows.indexOf('| `CHARTER_DOOR_PORT`'), rows.indexOf('Fixed, not configurable: 10 host registrations'));
  const listed = [...table.matchAll(/^\| `([A-Z0-9_]+)` \|/gm)].map((m) => m[1]!);
  assert.ok(listed.length > 40);
  assert.deepEqual(listed.filter((name) => !known.has(name)), []);
  for (const file of ['src/door/main.ts', 'src/door/config.ts', 'src/door/pay/books.ts', 'src/door/keys/server.ts']) {
    const read = readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), 'utf8').matchAll(/env(?:\.|, ')([A-Z0-9_]+)/g);
    assert.deepEqual([...read].map((m) => m[1]!).filter((name) => !known.has(name)), [], file);
  }

  const envs: Env[] = [LEAST, ...Object.keys(LEAST).map((gone) => Object.fromEntries(Object.entries(LEAST).filter(([name]) => name !== gone)))];
  for (const base of [LEAST, { ...LEAST, CHARTER_BOUNTIES_OPEN_AT: '2026-10-01', CHARTER_FUND_TOKEN_FILE: '/f', CHARTER_LARGE_HOSTS: HOST }]) {
    for (const [name, [good, bad]] of Object.entries(VALUES)) for (const value of [...good, ...bad, '', ' ', ' \t']) envs.push({ ...base, [name]: value });
  }
  const got = await ours(envs);
  envs.forEach((env, i) => compare(env, got[i]!));
  // A good value is taken, and a bad one is refused by its own name, unless it is one that needs another beside it.
  const alone = Object.entries(VALUES).flatMap(([name, [good, bad]]) => [...good.map((value) => ({ name, value, isGood: true })), ...bad.map((value) => ({ name, value, isGood: false }))]);
  const again = await ours(alone.map(({ name, value }) => ({ ...LEAST, CHARTER_BOUNTIES_OPEN_AT: '2026-10-01', [name]: value })));
  alone.forEach(({ name, value, isGood }, i) => {
    const it = again[i]!;
    assert.equal('refusal' in it ? nameIn(it.refusal) : undefined, isGood ? undefined : name, `${name}=${value}`);
    // What is wrong is said without the text of the setting.
    if ('refusal' in it && value.length > 12) assert.ok(!it.refusal.includes(value), it.refusal);
  });
});

test('20,000 random env files: the same settings, or the same one of those that are wrong', { skip }, async () => {
  const below = seeded(20261227);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const envs = Array.from({ length: 20_000 }, () => {
    const env: Env = { ...LEAST };
    for (const name of NAMES) if (below(4) === 0 && VALUES[name]![0].length > 0) env[name] = pick(VALUES[name]![0]);
    if (env.CHARTER_RECURRING_BOUNTIES && below(8)) env.CHARTER_BOUNTIES_OPEN_AT = '2026-10-01';
    if (env.CHARTER_LARGE_HOSTS && below(8)) env.CHARTER_HOST_DEPOSIT = '400000';
    if (env.CHARTER_FUND_TOKEN_FILE && below(8)) env.CHARTER_FUND_ADDRESS = ADDRESS;
    for (let i = below(4); i > 0; i--) {
      const name = pick(NAMES);
      const [good, bad] = VALUES[name]!;
      const was = env[name] ?? pick([...good, ...bad]);
      const at = below(was.length + 1);
      const damages = [
        () => { env[name] = pick([...bad, ...good]); },
        () => { env[name] = pick([...bad, ...good]); },
        () => { delete env[name]; },
        () => { env[name] = pick(['', ' ', '\t ']); },
        () => { env[name] = pick([' ', '\n', '\u00a0', '\ufeff']) + was + pick(['', ' ', '\v\f\r', '\u2003']); },
        () => { env[name] = was.slice(0, at) + pick([...'0a.,-:/@ \t%', '\u00e9', '\u212a', '\u0661']) + was.slice(at + below(2)); },
      ];
      pick(damages)();
    }
    return env;
  });
  const got = await ours(envs);
  const counts: Record<string, number> = {};
  envs.forEach((env, i) => {
    const how = compare(env, got[i]!);
    counts[how] = (counts[how] ?? 0) + 1;
  });
  const said = JSON.stringify(counts);
  assert.ok(counts.same! > 5_000 && counts['both refuse']! > 3_000, said);
  DIFFERENT.forEach(({ setting }, i) => assert.ok(counts[i]! >= 5, `${setting}: ${said}`));
});

test('an unknown CHARTER_ name stops it, by name', { skip }, async () => {
  const names = ['CHARTER_DOOR_PROT', 'CHARTER_', 'CHARTER_PAGES_DIR', 'CHARTER_CORE_PAID', 'CHARTER_door_port', 'CHARTER_OUT_RPC'];
  const got = await ours([
    ...names.map((name) => ({ ...LEAST, [name]: 'secret-words' })),
    // It is said before what else is wrong, and also if it is empty.
    { CHARTER_DOOR_PORT: 'x', CHARTER_DOOR_PROT: '' },
    { ...LEAST, PATH: 'x', X402_OTHER: 'x', charter_x: 'x', XCHARTER_Y: 'x' },
  ]);
  names.forEach((name, i) => assert.deepEqual(got[i], { refusal: `${name} is not a setting of charter-door` }));
  assert.deepEqual(got[names.length], { refusal: 'CHARTER_DOOR_PROT is not a setting of charter-door' });
  assert.ok('settings' in got.at(-1)!);
  // Each name in the example of the server's env file is known.
  const example = [...namesIn('deploy/door/door.env.example')].filter((name) => !['CHARTER_DOOR_HOME', 'CHARTER_HOME_SLEEP_MAX'].includes(name));
  assert.ok(example.length > 20);
  assert.deepEqual(example.filter((name) => !NAMES.includes(name)), []);
});

test('the TypeScript door itself, started with two wrong settings, names the same one', { skip }, async (t) => {
  // Each ends before it calls anybody. The files of the keys are not there, so nothing after the payer key is asked here.
  const wrong: Env = {
    CHARTER_DOOR_PORT: 'x', CHARTER_DOOR_TRUST_PROXY: 'x', CHARTER_LARGE_HOSTS: 'x', CHARTER_PROBES_PER_DAY: 'x', CHARTER_PROBE_CAPITAL_CAP: 'x', CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP: 'x',
    CHARTER_BOUNTIES_OPEN_AT: 'x', CHARTER_RECURRING_BOUNTIES: 'x', CHARTER_FIRST_PARTY_PAYERS: 'x', CHARTER_FUND_ADDRESS: 'x', CHARTER_REFERRAL_BPS: 'x', CHARTER_REFERRAL_HOSTS: 'x', CHARTER_ALLOW_ADDRESS: 'x',
  };
  const names = Object.keys(wrong);
  const envs = names.map((name, i) => ({ ...LEAST, CHARTER_DATA_DIR: folder(t), CHARTER_DOOR_PAYER_KEY_FILE: '/not/there', [name]: 'x', [names[(i * 5 + 3) % names.length]!]: 'x' }));
  const got = await ours(envs);
  const main = fileURLToPath(new URL('../door/main.ts', import.meta.url));
  await Promise.all([0, 1, 2, 3].map(async (lane) => {
    for (let i = lane; i < envs.length; i += 4) {
      const child = spawn(process.execPath, ['--import', 'tsx', main], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...envs[i] }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' });
      let said = '';
      child.stderr.on('data', (part: Buffer) => { said += part.toString(); });
      const [status] = (await once(child, 'close')) as [number | null];
      assert.equal(status, 1, said);
      const our = got[i]!;
      assert.ok('refusal' in our);
      assert.equal(/\bCHARTER_[A-Z_]+/.exec(said)?.[0], nameIn(our.refusal), said);
    }
  }));
});
