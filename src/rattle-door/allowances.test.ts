import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, serializeErc6492Signature, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { MAX_SIGNATURE_CHARS, USDC_BASE, type AllowanceState } from '../door/allowances.js';
import { seeded } from '../door/test-core.js';
import { DoorsDiffer, fromHere, sameAnswers, type Sent } from './both.js';
import { allowanceOf, ALLOWANCES, allows, BILLER, bills, DAY, filled, FUND, GRANTS, grantOf, homes, lines, madeId, pitch, pitchOf, ROOM, says, stopsIt as stops, tell, tokenOf } from './papers.js';
import { idOf } from './hours.js';
import { both, get, hash, skip } from './made.js';
import { home, homeOf, keyOf, openOf, offerId } from './rents.js';
import { BILLER_ADDRESS, BILLER_TOKEN, FUND_ADDRESS, POOR, RENTER } from './town.js';

const STATES = ['waiting', 'approved', 'active', 'short', 'spent_for_period', 'stopping', 'refused', 'ended', 'expired'] as const satisfies readonly AllowanceState[];
const token = (n: number | string): Record<string, string> => ({ 'x-allowance-token': typeof n === 'number' ? tokenOf(n) : n });
const seconds = (): number => Math.floor(Date.now() / 1000);

/** A permission as a wallet gives it, for a home of 7000 micro an hour. */
export const permissionOf = (n: number, more: object = {}, own: object = {}): Record<string, unknown> => ({
  signature: `0x${'ab'.repeat(65)}`, chainId: 8453, permissionHash: `0x${hash(`permission ${n}`)}`, ...more,
  permission: { account: RENTER.address, spender: BILLER_ADDRESS, token: USDC_BASE, allowance: '5208000', period: 2_592_000, start: seconds() - 60, end: seconds() + 30_000_000, salt: `0x${(n + 1).toString(16)}`, extraData: '0x', ...own },
});
const approves = (id: string, body: unknown): Sent => ({ method: 'POST', path: `/v1/allowances/${id}/permission`, body });

test('an allowance from its link to its end: what each party asks, sees and changes, and the lines of the file', { skip }, async () => {
  const it = await both({ files: (it) => homes(it, [{ ticks: 2 }]) });
  const seen = [get('/v1/allowances/$id'), get('/v1/allowances/$id', { 'x-allowance-token': '$token' }), get('/v1/biller/allowances', BILLER), get(`/v1/leases/${idOf(0)}`)];
  await sameAnswers(it, [
    get('/v1/biller/allowances', BILLER), { ...allows(0), keep: { other: 'allowanceId', others: 'ownerToken' } }, { ...allows(0, { image: 'charter-hermes', sshKeys: [`${keyOf(0)} a comment`] }), keep: { id: 'allowanceId', token: 'ownerToken' } }, ...seen,
    approves('$id', { ...permissionOf(1), more: 1, permission: { ...(permissionOf(1).permission as object), more: 1 } }), ...seen,
    // The link that lost, and one more for a home that has one.
    get('/v1/allowances/$other'), approves('$other', permissionOf(2)), approves('$id', permissionOf(2)), allows(0),
    bills('$id', { state: 'active', leaseId: idOf(0), lastPullTx: `0x${'1'.repeat(64)}`, hoursPaid: 3, creditMicro: '1', remainingMicro: '5', periodEndsAt: Date.now() + DAY, account: RENTER.address, reason: 'It goes on.' }), ...seen,
    bills('$id', { state: 'short' }), ...seen, bills('$id', { state: 'spent_for_period' }), ...seen, stops('$id'), stops('$id', { 'x-allowance-token': 'x' }), stops('$id', { 'x-allowance-token': '$token' }), stops('$id', { 'x-allowance-token': '$token' }), ...seen,
    bills('$id', { state: 'active' }), bills('$id', { endReason: 'stopped', state: 'ended' }), ...seen, stops('$id', { 'x-allowance-token': '$token' }), stops('$id', {}), allows(0),
    // A permission is good for one allowance, also after its end.
    { ...allows(0), keep: { third: 'allowanceId' } }, approves('$third', permissionOf(1)), approves('$third', permissionOf(1, {}, { account: RENTER.address.toLowerCase(), salt: '0x0002' })), approves('$third', permissionOf(1, {}, { account: POOR.address })), get('/v1/allowances/$third'),
  ]);
  for (const { said } of it.doors) assert.doesNotMatch(said!(), /ssh-ed25519|It goes on/);
});

test('an allowance is for a home whose newest paid lease is on the host that has its disk', { skip }, async () => {
  const now = Date.now();
  const at = (home: number, createdAt: number, more: object = {}): object => ({ homeId: homeOf(home), createdAt, ...more });
  const it = await both({
    hosts: 2,
    files: (it) => homes(it, [
      // Of home 0 the newer lease is on the other host, and of home 1 the newest on its own has no paid hour. Home 2 has none but on the other host, and home 3 none that was paid.
      { ticks: 1, more: at(0, now - 9000) }, { k: 1, ticks: 1, more: at(0, now - 1000) }, { ticks: 1, more: at(1, now - 9000, { fee: '2500' }) }, { ticks: 1, more: at(1, now - 8000, { fee: undefined }) }, { more: at(1, now - 1000) },
      { k: 1, ticks: 1, more: at(2, now - 9000) }, { more: at(3, now - 9000) }, { ticks: 1, more: at(4, now - 9000) }, { ticks: 1, more: at(5, now - 9000, { fee: '1' }) }, { ticks: 1, more: at(5, now - 9000, { fee: '2' }) },
    ] as never),
  });
  await sameAnswers(it, [
    ...[0, 1, 2, 3, 5, 30].flatMap((n) => [allows(n), get(`/v1/biller/homes/${homeOf(n)}`, BILLER)]), get('/v1/biller/homes/x', BILLER), get('/v1/biller/homes/__proto__', BILLER), get('/v1/biller/allowances', BILLER),
    // One more open, that nobody has paid, changes neither.
    openOf({ offerId: offerId(it), ...home(4) }), allows(4), get(`/v1/biller/homes/${homeOf(4)}`, BILLER),
  ]);
  for (const { dataDir } of it.doors) assert.equal(readFileSync(join(dataDir, ALLOWANCES), 'utf8').trim().split('\n').length, 4);
});

test('a home that no host has, or whose host is another, is no home', { skip }, async () => {
  const it = await both({ hosts: 2, files: (it) => {
    const files = homes(it, [{ ticks: 1 }, { ticks: 1 }, { ticks: 1 }]) as Record<string, any>;
    delete files['hosts.json'].homes[homeOf(0)];
    files['hosts.json'].homes[homeOf(1)] = it.hosts[1]!.id;
    return files;
  } });
  await sameAnswers(it, [0, 1, 2].flatMap((n) => [allows(n), get(`/v1/biller/homes/${homeOf(n)}`, BILLER)]));
});

test('what a request for an allowance may be', { skip }, async () => {
  const it = await both({ files: (it) => homes(it, [{ ticks: 1 }]) });
  await sameAnswers(it, [
    ...[undefined, [], '7', '', '{', {}, { image: 'x' }, { image: null }, { image: 'charter-rattle-home', sshKeys: [keyOf(0)] }, { sshKeys: [] }, { sshKeys: [keyOf(0), 7] }, { sshKeys: Array(9).fill(keyOf(0)) }].map((body): Sent => ({ method: 'POST', path: '/v1/allowances', body })),
    allows(0, { image: undefined, more: 1 }), allows(1), get('/v1/allowances'),
  ]);
});

test('an allowance that nobody approved ends after seven days, when anybody asks for one of its home', { skip }, async () => {
  const now = Date.now();
  const old = now - 7 * DAY;
  const all = [allowanceOf(0, {}, old - 5000), allowanceOf(1, {}, old + 60_000), allowanceOf(2, {}, old - 5000), allowanceOf(3, { state: 'approved' }, old - DAY), allowanceOf(4, { homeId: homeOf(5) }, old - 5000), allowanceOf(5, {}, old - 5000), allowanceOf(6, { homeId: homeOf(0) }, now - 1000), allowanceOf(7, { other: { a: 1 } } as object, old - 5000)];
  const it = await both({ files: (it) => homes(it, Array.from({ length: 8 }, () => ({ ticks: 1 })), { [ALLOWANCES]: lines(all) }) });
  await sameAnswers(it, [
    get(`/v1/allowances/${madeId(0)}`), get(`/v1/allowances/${madeId(1)}`), approves(madeId(2), permissionOf(1)), get(`/v1/allowances/${madeId(3)}`, token(3)), get(`/v1/allowances/${madeId(5)}`, token('x')), allows(7), get('/v1/biller/allowances', BILLER),
    stops(madeId(1), token(1)), stops(madeId(1), token(1)), get('/v1/biller/allowances', BILLER),
  ]);
});

test('each move of an allowance that there is and is not, and each field that the biller may change', { skip }, async () => {
  const all = STATES.flatMap((state, i) => STATES.map((_, k) => allowanceOf(i * 9 + k, { state })));
  const it = await both({ files: (it) => homes(it, [], { [ALLOWANCES]: lines([...all, allowanceOf(100, { state: 'active' }), allowanceOf(101, { state: 'active', order: 1, leaseId: 'f'.repeat(32) } as object)]) }) });
  await sameAnswers(it, all.map(({ allowanceId }, n) => bills(allowanceId, { state: STATES[n % 9] })), [], { quietMs: 0 });
  const patches: unknown[] = [
    undefined, [], '7', '', '{', {}, { state: 7 }, { state: 'toString' }, { endReason: 'x' }, ...['cancelled', 'stopped', 'home_gone', 'operator'].map((endReason) => ({ endReason })), ...['reason', 'account', 'lastPullTx', 'leaseId'].flatMap((k) => [{ [k]: 'é'.repeat(2000) }, { [k]: 'x'.repeat(2001) }, { [k]: null }, { [k]: '' }]),
    ...['remainingMicro', 'creditMicro'].flatMap((k) => ['0', '007', '9'.repeat(78), '9'.repeat(79), '', '-1', '1.0', '1\n', 5].map((v) => ({ [k]: v }))),
    ...['periodEndsAt', 'hoursPaid'].flatMap((k) => ['0', '1.0', '1e3', '-0', '1.5', '-1', '1e400', '9007199254740991', '"3"', 'null'].map((v) => `{"${k}":${v}}`)), '{"periodEndsAt":9007199254740992}',
    { signed: {} }, { tickMicro: '1' }, { zzz: 1, state: 'x' }, '{"b":1,"2":1}', '{"reason":"a","reason":"b"}', { reason: 'r', leaseId: 'l', creditMicro: '1', hoursPaid: 2, account: 'a' },
  ];
  await sameAnswers(it, [100, 101].flatMap((n) => patches.map((body) => bills(madeId(n), body))), [], { quietMs: 0 });
  await sameAnswers(it, [bills('x', []), get('/v1/biller/allowances', BILLER), get(`/v1/allowances/${madeId(100)}`), get(`/v1/allowances/${madeId(101)}`, token(101))]);
  const large = await Promise.all([0, 1].map((n) => tell(it, n, bills(madeId(100), { hoursPaid: 2 ** 53 }))));
  // A number that JavaScript would round is refused by this door alone.
  assert.deepEqual(large.map(({ status }) => status), [200, 400]);
});

test('who may stop one, and who sees what of it, by a token', { skip }, async () => {
  const all = STATES.map((state, n) => allowanceOf(n, { state, reason: 'r', leaseId: 'c'.repeat(32), account: RENTER.address, tickMicro: n === 3 ? '0123' : '7000' }));
  const it = await both({ files: (it) => homes(it, [], { [ALLOWANCES]: lines(all) }) });
  await sameAnswers(it, [
    ...all.flatMap((_, n) => [get(`/v1/allowances/${madeId(n)}`), get(`/v1/allowances/${madeId(n)}`, token(n)), stops(madeId(n), token(n)), get(`/v1/allowances/${madeId(n)}`, token(n))]),
    ...[tokenOf(1), '', `${tokenOf(2)}x`, `${tokenOf(2)}, ${tokenOf(2)}`].flatMap((it) => [get(`/v1/allowances/${madeId(2)}`, token(it)), stops(madeId(2), token(it))]),
    get('/v1/allowances/x', token(2)), stops('x', token(2)), stops(madeId(2)), stops(madeId(2), token(2), '7'), approves('x', permissionOf(1)), approves(madeId(2), {}), get(`/v1/allowances/${madeId(2)}/stop`), get(`/v1/allowances/${madeId(2)}/else`),
  ]);
});

test('the biller\'s routes are for whoever has its word, and all of them need both settings', { skip }, async () => {
  const files = { [ALLOWANCES]: lines([allowanceOf(0)]) };
  const it = await both({ files: (it) => homes(it, [], files) });
  const routes = (headers: Record<string, string>): Sent[] => [get('/v1/biller/allowances', headers), bills('x', {}, headers), get('/v1/biller/homes/x', headers)];
  const words = ['', 'Bearer ', `Bearer  ${BILLER_TOKEN}`, `bearer ${BILLER_TOKEN}`, BILLER_TOKEN, `Bearer ${BILLER_TOKEN}x`, `Bearer ${BILLER_TOKEN.slice(1)}`, `Bearer ${BILLER_TOKEN}, Bearer ${BILLER_TOKEN}`, FUND.authorization, `Bearer ${'x'.repeat(12_000)}`, `Bearer ${BILLER_TOKEN}`];
  await sameAnswers(it, [...routes({}), ...words.flatMap((authorization) => routes({ authorization }))]);
  for (const settings of [{ CHARTER_ALLOW_TOKEN_FILE: '' }, { CHARTER_ALLOW_ADDRESS: '' }] as Record<string, string>[]) {
    const off = await both({ settings, files: (it) => homes(it, [{ ticks: 1 }], { ...files, [GRANTS]: lines([grantOf(0, { state: 'active', paidHours: 700, leaseId: idOf(0) })]) }) });
    await sameAnswers(off, [...routes(BILLER), allows(0), get(`/v1/allowances/${madeId(0)}`), approves(madeId(0), permissionOf(1)), stops(madeId(0), token(0)), get(`/v1/grants/${madeId(0)}`, { 'x-grant-token': tokenOf(0) })]);
  }
});

test('from hour 672 on the owner of a grant gets a link to keep the home: one, also of many reads at once', { skip }, async () => {
  const active = (n: number, more: object = {}): object => grantOf(n, { state: 'active', paidHours: 672, leaseId: idOf(n), ...more });
  const old = Date.now() - 8 * DAY;
  const it = await both({ files: (it) => homes(it, Array.from({ length: 12 }, () => ({ ticks: 1 })), {
    [GRANTS]: lines([
      active(0), active(1, { paidHours: 671 }), active(2, { leaseId: undefined }), active(3, { state: 'completed' }), active(4), active(5), active(6), active(7, { leaseId: 'c'.repeat(32) }), active(8, { leaseId: '' }), active(9, { image: 'charter-hermes', sshKeys: [keyOf(9), keyOf(10)], homeId: hash('x').slice(0, 16) }), active(10), active(11),
    ]),
    // Of others: one that waits, one that waits too long, and one that was approved.
    [ALLOWANCES]: lines([allowanceOf(4), allowanceOf(5, {}, old), allowanceOf(6, { state: 'approved' }), allowanceOf(20, { homeId: homeOf(6) }, old)]),
  }) });
  const owner = (n: number): Sent => get(`/v1/grants/${madeId(n)}`, { 'x-grant-token': tokenOf(n) });
  await sameAnswers(it, [
    ...Array.from({ length: 11 }, (_, n) => owner(n)), owner(0), owner(4), get(`/v1/grants/${madeId(0)}`), get('/v1/grants'),
    // It gets another one once its link was used or stopped, or the grant's state is another.
    { ...owner(0), keep: { id: 'keepHome.allowanceId', token: 'keepHome.ownerToken' } }, stops('$id', { 'x-allowance-token': '$token' }), { ...owner(0), keep: { id: 'keepHome.allowanceId' } }, owner(0), approves('$id', permissionOf(1)), owner(0), get('/v1/biller/allowances', BILLER),
    says(madeId(4), { state: 'completed' }), owner(4),
  ]);
  const count = (): number => readFileSync(join(it.doors[1]!.dataDir, ALLOWANCES), 'utf8').split('\n').filter((line) => line.includes(`"${homeOf(11)}"`)).length;
  assert.equal(count(), 0);
  const all = await Promise.all(Array.from({ length: 24 }, () => tell(it, 1, owner(11))));
  assert.equal(new Set(all.map(({ body }) => JSON.parse(body).keepHome.allowanceId)).size, 1);
  assert.equal(new Set(all.map(({ body }) => JSON.parse(body).keepHome.ownerToken)).size, 1);
  assert.equal(count(), 1);
  const paged = await both({ settings: { CHARTER_ALLOW_PAGE_URL: 'https://example.com/ok' }, files: (it) => homes(it, [{ ticks: 1 }], { [GRANTS]: lines([active(0)]) }) });
  await sameAnswers(paged, [owner(0), allows(0)]);
});

test('no new allowance is taken once the records need more than 16 MiB, last of all checks, but for the link to keep a home, and what is on record goes on', { skip, timeout: 300_000 }, async () => {
  const own = [allowanceOf(40, { homeId: homeOf(1) }), allowanceOf(41, { homeId: homeOf(2), state: 'approved' })];
  const older = lines([allowanceOf(40, { homeId: homeOf(1), reason: 'x'.repeat(100_000) })]);
  const it = await both({ files: (it) => homes(it, Array.from({ length: 5 }, () => ({ ticks: 1 })), {
    [GRANTS]: lines([grantOf(3, { state: 'active', paidHours: 672, leaseId: idOf(3) })]),
    [ALLOWANCES]: older + lines(own) + filled(ROOM - lines(own).length, (n, more) => allowanceOf(n, { homeId: homeOf(n + 50), state: 'ended', ...more })),
  }) });
  const keeps = get(`/v1/grants/${madeId(3)}`, { 'x-grant-token': tokenOf(3) });
  await sameAnswers(it, [
    // There is no byte more than the bound yet.
    { ...allows(0), keep: { id: 'allowanceId', token: 'ownerToken' } },
    allows(4), allows(2), allows(30), allows(0, { image: 'x' }), keeps, keeps, approves('$id', permissionOf(1)), bills('$id', { state: 'active', hoursPaid: 1 }), stops('$id', { 'x-allowance-token': '$token' }), stops(madeId(40), token(40)), get('/v1/biller/allowances', BILLER), allows(4),
  ], [], { quietMs: 0 });
  for (const door of [0, 1]) {
    const { status, body } = await tell(it, door, allows(4, {}, { 'x-forwarded-for': '198.51.100.99' }));
    assert.deepEqual([status, body], [503, '{"error":"full"}'], it.doors[door]!.kind);
    const text = readFileSync(join(it.doors[door]!.dataDir, ALLOWANCES), 'utf8');
    assert.deepEqual([text.includes(`"${homeOf(4)}"`), text.includes(`"${homeOf(3)}"`)], [false, true]);
  }
});

test('an allowance that expired has no key lines after a start, and every other keeps them', { skip }, async () => {
  const all = [...STATES.map((state, n) => allowanceOf(n, { state })), allowanceOf(20, { state: 'expired', sshKeys: [] }), allowanceOf(21, {}, Date.now() - 8 * DAY)];
  const it = await both({ files: (it) => homes(it, [], { [ALLOWANCES]: lines(all) }) });
  await sameAnswers(it, [get(`/v1/allowances/${madeId(8)}`, token(8))]);
  for (const { dataDir } of it.doors) {
    const now = readFileSync(join(dataDir, ALLOWANCES), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { homeId: string; sshKeys: string[] });
    assert.deepEqual(now.flatMap(({ sshKeys }, n) => (sshKeys.length === 0 ? [n] : [])), [8, 9]);
    assert.deepEqual(now.map(({ homeId }) => homeId), all.map(({ homeId }) => homeId));
  }
});

test('a home that a grant or an allowance pays says so in its lease', { skip }, async () => {
  const it = await both({ files: (it) => homes(it, Array.from({ length: 5 }, () => ({ ticks: 1 })), {
    [GRANTS]: lines([grantOf(0, { state: 'active' }), grantOf(1, { state: 'approved_waiting' })]), [ALLOWANCES]: lines([allowanceOf(1, { state: 'approved' }), allowanceOf(2, { state: 'active' }), allowanceOf(3, { state: 'short' }), allowanceOf(0, { state: 'active' })]),
  }) });
  await sameAnswers(it, [...[0, 1, 2, 3, 4].flatMap((n) => [get(`/v1/leases/${idOf(n)}`), get(`/v1/biller/homes/${homeOf(n)}`, BILLER)]), bills(madeId(2), { state: 'stopping' }), get(`/v1/leases/${idOf(2)}`), says(madeId(1), { state: 'active' }), get(`/v1/leases/${idOf(1)}`), pitch(pitchOf(9))]);
});

// The door does not judge a signature: that of a smart wallet can't be judged without the chain. It looks at its form, and the biller and the contract judge it.
test('1,000 permissions, half of them wrong in a way that is known: the same answer at both doors', { skip, timeout: 600_000 }, async (t) => {
  const below = seeded(1010);
  const pick = <T>(all: readonly T[]): T => all[below(all.length)]!;
  const T0 = seconds();
  const [U160, U256] = [2n ** 160n, 2n ** 256n];
  /** Each names the refusal that it is to reach, and changes the body or what is in its permission. */
  const WRONG: Array<[RegExp, (body: any) => unknown]> = [
    [/^body must be/, () => pick(['[]', '[{}]', JSON.stringify([permissionOf(1)])])],
    [/^signature must/, (b) => ({ ...b, signature: pick([undefined, null, 7, '', '0x', '0xa', '0xabc', 'abcd', '0Xabcd', '0xabcg', ' 0xabcd', '0xabcd\n', `0x${'a'.repeat(MAX_SIGNATURE_CHARS)}`]) })],
    [/^chainId must/, (b) => ({ ...b, chainId: pick([undefined, null, '8453', 1, 8453.5, -8453, 84532]) })],
    [/^permissionHash must/, (b) => ({ ...b, permissionHash: pick([null, 7, '0x', `0x${'a'.repeat(63)}`, `0x${'a'.repeat(65)}`, 'a'.repeat(66)]) })],
    [/^permission must/, (b) => ({ ...b, permission: pick([undefined, null, 7, 'x', [], [1]]) })],
    ...([
      [/^account must/, 'account', [undefined, null, 7, '0x1', 'x', `${RENTER.address}0`, RENTER.address.replace('0x', '0X')]], [/^spender is not/, 'spender', [undefined, 7, '', RENTER.address, FUND_ADDRESS, `${BILLER_ADDRESS} `]], [/^token must/, 'token', [undefined, null, '0x', RENTER.address, `${USDC_BASE}0`]],
      [/^period must/, 'period', [undefined, null, '2592000', 2_592_001, 0, 86_400]], [/^allowance must be a decimal/, 'allowance', [undefined, 5_208_000, '', '-1', '1.0', '0x10', '5208000 ', '9'.repeat(79)]], [/^allowance must fit/, 'allowance', [String(U160), '9'.repeat(78), `0${U160 + 1n}`]],
      [/^allowance must be at least/, 'allowance', ['0', '5039999', '0005039999', '1']], [/^start must be/, 'start', [undefined, null, '1', 1.5, -1, 2 ** 48, 1e300, -1e300]], [/^start must not/, 'start', [T0 + 90_000, 2 ** 48 - 1]], [/^end must be a unix/, 'end', [undefined, null, '1', T0 + 9_000_000.5, 2 ** 48, 1e300, -1e300, -0.5]],
      [/^end must be in/, 'end', [0, -1, -5e9, T0 - 1, T0 - 90_000]], [/^salt must/, 'salt', [undefined, 7, '', '0x', '12', '0xg', `0x${'a'.repeat(129)}`, `0x${U256.toString(16)}`, `0x${'0'.repeat(63)}1${'0'.repeat(64)}`]], [/^extraData must/, 'extraData', [undefined, null, '', '0x0', 'ab', `0x${'ab'.repeat(1025)}`]],
    ] as const).map(([refusal, name, values]): [RegExp, (body: any) => unknown] => [refusal, (b) => ({ ...b, permission: { ...b.permission, [name]: pick(values as readonly unknown[]) } })]),
    [/^end must be after/, (b) => ({ ...b, permission: { ...b.permission, start: T0 + 400, end: T0 + 400 - below(100) } })],
  ];
  // As wallets sign: by a key, by a passkey behind a contract, and by a wallet that is not yet on the chain.
  const wrapped = async (n: number): Promise<Hex> => {
    const signature = await privateKeyToAccount(`0x${hash(`wallet ${n}`)}`).signMessage({ message: `permission ${n}` });
    if (n % 3 === 0) return signature;
    const passkey = encodeAbiParameters([{ type: 'tuple', components: [{ type: 'uint256' }, { type: 'bytes' }] }] as never, [[BigInt(n % 5), `0x${'5a'.repeat(200 + below(900))}`]] as never);
    return n % 3 === 1 ? passkey : serializeErc6492Signature({ address: BILLER_ADDRESS as Hex, data: `0x${'c0de'.repeat(1 + below(2000))}`, signature: passkey });
  };
  // Each is of another home, so that no approval ends the link of the next one.
  const waiting = Array.from({ length: 1000 }, (_, n) => allowanceOf(n, { homeId: hash(`home ${n}`).slice(0, 16) }));
  const it = await both({ files: (it) => homes(it, [], { [ALLOWANCES]: lines(waiting) }) });
  const reached = new Map<string, number>();
  let [good, longest] = [0, 0];
  const bodies: Array<{ sent: Sent; wants?: RegExp }> = [];
  for (let n = 0; n < 1000; n++) {
    const signature = await wrapped(n);
    const base = permissionOf(n, { signature, ...(n % 4 ? {} : { permissionHash: undefined }) }, {
      account: pick([RENTER.address, RENTER.address.toLowerCase(), POOR.address]), spender: pick([BILLER_ADDRESS, BILLER_ADDRESS.toUpperCase().replace('0X', '0x')]), token: pick([USDC_BASE, USDC_BASE.toLowerCase(), USDC_BASE.toUpperCase()]),
      allowance: pick(['5040000', '00005040000', '5208000', String(U160 - 1n), `${'0'.repeat(20)}9999999`]), start: pick([0, T0, T0 + 400, T0 - 9_000_000]), end: pick([T0 + 90_000, 2 ** 48 - 1]),
      salt: pick([`0x${hash(`salt ${n}`)}`, `0x${'0'.repeat(64)}${hash(`salt ${n}`)}`, `0x${n.toString(16)}F`]), extraData: pick(['0x', '0xAB', `0x${'cd'.repeat(1024)}`]),
    });
    const wrong = n % 2 ? WRONG[(n >> 1) % WRONG.length]! : undefined;
    let text = wrong ? wrong[1](base) : base;
    if (typeof text !== 'string') text = JSON.stringify(text);
    // The same numbers in other words, and members twice, of which the last counts.
    if (!wrong && n % 8 === 0) text = (text as string).replace('"chainId":8453', '"chainId":84.53e2').replace('"period":2592000', '"period":2592000.0');
    if (n % 16 === 2) text = (text as string).replace('{', '{"signature":7,"__proto__":{"chainId":8453},');
    longest = Math.max(longest, signature.length);
    bodies.push({ sent: approves(madeId(n), text), ...(wrong ? { wants: wrong[0] } : {}) });
  }
  for (const { sent, wants } of bodies) {
    const [a, b] = await Promise.all([tell(it, 0, sent), tell(it, 1, sent)]);
    if (a.status !== b.status || a.body !== b.body) throw new DoorsDiffer([{ asked: String(sent.body).slice(0, 600), where: 'body', a: a.body, b: b.body }]);
    assert.equal(a.status, wants ? 400 : 200, `${a.body} ${String(sent.body).slice(0, 300)}`);
    if (!wants) { good++; continue; }
    const { error } = JSON.parse(a.body) as { error: string };
    assert.match(error, wants);
    reached.set(error, (reached.get(error) ?? 0) + 1);
  }
  const files = it.doors.map(({ dataDir }) => readFileSync(join(dataDir, ALLOWANCES), 'utf8').replace(/"updatedAt":\d+/g, '"updatedAt":0'));
  assert.equal(files[1], files[0]);
  t.diagnostic(`${good} taken, the longest signature ${longest} characters, refusals: ${JSON.stringify([...reached.values()])}`);
  assert.equal(good, 500);
  assert.equal(reached.size, WRONG.length);
  assert.ok([...reached.values()].every((n) => n >= 10), JSON.stringify([...reached]));
});

test('each door goes on with the files of the other', { skip, timeout: 240_000 }, async () => {
  const it = await both({ files: (it) => homes(it, [{ ticks: 1 }, { ticks: 1 }], { [ALLOWANCES]: lines([allowanceOf(0), allowanceOf(1)]) }) });
  await sameAnswers(it, [approves(madeId(0), permissionOf(0)), bills(madeId(0), { creditMicro: '5', state: 'active', account: RENTER.address }), stops(madeId(1), token(1))]);
  const files = it.doors.map(({ dataDir }) => join(dataDir, ALLOWANCES)) as [string, string];
  await Promise.all(it.doors.map((door) => door.stop()));
  const [a, b] = files.map((file) => readFileSync(file)) as [Buffer, Buffer];
  writeFileSync(files[0], b);
  writeFileSync(files[1], a);
  await Promise.all(it.doors.map((door) => door.start()));
  await fromHere(it);
  await sameAnswers(it, [get('/v1/biller/allowances', BILLER), get(`/v1/allowances/${madeId(0)}`, token(0)), bills(madeId(0), { hoursPaid: 9, state: 'short' }), approves(madeId(1), permissionOf(0)), allows(1), get(`/v1/allowances/${madeId(0)}`)]);

});
