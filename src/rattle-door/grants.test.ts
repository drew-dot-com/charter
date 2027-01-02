import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameAnswers, type Sent } from './both.js';
import { allowanceOf, allows, DAY, filled, FUND, FUND_FILE, GRANTS, grantOf, homes, lines, madeId, openFund, pitch, pitchOf, reports, ROOM, says, tell, tokenOf } from './papers.js';
import { USDC_BASE } from '../door/allowances.js';
import { HOUR, idOf } from './hours.js';
import { noStrace } from './killed.js';
import { both, get, skip } from './made.js';
import { homeOf, keyOf } from './rents.js';
import { BILLER_ADDRESS, FUND_ADDRESS, FUND_TOKEN, RENTER } from './town.js';

const STATES = ['queued', 'declined', 'approved_waiting', 'active', 'completed', 'ended_early', 'stopped', 'expired'] as const;
const EMPTY = { [GRANTS]: '', 'optin-codes.jsonl': '' };
const token = (n: number | string): Record<string, string> => ({ 'x-grant-token': typeof n === 'number' ? tokenOf(n) : n });

test('a grant from its pitch to its end: what each party asks, sees and changes, and the lines of the file', { skip }, async () => {
  const it = await both({ files: () => EMPTY });
  const report = { address: FUND_ADDRESS, balanceMicro: '7000000', grantsLeft: 2, open: true };
  const seen: Sent[] = [get('/v1/grants/$id'), get('/v1/grants/$id', { 'x-grant-token': '$token' }), get('/v1/grants'), get('/v1/fund/grants', FUND), get('/v1/fund/queue', FUND)];
  await sameAnswers(it, [
    // Nobody has said yet that there is money.
    get('/v1/grants'), pitch(pitchOf(0)), reports(report), get('/v1/grants'), get('/v1/fund/queue', FUND),
    pitch(pitchOf(0, { link: 'HTTPS://Example.com/a b?c=d#e', foundVia: ' a friend ', name: '  Émile 🦊 ' }), undefined), pitch(pitchOf(1, { image: undefined }), undefined),
    { ...pitch(pitchOf(2, { image: 'charter-hermes', name: 'Two' })), keep: { id: 'grantId', token: 'grantToken' } }, ...seen,
    says('$id', { reason: 'It is clear.', state: 'approved_waiting', summary: 'A shop.' }), ...seen,
    // The fund has said yes to this home, so there is no second one.
    pitch(pitchOf(2)),
    says('$id', { leaseId: 'c'.repeat(32), state: 'active' }), says('$id', { paidHours: 5 }), says('$id', {}), says('$id', { renewedByGrantee: true, paidHours: 6 }), ...seen,
    says('$id', { state: 'declined' }), says('$id', { state: 'completed', reason: 'It is over.' }), says('$id', { state: 'active' }), ...seen, says('$id', { state: 'completed', summary: 'Once more.' }),
    says('0'.repeat(32), { state: 'declined' }), says('$id', { state: 'gone' }),
    reports({ ...report, open: false }), pitch(pitchOf(5)), get('/v1/grants'), reports(report), pitch(pitchOf(5)),
  ]);
  const last = readFileSync(join(it.doors[1]!.dataDir, GRANTS), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-2);
  // What came later stands after the rest, in the order in which it came.
  assert.deepEqual(Object.keys(last).slice(-5), ['updatedAt', 'reason', 'summary', 'decidedAt', 'leaseId']);
  for (const { said } of it.doors) assert.doesNotMatch(said!(), /shop|Émile|Two|ssh-ed25519|a friend/);
});

test('who is told what of a grant: by a token, by a wrong, an empty, a doubled and a long one, and by none', { skip }, async () => {
  const all = STATES.map((state, n) => grantOf(n, { state, leaseId: n % 2 ? 'd'.repeat(32) : undefined, foundVia: 'made up', decidedAt: 1_766_000_000_000 + n, summary: `Summary ${n}`, more: { a: [1, null] } } as object));
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines(all), [FUND_FILE]: openFund() }) });
  const double = async (door: number, first: string, second: string): Promise<unknown> => {
    const { status, body } = await tell(it, door, { method: 'GET', path: `/v1/grants/${madeId(3)}`, headers: { 'x-grant-token': first, 'X-Grant-Token': second } });
    return [status, body];
  };
  await sameAnswers(it, [
    ...all.flatMap((_, n) => [get(`/v1/grants/${madeId(n)}`), get(`/v1/grants/${madeId(n)}`, token(n))]),
    ...[tokenOf(4), '', 'x', `${tokenOf(3)} `, tokenOf(3).toUpperCase(), `${tokenOf(3)}, ${tokenOf(3)}`, 'y'.repeat(6000)].map((it) => get(`/v1/grants/${madeId(3)}`, token(it))),
    get('/v1/grants/x'), get('/v1/grants/x', token(3)), get('/v1/grants/__proto__'), get(`/v1/grants/${madeId(3).toUpperCase()}`), get(`/v1/grants/${madeId(3).replace('a', '%61')}`), get(`/V1/Grants/${madeId(3)}/`),
    { method: 'HEAD', path: `/v1/grants/${madeId(3)}`, headers: token(3) }, { method: 'HEAD', path: '/v1/grants' }, { method: 'DELETE', path: `/v1/grants/${madeId(3)}` },
  ]);
  for (const [first, second] of [[tokenOf(3), tokenOf(3)], [tokenOf(3), 'x'], ['x', tokenOf(3)]] as const) {
    const [a, b] = await Promise.all([double(0, first, second), double(1, first, second)]);
    assert.deepEqual(b, a);
    assert.deepEqual(b, [403, '{"error":"bad_token"}']);
  }
});

test('what a pitch may be: each field at its limits, wrong kinds, members named twice, and halves of a pair', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund() }) });
  const half = String.fromCharCode(0xd83e);
  const fox = '🦊';
  const text = (raw: string): string => JSON.stringify(pitchOf(9)).replace(/^\{/, `{${raw},`);
  const bad: unknown[] = [
    ...['name', 'pitch', 'link', 'foundVia'].flatMap((k) => [half, `${half}x`, `x${String.fromCharCode(0xdd8a)}`, `${fox}${half}`].map((it) => pitchOf(9, { [k]: it }))),
    // Two of them: the first of the four names is told, whatever the order in the body.
    { link: half, name: half, ...pitchOf(9, { pitch: half }), ...{} }, { foundVia: half, link: half, pitch: 'p' }, pitchOf(9, { name: half, sshKeys: 7 }), pitchOf(9, { more: half, name: '' }), pitchOf(9, { name: [half] }), pitchOf(9, { image: half }),
    pitchOf(9, { sshKeys: [`${keyOf(9)} ${half}`] }),
    undefined, {}, [], [1], '', '7', 'null', '"x"', '{', '[{}]', '{"name":"\\ud83e","name":"x"}', '{"name":"x","name":"\\ud83e"}',
    ...[undefined, null, 7, '', ' \t\u00a0\ufeff', '\u0085', 'n'.repeat(81), `${fox.repeat(40)}n`, {}].map((name) => pitchOf(9, { name, link: 7 })),
    ...[undefined, null, '', '\u2003', 'p'.repeat(2001), fox.repeat(1001), true].map((it) => pitchOf(9, { pitch: it })),
    ...[null, '', 'charter-rattle-home', 'Charter-Home', 1].map((image) => pitchOf(9, { image })),
    ...[undefined, null, [], 'x', ['x'], [7], Array(9).fill(keyOf(1)), [`${keyOf(1)}\n`, 'ssh-ed25519 AAAA']].map((sshKeys) => pitchOf(9, { sshKeys })),
    ...[null, 7, '', 'x', 'http://example.com', 'https://', 'https://a:b@example.com/', 'https://a@example.com', 'https://:@example.com:99999/', 'ftp://example.com', 'https://example.com/'.padEnd(201, 'a'), `https://example.com/${'é'.repeat(100)}`, 'https://exa mple.com'].map((link) => pitchOf(9, { link })),
    ...[null, 7, 'f'.repeat(201)].map((foundVia) => pitchOf(9, { foundVia })),
  ];
  const good: unknown[] = [
    pitchOf(10, { name: `  ${'n'.repeat(78)}` }), pitchOf(11, { name: fox.repeat(40) }), pitchOf(12, { pitch: 'p'.repeat(2000) }), pitchOf(13, { pitch: ` ${fox.repeat(999)}\u2028` }), pitchOf(14, { foundVia: ' \u3000' }), pitchOf(15, { foundVia: `${'f'.repeat(199)} ` }),
    pitchOf(16, { sshKeys: [`${keyOf(17)} me@example.com`, keyOf(16), ` ${keyOf(17)}`] }), pitchOf(18, { link: 'https:\\\\EXAMPLE.com:443\\a\\..\\b' }), pitchOf(19, { link: ' https://@example.com\t' }), pitchOf(20, { more: half, state: 'active', grantId: 'x' }),
    text('"name":"first","__proto__":{"pitch":"x"}'), pitchOf(21, { name: 'a\u0000b\u007f"\\' }), pitchOf(22, { link: `https://example.com/${'é'.repeat(30)}` }), pitchOf(23, { link: 'https://münchen.example/ä?ä#ä' }),
  ];
  await sameAnswers(it, [...bad.map((body) => pitch(body)), ...good.map((body) => pitch(body)), get('/v1/grants'), get('/v1/fund/grants', FUND)]);
  assert.equal(readFileSync(join(it.doors[1]!.dataDir, GRANTS), 'utf8').trim().split('\n').length, good.length);
});

test('five pitches and asks for an allowance from one address in an hour, also those that are refused, and the sixth is a 429', { skip }, async () => {
  const it = await both({ files: (it) => homes(it, [{ ticks: 1 }]) });
  const from = (n: number): Record<string, string> => ({ 'x-forwarded-for': `198.51.100.${n}` });
  const allowance = (n: number): Sent => ({ method: 'POST', path: '/v1/allowances', headers: from(n), body: { sshKeys: [keyOf(0)] } });
  await sameAnswers(it, [
    pitch(pitchOf(1), from(1)), pitch({}, from(1)), allowance(1), allowance(1), pitch(pitchOf(2), from(1)), pitch(pitchOf(3), from(1)), allowance(1), pitch({}, from(1)),
    pitch(pitchOf(3), from(2)),
    // The last one counts, as the door has one proxy before it.
    pitch(pitchOf(4), { 'x-forwarded-for': '198.51.100.2, 198.51.100.1' }), pitch(pitchOf(4), { 'x-forwarded-for': '198.51.100.1, 198.51.100.3' }),
    get('/v1/grants', from(1)),
  ]);
});

test('50 pitches wait at the most, and one that is decided makes room', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: lines([...Array.from({ length: 49 }, (_, n) => grantOf(n)), grantOf(60, { state: 'declined' })]) }) });
  await sameAnswers(it, [pitch(pitchOf(50)), pitch(pitchOf(51)), pitch({}), says(madeId(7), { state: 'declined' }), pitch(pitchOf(51)), pitch(pitchOf(52)), get('/v1/fund/queue', FUND)]);
});

test('no new pitch is taken once the records need more than 16 MiB, last of all checks, and what is on record goes on', { skip, timeout: 300_000 }, async () => {
  // Beside those that fill the file one in each state, and an older line of one, which does not count.
  const own = [grantOf(40), grantOf(41, { state: 'approved_waiting' }), grantOf(42, { state: 'active' })];
  const older = lines([grantOf(40, { pitch: 'x'.repeat(100_000) })]);
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: older + lines(own) + filled(ROOM - lines(own).length, (n, more) => grantOf(n, { state: 'declined', ...more })) }) });
  await sameAnswers(it, [
    // There is no byte more than the bound yet.
    { ...pitch(pitchOf(43)), keep: { id: 'grantId', token: 'grantToken' } },
    pitch(pitchOf(44)), pitch({}), pitch(pitchOf(41)), get('/v1/grants/$id', { 'x-grant-token': '$token' }),
    says('$id', { state: 'approved_waiting', summary: 'A shop.' }), says(madeId(42), { paidHours: 5 }), says(madeId(40), { state: 'declined', reason: 'No.' }), get('/v1/fund/queue', FUND), pitch(pitchOf(45)),
    reports({ address: FUND_ADDRESS, balanceMicro: '7000000', grantsLeft: 2, open: false }), pitch(pitchOf(45)),
  ], [], { quietMs: 0 });
  for (const door of [0, 1]) {
    const from = { 'x-forwarded-for': '198.51.100.99' };
    await tell(it, door, reports({ address: FUND_ADDRESS, balanceMicro: '7000000', grantsLeft: 2, open: true }));
    const { status, body } = await tell(it, door, pitch(pitchOf(46), from));
    assert.deepEqual([status, body], [503, '{"error":"full"}'], it.doors[door]!.kind);
    assert.ok(!readFileSync(join(it.doors[door]!.dataDir, GRANTS), 'utf8').includes(keyOf(46)));
  }
});

test('30 days after its pitch a grant that was declined has no key lines, and at the start the file has none', { skip }, async () => {
  const old = Date.now() - 30 * DAY;
  const all = [...STATES.map((state, n) => grantOf(n, { state }, old - 5000)), ...STATES.map((state, n) => grantOf(n + 10, { state }, old + 600_000)), grantOf(20, { state: 'declined', pitch: undefined }, old - 5000), grantOf(21, { state: 'declined', pitch: undefined, sshKeys: [] }, old - 5000)];
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines(all) }) });
  await sameAnswers(it, [get('/v1/grants'), get('/v1/fund/grants', FUND), get(`/v1/grants/${madeId(1)}`, token(1))]);
  for (const { dataDir } of it.doors) {
    const now = readFileSync(join(dataDir, GRANTS), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { homeId: string; sshKeys: string[] });
    assert.deepEqual(now.flatMap(({ sshKeys }, n) => (sshKeys.length === 0 ? [n] : [])), [1, 16, 17]);
    assert.deepEqual(now.map(({ homeId }) => homeId), all.map(({ homeId }) => homeId));
  }
});

test('a home with a grant that was approved gets no second one, whatever became of it, and one that was declined may ask again', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: lines(STATES.map((state, n) => grantOf(n, { state }))) }) });
  await sameAnswers(it, [...STATES.map((_, n) => pitch(pitchOf(n))), pitch(pitchOf(3, { sshKeys: [`${keyOf(3)} other`] })), pitch(pitchOf(3, { sshKeys: [keyOf(3), keyOf(30)] }))]);
});

test('what the fund said last counts for 10 minutes, and a file that says nothing lets nobody in', { skip }, async () => {
  const it = await both({ files: () => EMPTY });
  const now = Date.now();
  const files: unknown[] = [
    openFund({ reportedAt: now - 599_000 }), openFund({ reportedAt: now - 601_000 }), openFund({ open: false }), openFund({ open: 1 }), openFund({ grantsLeft: 0 }), openFund({ grantsLeft: -1 }), openFund({ grantsLeft: 1.5 }), openFund({ grantsLeft: '3' }), openFund({ reportedAt: undefined }),
    openFund({ address: 7 }), openFund({ balanceMicro: undefined }), openFund({ reportedAt: now + 9_000_000 }), openFund({ more: 1 }), '{"address"', '[]', 'null', '',
  ];
  let n = 0;
  for (const file of files) {
    for (const { dataDir } of it.doors) writeFileSync(join(dataDir, FUND_FILE), typeof file === 'string' ? file : JSON.stringify(file), { mode: 0o600 });
    await sameAnswers(it, [get('/v1/grants'), pitch(pitchOf(n++))], [], { quietMs: 0 });
  }
});

test('the fund\'s own routes are for whoever has its word: as Express reads the header', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines([grantOf(0)]) }) });
  const words = ['', 'Bearer', 'Bearer ', `Bearer  ${FUND_TOKEN}`, `bearer ${FUND_TOKEN}`, `BEARER ${FUND_TOKEN}`, `Bearer\t${FUND_TOKEN}`, FUND_TOKEN, `Basic ${FUND_TOKEN}`, `Bearer ${FUND_TOKEN}x`, `Bearer ${FUND_TOKEN.slice(0, -1)}`, `Bearer ${FUND_TOKEN} x`,
    `Bearer ${FUND_TOKEN}, Bearer ${FUND_TOKEN}`, `Bearer ${FUND_TOKEN.toUpperCase()}`, 'Bearer the-biller-of-the-town', `Bearer ${'x'.repeat(12_000)}`, `Bearer ${FUND_TOKEN}\u00e9`, `Bearer \u00ff${FUND_TOKEN}`, `Bearer ${FUND_TOKEN}`, ` Bearer ${FUND_TOKEN}  `];
  const routes = (headers: Record<string, string>): Sent[] => [get('/v1/fund/queue', headers), get('/v1/fund/grants?state=x', headers), says('x', {}, headers), reports({}, headers)];
  await sameAnswers(it, [
    ...routes({}), ...words.flatMap((authorization, n) => (n < 3 || n > words.length - 3 ? routes({ authorization }) : [routes({ authorization })[n % 4]!])),
    { method: 'HEAD', path: '/v1/fund/queue', headers: FUND }, { method: 'POST', path: '/v1/fund/queue', headers: FUND, body: {} }, { method: 'GET', path: '/v1/fund/public', headers: FUND }, get('/v1/fund/nothing', FUND), get('/V1/Fund/Queue/', FUND),
  ]);
  for (const { said } of it.doors) assert.ok(!said!().includes(FUND_TOKEN));
  const off = await both({ files: () => EMPTY, settings: { CHARTER_FUND_TOKEN_FILE: '', CHARTER_FUND_ADDRESS: '' } });
  await sameAnswers(off, [...routes(FUND), ...routes({}), get('/v1/grants'), pitch(pitchOf(0))]);
});

test('the queue gives the oldest pitch and how many grants are live, and the list those of one state', { skip }, async () => {
  const now = Date.now();
  const all = [
    grantOf(0, {}, now - 5 * HOUR), grantOf(1, { link: 'https://example.com/', foundVia: 'made up' }, now - 9 * HOUR), grantOf(2, { pitch: undefined }, now - 9 * HOUR), grantOf(3, { state: 'active', leaseId: 'e'.repeat(32) }), grantOf(4, { state: 'approved_waiting' }), grantOf(5, { state: 'completed' }),
  ];
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines(all) }) });
  const queries = [...STATES.map((state) => `state=${state}`), 'state=', 'state', 'state=x', 'state=toString', 'state=__proto__', 'state=active&state=active', 'state=active&more=1', 'more=1', 'state[]=x', 'State=x', '%73tate=x', 'state=%71ueued', 'state=act+ive', 'state=active%', 'state=%zz', '&&state=queued&', 'state=queued=x', '=x', ''];
  await sameAnswers(it, [
    ...queries.map((query) => get(`/v1/fund/grants?${query}`, FUND)), get('/v1/fund/queue', FUND),
    says(madeId(1), { state: 'declined' }), get('/v1/fund/queue', FUND), says(madeId(2), { state: 'approved_waiting' }), get('/v1/fund/queue', FUND), says(madeId(0), { state: 'declined' }), get('/v1/fund/queue', FUND),
  ]);
});

test('each move of a grant that there is and is not, and each field that the fund may change', { skip }, async () => {
  const all = STATES.flatMap((state, i) => STATES.map((_, k) => grantOf(i * 8 + k, { state })));
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines([...all, grantOf(100, { state: 'active' }), grantOf(101), grantOf(102, { state: 'active', order: 1, leaseId: 'f'.repeat(32) } as object)]) }) });
  await sameAnswers(it, all.map(({ grantId }, n) => says(grantId, { state: STATES[n % 8] })), [], { quietMs: 0 });
  const patches: unknown[] = [
    undefined, [], '7', '', '{', {}, { state: 7 }, { state: null }, { state: 'toString' }, { state: '__proto__' }, { summary: 's'.repeat(2000) }, { summary: 's'.repeat(2001) }, { summary: '🦊'.repeat(1000) }, { summary: null }, { reason: '' }, { leaseId: '' }, { leaseId: 'x"\u2028' },
    { paidHours: 0 }, '{"paidHours":1.0}', '{"paidHours":1e3}', '{"paidHours":-0}', '{"paidHours":-0.0}', '{"paidHours":1.5}', '{"paidHours":-1}', '{"paidHours":1e400}', '{"paidHours":9007199254740991}', { paidHours: '3' }, { renewedByGrantee: 1 }, { renewedByGrantee: true }, { renewedByGrantee: false },
    { decidedAt: 5 }, { grantId: 'x' }, { paidHours: 7, zzz: 1 }, { aaa: 1, state: 'x' }, '{"b":1,"2":1,"1":1}', '{"summary":"a","summary":"b"}', '{"summary":7,"summary":"b"}', '{"summary":"a","reason":"c","summary":7}', '{"__proto__":1}', '{"":1}', { 'a"b': 1 },
    { reason: 'r', summary: 's', leaseId: 'l', paidHours: 2, renewedByGrantee: true }, { tokenHash: 'x' },
  ];
  await sameAnswers(it, [100, 101, 102].flatMap((n) => patches.map((body) => says(madeId(n), body))), [], { quietMs: 0 });
  await sameAnswers(it, [says('x', []), says(madeId(101), { reason: 'first', state: 'approved_waiting', summary: 'then' }), get('/v1/fund/grants', FUND), get('/v1/grants')]);
});

test('what the fund may report', { skip }, async () => {
  const it = await both({ files: () => EMPTY });
  const good = { address: FUND_ADDRESS, balanceMicro: '5', grantsLeft: 1, open: true };
  await sameAnswers(it, [
    ...[undefined, [], '7', {}, good, { open: false, grantsLeft: 0, more: 1, balanceMicro: '0005', address: FUND_ADDRESS.toUpperCase().replace('0X', '0x') }, { ...good, balanceMicro: '9'.repeat(400) }].map((body) => reports(body)),
    ...[7, 'x', `${FUND_ADDRESS}0`, FUND_ADDRESS.replace('0x', '0X'), null].map((address) => reports({ ...good, address })), ...['', '-1', '1.0', 5, ' 1', '1\n', '٣'].map((balanceMicro) => reports({ ...good, balanceMicro })),
    ...[-1, 1.5, '1', null].map((grantsLeft) => reports({ ...good, grantsLeft })), ...['true', 1, null].map((open) => reports({ ...good, open })),
    ...['1.0', '1e1', '-0', '1e400', '9007199254740991'].map((n) => reports(JSON.stringify(good).replace('"grantsLeft":1', `"grantsLeft":${n}`))), get('/v1/grants'),
  ]);
});

test('the fund reports many times at once: each is taken, and whoever reads finds a whole report', { skip, timeout: 240_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => ({ ...EMPTY, [FUND_FILE]: openFund() }) });
  const good = { address: FUND_ADDRESS, grantsLeft: 1, open: true };
  for (let round = 0; round < 10; round++) {
    const all = await Promise.all(Array.from({ length: 48 }, (_, n) => (n % 3 ? tell(it, 0, reports({ ...good, balanceMicro: String(n + 1).repeat(100) })) : tell(it, 0, get('/v1/grants')))));
    assert.deepEqual(all.map(({ status }) => status), Array(48).fill(200));
    for (const [n, { body }] of all.entries()) if (n % 3 === 0) assert.equal(JSON.parse(body).fund?.open, true, body);
    assert.match(JSON.parse(readFileSync(join(it.doors[0]!.dataDir, FUND_FILE), 'utf8')).balanceMicro, /^\d{100,200}$/);
  }
});

test('what this door alone refuses: a number that JavaScript would round', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines([grantOf(0, { state: 'active' })]) }) });
  const good = { address: FUND_ADDRESS, balanceMicro: '5', grantsLeft: 2 ** 53, open: true };
  const answers = async (door: number): Promise<unknown[]> => (await Promise.all([says(madeId(0), { paidHours: 2 ** 53 }), reports(good)].map((sent) => tell(it, door, sent)))).map(({ status, body }) => [status, status === 200 ? '' : JSON.parse(body).error]);
  assert.deepEqual(await answers(0), [[200, ''], [200, '']]);
  assert.deepEqual(await answers(1), [[400, 'bad field paidHours'], [400, 'address, balanceMicro (digits), grantsLeft (integer) and open (boolean) are required']]);
});

test('the public sees the first eight letters of a lease, and where the eighth is half of a pair this door shows the seven before it', { skip }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [GRANTS]: lines([grantOf(0, { state: 'active' }), grantOf(1, { state: 'active' })]) }) });
  await sameAnswers(it, [says(madeId(1), { leaseId: '123456🦊9' }), get(`/v1/grants/${madeId(1)}`), says(madeId(0), { leaseId: '1234567🦊9' }), get(`/v1/grants/${madeId(0)}`, token(0))]);
  // No real lease has such an id: the fund says what the door gave it. JSON has no text with half of a pair, so this door can't say it.
  const [a, b] = await Promise.all([0, 1].map((n) => tell(it, n, get(`/v1/grants/${madeId(0)}`))));
  assert.match(a!.body, /"leaseId":"1234567\\ud83e"/);
  assert.match(b!.body, /"leaseId":"1234567"/);
});

test('the newest 200 grants are listed, of two at one time the one that came first', { skip }, async () => {
  const now = Date.now() - DAY;
  const all = Array.from({ length: 230 }, (_, n) => grantOf(n, { state: STATES[n % 8]!, ...(n % 3 ? { leaseId: 'b'.repeat(32), summary: `S ${n}` } : {}), ...(n % 7 ? {} : { link: 'https://example.com/' }) }, now + ((n * 37) % 50)));
  // A line with what came later in another place, as after other changes.
  const { state, ...rest } = grantOf(500, { state: 'declined', reason: 'r' }, now + 100);
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: lines([...all, { zeroth: 0, ...rest, 7: 'seven', state }]) }) });
  await sameAnswers(it, [get('/v1/grants'), get(`/v1/grants/${madeId(500)}`), get('/v1/fund/grants', FUND), says(madeId(500), { summary: 'later' }), get(`/v1/grants/${madeId(500)}`, token(500)), get('/v1/fund/grants?state=declined', FUND)]);
});

test('the owner of a grant sees its opt-in code, and without the setting none', { skip }, async () => {
  const files = { ...EMPTY, [GRANTS]: lines([grantOf(0, { state: 'active' }), grantOf(1)]) };
  const it = await both({ files: () => files });
  await sameAnswers(it, [get(`/v1/grants/${madeId(0)}`, token(0)), get(`/v1/grants/${madeId(0)}`, token(0)), get(`/v1/grants/${madeId(1)}`, token(1)), get(`/v1/grants/${madeId(1)}`), get(`/v1/grants/${madeId(1)}`, token(0)), get('/v1/grants')]);
  assert.match((await tell(it, 1, get(`/v1/grants/${madeId(0)}`, token(0)))).body, /"social":\{"optinCode":"/);
  const off = await both({ files: () => files, settings: { CHARTER_SOCIAL_X_HANDLE: '' } });
  await sameAnswers(off, [get(`/v1/grants/${madeId(0)}`, token(0)), get(`/v1/grants/${madeId(0)}`)]);
});

test('each door goes on with the files of the other', { skip, timeout: 240_000 }, async () => {
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund() }) });
  const [ts, rattle] = it.doors as [typeof it.doors[0], typeof it.doors[0]];
  await sameAnswers(it, [{ ...pitch(pitchOf(0, { link: 'https://example.com/x', foundVia: 'made up' })), keep: { id: 'grantId', token: 'grantToken' } }, says('$id', { summary: 's', state: 'approved_waiting' }), pitch(pitchOf(1)), says('$id', { state: 'active', leaseId: 'c'.repeat(32), paidHours: 3 })]);
  // What an answer or a file of one door calls a grant is what the other calls it from now on.
  const swap = async (): Promise<void> => {
    await Promise.all(it.doors.map((door) => door.stop()));
    const [a, b] = [ts, rattle].map(({ dataDir }) => readFileSync(join(dataDir, GRANTS))) as [Buffer, Buffer];
    writeFileSync(join(ts.dataDir, GRANTS), b);
    writeFileSync(join(rattle.dataDir, GRANTS), a);
    await Promise.all(it.doors.map((door) => door.start()));
  };
  const before = await Promise.all([0, 1].map((n) => tell(it, n, get('/v1/fund/grants', FUND))));
  await swap();
  const after = await Promise.all([0, 1].map((n) => tell(it, n, get('/v1/fund/grants', FUND))));
  assert.deepEqual(after.map(({ body }) => body), [before[1]!.body, before[0]!.body]);
  const ids = after.map(({ body }) => JSON.parse(body).grants.map((g: { grantId: string }) => g.grantId)) as [string[], string[]];
  const changed = await Promise.all([0, 1].map((n) => tell(it, n, says(ids[n]![0]!, { reason: 'moved', paidHours: 4 }))));
  const plain = (n: number, text: string): string => ids[n]!.reduce((all, id, i) => all.replaceAll(id, `<${i}>`), text).replace(/1[6-9]\d{11}/g, '<at>');
  assert.equal(plain(1, changed[1]!.body), plain(0, changed[0]!.body));
  await swap();
  const files = it.doors.map(({ dataDir }, n) => plain(1 - n, readFileSync(join(dataDir, GRANTS), 'utf8')).replace(/[0-9a-f]{64}/g, '<hash>'));
  assert.equal(files[1], files[0]);
  assert.equal((await tell(it, 1, get('/v1/fund/grants', FUND))).status, 200);
});

test('of many who ask at once for the last place in the queue one gets it, and of two links of one home one is approved', { skip: noStrace, timeout: 240_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: lines(Array.from({ length: 49 }, (_, n) => grantOf(n))), 'allowances.jsonl': lines([allowanceOf(0), allowanceOf(1, { homeId: homeOf(0) })]) }) });
  const door = it.doors[0]!;
  await door.stop();
  // To make a token takes 300 ms, so a door that looks for room before it and not again when it adds would take them all.
  door.under = ['strace', '-f', '-o', '/dev/null', '-P', '/dev/urandom', '-e', 'trace=openat', '-e', 'inject=openat:delay_enter=300000'];
  await door.start();
  const all = await Promise.all(Array.from({ length: 32 }, (_, n) => tell(it, 0, pitch(pitchOf(60 + n), { 'x-forwarded-for': `198.51.100.${n}` }))));
  assert.deepEqual(all.map(({ status }) => status).sort(), [201, ...Array(31).fill(503)]);
  const permission = (n: number): object => ({ signature: '0xabcd', chainId: 8453, permission: { account: RENTER.address, spender: BILLER_ADDRESS, token: USDC_BASE, allowance: '5208000', period: 2_592_000, start: 1, end: 2 ** 47, salt: `0x${n + 1}`, extraData: '0x' } });
  const two = await Promise.all([0, 1, 0, 1].map((n) => tell(it, 0, { method: 'POST', path: `/v1/allowances/${madeId(n)}/permission`, body: permission(n) })));
  assert.deepEqual(two.map(({ status }) => status).sort(), [200, 409, 409, 409]);
  assert.doesNotMatch(it.doors[0]!.said!(), /pitch|shop/);
});

test('a system that has no randomness to give gets no token: a 500, and nothing is written', { skip: noStrace, timeout: 240_000 }, async () => {
  const it = await both({ doors: ['rattle'], files: (it) => homes(it, [{ ticks: 1 }], { [GRANTS]: lines([grantOf(0, { state: 'active', paidHours: 700, leaseId: idOf(0) })]) }) });
  const door = it.doors[0]!;
  const files = (): string[] => [GRANTS, 'allowances.jsonl'].map((name) => readFileSync(join(door.dataDir, name), 'utf8'));
  await door.stop();
  door.under = ['strace', '-f', '-o', '/dev/null', '-P', '/dev/urandom', '-e', 'trace=openat', '-e', 'inject=openat:error=EMFILE'];
  await door.start();
  const before = files();
  for (const sent of [pitch(pitchOf(3)), allows(0), get(`/v1/grants/${madeId(0)}`, token(0))]) {
    const { status, body } = await tell(it, 0, sent);
    assert.deepEqual([status, body], [500, '{"error":"internal"}']);
  }
  assert.deepEqual(files(), before);
  // What needs none goes on.
  assert.equal((await tell(it, 0, get(`/v1/grants/${madeId(0)}`))).status, 200);
});

test('64 at once with the largest bodies, beside reads of 2,000 grants: the memory of the door, and how long the public list takes at both', { skip, timeout: 600_000 }, async (t) => {
  const it = await both({ files: () => ({ ...EMPTY, [FUND_FILE]: openFund(), [GRANTS]: lines(Array.from({ length: 2000 }, (_, n) => grantOf(n, { state: STATES[1 + (n % 7)]!, pitch: '\u3042'.repeat(2000), summary: 's'.repeat(200), reason: 'r'.repeat(280) }))) }) });
  const door = it.doors[1]!;
  const mib = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${door.pid()}/status`, 'utf8'))![1]) / 1024;
  const times = async (n: number, path: string, headers?: Record<string, string>): Promise<number> => {
    const all: number[] = [];
    for (let i = 0; i < 40; i++) { const began = performance.now(); assert.equal((await tell(it, n, get(path, headers))).status, 200); all.push(performance.now() - began); }
    return all.sort((a, b) => a - b)[20]!;
  };
  const said = [];
  for (const [path, headers] of [['/v1/grants', undefined], ['/v1/fund/grants', FUND], ['/v1/fund/queue', FUND]] as const) said.push(`${path} ${(await times(0, path, headers)).toFixed(1)} ms there, ${(await times(1, path, headers)).toFixed(1)} ms here`);
  const first = mib('VmHWM');
  const large = JSON.stringify(pitchOf(1, { pitch: '\u3042'.repeat(2000), more: '' })).replace('"more":""', () => `"more":"${'\\u3042'.repeat(4200)}"`);
  const body = large + ' '.repeat(Math.max(0, 32_700 - Buffer.byteLength(large)));
  let [asks, isOver] = [0, false];
  await Promise.all([
    ...Array.from({ length: 64 }, async (_, n) => {
      while (!isOver) {
        const { status } = await tell(it, 1, n % 4 === 3 ? get('/v1/fund/grants', FUND) : pitch(body, { 'x-forwarded-for': `10.1.${n}.${asks % 250}` }));
        assert.ok([200, 409, 429, 503, 400, 201].includes(status), String(status));
        asks++;
      }
    }),
    new Promise<void>((resolve) => setTimeout(() => { isOver = true; resolve(); }, 10_000)),
  ]);
  const highest = mib('VmHWM');
  t.diagnostic(`${said.join('; ')}; ${first.toFixed(1)} MiB before, ${highest.toFixed(1)} MiB at the highest, ${asks} requests, bodies of ${Buffer.byteLength(body)} bytes`);
  assert.ok(highest < 128, `${highest} MiB`);
});

test('both logs at their bound: the memory of the door at its start and with four lists at once', { skip, timeout: 600_000 }, async (t) => {
  // As many records of a kind as there is room for.
  const full = (record: (n: number) => unknown): string => {
    const each = lines([record(100_000)]).length;
    return lines(Array.from({ length: Math.floor(ROOM / each) }, (_, n) => record(n + 100_000)));
  };
  const old = Date.now() - 31 * DAY;
  const it = await both({ doors: ['rattle'], files: () => ({
    ...EMPTY, [FUND_FILE]: openFund(),
    // The start takes something out of each, so it writes both anew.
    [GRANTS]: full((n) => grantOf(n, { state: 'declined', pitch: undefined }, old)),
    'allowances.jsonl': full((n) => allowanceOf(n, { state: 'expired' })),
  }) });
  const none = await both({ doors: ['rattle'], files: () => ({ ...EMPTY, [FUND_FILE]: openFund() }) });
  const mib = (name: string, of = it): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(readFileSync(`/proc/${of.doors[0]!.pid()}/status`, 'utf8'))![1]) / 1024;
  const first = mib('VmHWM');
  assert.equal((await tell(it, 0, pitch(pitchOf(1)))).status, 201);
  assert.equal((await tell(it, 0, get(`/v1/grants/${madeId(100_001)}`, token(100_001)))).status, 200);
  const lists = await Promise.all(Array.from({ length: 4 }, () => tell(it, 0, get('/v1/fund/grants', FUND))));
  assert.ok(lists.every(({ status }) => status === 200));
  const [now, highest] = [mib('VmRSS'), mib('VmHWM')];
  t.diagnostic(`${first.toFixed(1)} MiB at the start, ${highest.toFixed(1)} MiB at the highest with 4 lists at once, ${now.toFixed(1)} MiB after; ${mib('VmRSS', none).toFixed(1)} MiB with empty logs`);
  assert.ok(highest < 256, `${highest} MiB`);
});
